export function token(value) {
  return typeof value === 'string' ? value.trim().replace(/^Bearer\s+/i, '') : '';
}

export function jwtExpiry(value) {
  try {
    const body = JSON.parse(Buffer.from(token(value).split('.')[1], 'base64url').toString('utf8'));
    return Number.isFinite(body.exp) && body.exp > 0 ? body.exp * 1000 : 0;
  } catch { return 0; }
}

function nonempty(value) {
  return typeof value === 'string' && value.trim() && !/[\r\n\s]/.test(value.trim()) ? value.trim() : '';
}

export function normalizeSession(value, previous = {}) {
  const session = value?.session ?? value?.data?.session ?? value;
  const access = token(session?.access_token ?? session?.accessToken);
  if (!nonempty(access)) throw new Error('登录响应缺少有效 access_token');
  const seconds = Number(session.expires_at);
  const millis = Number(session.expiresAt);
  const lifetime = Number(session.expires_in);
  const expiresAt = Number.isFinite(millis) && millis > 0 ? millis
    : Number.isFinite(seconds) && seconds > 0 ? seconds * 1000
    : jwtExpiry(access) || (Number.isFinite(lifetime) && lifetime > 0 ? Date.now() + lifetime * 1000 : 0);
  return {
    access_token: access,
    refresh_token: nonempty(session.refresh_token ?? session.refreshToken) || previous.refresh_token || '',
    expiresAt,
    ...(session.user && typeof session.user === 'object' ? { user: session.user }
      : previous.user ? { user: previous.user } : {}),
  };
}

const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const COOKIE = /^(?:cancri_supabase_auth|sb-.+-auth-token|supabase-auth-token)(?:\.(\d+))?$/i;
const MAX_INPUT = 1024 * 1024;

function decode(value) {
  let next = value;
  for (let i = 0; i < 3; i++) {
    try {
      const decoded = decodeURIComponent(next);
      if (decoded === next) break;
      next = decoded;
    } catch { break; }
  }
  return next;
}

function cookieSessions(pairs, depth) {
  const groups = new Map();
  for (const [rawName, rawValue] of pairs) {
    const name = decode(String(rawName)).trim();
    if (!COOKIE.test(name)) continue;
    const match = name.match(/^(.*)\.(\d+)$/);
    const root = match ? match[1] : name;
    if (!groups.has(root)) groups.set(root, new Map());
    groups.get(root).set(match ? Number(match[2]) : -1, String(rawValue));
  }
  for (const chunks of groups.values()) {
    let value;
    if (chunks.has(-1)) value = chunks.get(-1);
    else {
      const indices = [...chunks.keys()].sort((a, b) => a - b);
      if (!indices.length || indices.some((n, i) => n !== i)) continue;
      value = indices.map(n => chunks.get(n)).join('');
    }
    const found = findSession(value, depth + 1);
    if (found) return found;
  }
  return null;
}

function findSession(input, depth = 0) {
  if (depth > 10 || input == null) return null;
  if (typeof input === 'string') {
    let text = decode(input.trim());
    if (!text || text.length > MAX_INPUT) return null;
    if (/^base64-/i.test(text)) {
      try { return findSession(Buffer.from(text.slice(7), 'base64url').toString('utf8'), depth + 1); }
      catch { return null; }
    }
    try {
      const parsed = JSON.parse(text);
      if (parsed !== text) {
        const found = findSession(parsed, depth + 1);
        if (found) return found;
      }
    } catch { /* Cookie headers and bearer strings are not JSON. */ }
    const bare = token(text);
    if (JWT.test(bare)) return normalizeSession({ access_token: bare });
    text = text.replace(/^cookie:\s*/i, '');
    const pairs = [];
    for (const part of text.split(/[;\r\n]+/)) {
      const at = part.indexOf('=');
      if (at > 0) pairs.push([part.slice(0, at).trim(), part.slice(at + 1).trim()]);
    }
    return cookieSessions(pairs, depth);
  }
  if (Array.isArray(input)) {
    if (typeof input[0] === 'string' && JWT.test(token(input[0]))) {
      return normalizeSession({ access_token: input[0], refresh_token: input[1], user: input[4] });
    }
    const cookies = input.filter(row => row && typeof row.name === 'string' && typeof row.value === 'string');
    const found = cookieSessions(cookies.map(row => [row.name, row.value]), depth);
    if (found) return found;
    for (const row of input) {
      if (row && typeof row.key === 'string' && COOKIE.test(row.key)) {
        const entry = findSession(row.value, depth + 1);
        if (entry) return entry;
      }
    }
    return null;
  }
  if (typeof input !== 'object') return null;
  if (typeof input.access_token === 'string' || typeof input.accessToken === 'string') {
    try { return normalizeSession(input); } catch { return null; }
  }
  if (typeof input.name === 'string' && typeof input.value === 'string') {
    const found = cookieSessions([[input.name, input.value]], depth);
    if (found) return found;
  }
  for (const [name, value] of Object.entries(input)) {
    if (COOKIE.test(name) && value && typeof value === 'object') {
      const found = findSession(value, depth + 1);
      if (found) return found;
    }
  }
  const cookiePairs = Object.entries(input).filter(([name]) => COOKIE.test(name));
  const cookie = cookieSessions(cookiePairs, depth);
  if (cookie) return cookie;
  for (const key of ['session', 'currentSession', 'data', 'localStorage', 'storage', 'cookies']) {
    const found = findSession(input[key], depth + 1);
    if (found) return found;
  }
  if (typeof input.key === 'string' && COOKIE.test(input.key)) return findSession(input.value, depth + 1);
  return null;
}

export function parseSessionInput(value) {
  if (typeof value === 'string' && value.length > MAX_INPUT)
    throw new Error('会话导入内容过长，请只复制 cancri_supabase_auth 的值');
  const session = findSession(value);
  if (!session) throw new Error('输入中未找到 Supabase 会话；请从 NexusVAI 浏览器 localStorage 复制 cancri_supabase_auth 的完整值，普通 Cookie 通常不含登录会话');
  return session;
}

export function authResult(value, user = value?.user) {
  const session = normalizeSession(value);
  return {
    type: 'success', key: session.access_token,
    metadata: {
      refreshToken: session.refresh_token, expiresAt: session.expiresAt,
      email: typeof user?.email === 'string' ? user.email : '',
      userId: user?.id === undefined ? '' : String(user.id), mode: 'session',
    },
  };
}
