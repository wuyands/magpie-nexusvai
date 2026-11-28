import { PROVIDER } from './config.mjs';
import { authResult, jwtExpiry, normalizeSession, parseSessionInput, token } from './session.mjs';

const ERROR_CODES = new Set([
  'INVALID_JSON', 'invalid_session', 'invalid_credentials', 'otp_expired', 'otp_disabled',
  'captcha_required', 'captcha_failed', 'challenge_required', 'suspicion_captcha_required',
  'email_address_invalid', 'email_address_not_authorized', 'email_provider_disabled',
  'over_email_send_rate_limit', 'over_request_rate_limit', 'user_not_found', 'user_banned',
  'signup_disabled', 'access_blocked', 'anonymous_not_allowed', 'token_expired', 'jwt_expired',
  'model_not_found', 'model_quota_exceeded', 'model_free_hour_limit', 'monthly_quota_exhausted',
  'free_pool_exhausted', 'daily_paid_limit_reached', 'insufficient_balance', 'origin_not_allowed',
  'plan_required', 'request_timeout', 'rate_limit_exceeded', 'model_queue_full',
  'welfare_concurrent_limit', 'welfare_global_rpm_exceeded', 'refresh_token_not_found',
  'refresh_token_already_used', 'bad_jwt',
]);

export class ServiceError extends Error {
  constructor(status, code = '', retryAfter = null) {
    const safeCode = ERROR_CODES.has(code) ? code : '';
    const hint = /captcha|challenge/i.test(safeCode) ? '；请在 NexusVAI 网页完成验证后导入 Session' : '';
    super(`NexusVAI 请求失败（HTTP ${status}${safeCode ? ', ' + safeCode : ''}）${hint}`);
    this.name = 'ServiceError';
    this.status = status;
    this.code = safeCode;
    if (retryAfter !== null) this.retryAfter = retryAfter;
  }
}

export function reasonOf(data) {
  return data?.code ?? data?.error_code ?? data?.error?.code ?? data?.error ?? '';
}

function requestSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export async function responseJSON(response) {
  let data;
  try { data = await response.json(); }
  catch (error) {
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error;
    throw new ServiceError(response.status, 'INVALID_JSON');
  }
  if (!response.ok || data?.error || data?.ok === false)
    throw new ServiceError(response.status, reasonOf(data), response.headers.get('retry-after'));
  return data;
}

// Magpie reads a chat error's wording to decide whether an account is spent:
// internal/gateway/routing.go classifies `额度|用量|上限|quota|usage limit` bodies
// as failQuota, then rests the whole account (quotaRest 15 min, longestQuota 8 days).
// NexusVAI answers a busy free model with 429 whose page wording is exactly
// "当前模型额度已用完" — so one transient busy turn would take the plug-in offline.
// Retry the transient codes once (the site does the same, cancri_chat.js:13701),
// keep a real allowance error untouched, and never hand Magpie a busy turn that
// reads as an exhausted account.
const BUSY_CODES = new Set([
  'model_queue_full', 'welfare_concurrent_limit', 'welfare_global_rpm_exceeded',
  'model_free_hour_limit', 'rate_limit_exceeded', 'request_timeout',
]);
const SPENT_CODES = new Set([
  'model_quota_exceeded', 'monthly_quota_exhausted', 'free_pool_exhausted',
  'daily_paid_limit_reached', 'insufficient_balance', 'plan_required',
]);

export function busyResponse(retryAfter = '5') {
  return new Response(JSON.stringify({
    error: { code: 'model_busy', message: 'NexusVAI 当前模型繁忙或排队已满，请稍后重试或换一个模型' },
  }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': retryAfter } });
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error('已取消')); return; }
    const onAbort = () => { clearTimeout(timer); reject(signal.reason ?? new Error('已取消')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function peekReason(response) {
  const text = await response.clone().text().catch(() => '');
  let data = null;
  try { data = JSON.parse(text); } catch { data = null; }
  return { code: String(reasonOf(data) || ''), text };
}

function waitFor(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
    promise.then(value => { signal.removeEventListener('abort', abort); resolve(value); },
      error => { signal.removeEventListener('abort', abort); reject(error); });
  });
}

class AccountChangedError extends Error {
  constructor() {
    super('NexusVAI 账号已切换或身份信息不足，原请求已中止；请在当前账号重新发送');
    this.name = 'AccountChangedError';
    this.code = 'ACCOUNT_CHANGED';
  }
}

function identityOf(auth) {
  let claims;
  try { claims = JSON.parse(Buffer.from(token(auth?.key).split('.')[1], 'base64url').toString('utf8')); }
  catch { claims = {}; }
  const clean = value => typeof value === 'string' ? value.trim() : '';
  return {
    userId: clean(auth?.metadata?.userId) || clean(claims?.sub),
    email: (clean(auth?.metadata?.email) || clean(claims?.email)).toLowerCase(),
  };
}

function sameAccount(expected, current) {
  if (!isSession(current) || !token(current?.key)) throw new AccountChangedError();
  const before = identityOf(expected);
  const after = identityOf(current);
  const sameId = before.userId && after.userId && before.userId === after.userId;
  const sameEmail = !before.userId && !after.userId && before.email && before.email === after.email;
  if ((!sameId && !sameEmail) || (before.email && after.email && before.email !== after.email))
    throw new AccountChangedError();
  return { ...current, metadata: { ...current.metadata } };
}

function isSession(auth) { return auth?.metadata?.mode === 'session'; }
function requireSession(auth) {
  if (!isSession(auth) || !token(auth?.key)) throw new Error('请先通过邮箱验证码登录或导入 Cookie / Session');
  // Preserve the request's account even when a host mutates its current auth object in place.
  return { ...auth, metadata: { ...auth.metadata } };
}

export function nexusClient(input, options) {
  const refreshing = new Map();
  const saving = new Map();
  const catalogs = new Map();
  const loadingCatalogs = new Map();
  const catalogKey = auth => JSON.stringify([!auth || isSession(auth) ? 'session' : 'api', token(auth?.key)]);
  function rememberCatalog(auth, rows) {
    const key = catalogKey(auth);
    catalogs.delete(key);
    if (catalogs.size >= 256) catalogs.delete(catalogs.keys().next().value);
    catalogs.set(key, { rows, until: Date.now() + 60000 });
    return rows;
  }
  const authURL = path => options.authBaseURL + '/auth/v1' + path;
  const headers = bearer => ({ 'content-type': 'application/json', apikey: options.anonKey,
    ...(bearer ? { authorization: 'Bearer ' + token(bearer) } : {}) });
  async function authRequest(path, { body, bearer, signal, method = body === undefined ? 'GET' : 'POST' } = {}) {
    return responseJSON(await fetch(authURL(path), { method, headers: headers(bearer ?? options.anonKey), redirect: 'error',
      credentials: 'omit', signal: requestSignal(signal, options.timeoutMs),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  }
  async function refreshSession(session, signal) {
    const data = await authRequest('/token?grant_type=refresh_token', {
      body: { refresh_token: session.refresh_token }, signal,
    });
    return normalizeSession(data, session);
  }
  async function validateSession(value, { signal } = {}) {
    let session = normalizeSession(value);
    // Importing an expired export with a refresh token should still work.
    if (session.refresh_token && session.expiresAt && session.expiresAt <= Date.now() + 30000)
      session = await refreshSession(session, signal);
    let data;
    try { data = await authRequest('/user', { bearer: session.access_token, signal }); }
    catch (error) {
      if (error.status !== 401 || !session.refresh_token) throw error;
      session = await refreshSession(session, signal);
      data = await authRequest('/user', { bearer: session.access_token, signal });
    }
    const user = data?.user ?? data?.data?.user ?? data;
    if (!user || typeof user !== 'object' || !user.id) throw new Error('账号验证响应缺少用户 ID');
    return authResult(session, user);
  }
  async function sendOtp(email, { signal } = {}) {
    const normalized = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if (!/^[^\s@]+@(?:qq\.com|foxmail\.com)$/.test(normalized))
      throw new Error('NexusVAI 邮箱登录当前支持 qq.com / foxmail.com，请输入已有账号的邮箱');
    await authRequest('/otp', { signal, body: { email: normalized, data: {}, create_user: false,
      gotrue_meta_security: {}, code_challenge: null, code_challenge_method: null } });
    return normalized;
  }
  async function verifyOtp(email, code, { signal } = {}) {
    const otp = typeof code === 'string' ? code.trim() : '';
    if (!/^\d{6,10}$/.test(otp)) throw new Error('请输入邮件中的完整数字验证码（至少 6 位）');
    const data = await authRequest('/verify', { signal, body: { email, token: otp, type: 'email', gotrue_meta_security: {} } });
    return validateSession(data?.data?.session ?? data?.session ?? data, { signal });
  }
  async function renew(getAuth, staleAuth, signal) {
    signal?.throwIfAborted();
    staleAuth = requireSession(staleAuth);
    const current = sameAccount(staleAuth, await getAuth());
    if (current.key !== staleAuth.key) return current;
    const md = current.metadata;
    if (!token(md.refreshToken)) throw new Error('NexusVAI 登录已过期，请重新登录或导入包含 refresh_token 的 Session');
    const refreshKey = JSON.stringify([md.refreshToken, current.key]);
    const account = input?.magpie?.account?.(PROVIDER) ?? current.key;
    const saveKey = JSON.stringify([account, refreshKey]);
    let pending = saving.get(saveKey);
    if (!pending) {
      for (const [key, entry] of refreshing) if (entry.until < Date.now()) refreshing.delete(key);
      let entry = refreshing.get(refreshKey);
      if (!entry) {
        if (refreshing.size >= 256) throw new Error('会话续期队列繁忙，请稍后重试');
        entry = { until: Infinity };
        // Shared refresh uses its own timeout; aborting a single caller only stops that caller's wait.
        entry.promise = refreshSession({ access_token: current.key, refresh_token: md.refreshToken });
        refreshing.set(refreshKey, entry);
        entry.promise.then(() => { entry.until = Date.now() + 60000; }, () => { refreshing.delete(refreshKey); });
      }
      pending = (async () => {
        const session = await entry.promise;
        const latest = sameAccount(staleAuth, await getAuth());
        sameAccount(current, latest);
        if (latest.key !== current.key) return latest;
        // Check the refresh response independently, before inheriting the old account metadata.
        const refreshed = { key: session.access_token, metadata: { mode: 'session',
          userId: typeof session.user?.id === 'string' ? session.user.id : '',
          email: typeof session.user?.email === 'string' ? session.user.email : '' } };
        sameAccount(staleAuth, refreshed);
        sameAccount(current, refreshed);
        const updated = { ...latest, type: 'api', key: session.access_token,
          metadata: { ...latest.metadata, refreshToken: session.refresh_token, expiresAt: session.expiresAt, mode: 'session',
            ...(session.user?.email ? { email: session.user.email } : {}),
            ...(session.user?.id ? { userId: String(session.user.id) } : {}) } };
        if (!input?.client?.auth?.set) throw new Error('宿主缺少 client.auth.set，会话续期需要持久保存');
        const saved = await input.client.auth.set({ path: { id: PROVIDER }, body: updated });
        if (saved?.error) throw new Error('NexusVAI 续期会话保存失败，请重新登录');
        return updated;
      })();
      saving.set(saveKey, pending);
      pending.finally(() => { if (saving.get(saveKey) === pending) saving.delete(saveKey); }).catch(() => {});
    }
    return sameAccount(staleAuth, await waitFor(pending, signal));
  }
  async function session(getAuth, { signal } = {}) {
    signal?.throwIfAborted();
    let auth = requireSession(await getAuth());
    const expires = Number(auth.metadata.expiresAt) || jwtExpiry(auth.key);
    if (expires && expires <= Date.now() + 30000) {
      if (auth.metadata.refreshToken) auth = await renew(getAuth, auth, signal);
      else if (expires <= Date.now()) throw new Error('NexusVAI 登录已过期，请重新登录或导入包含 refresh_token 的 Session');
    }
    return auth;
  }
  async function gateway(getAuth, body, { signal, headers: suppliedHeaders, stream = false } = {}) {
    let auth = await session(getAuth, { signal });
    if (body.endpoint === 'chat' && body.enable_thinking !== false) {
      const metadata = await modelMetadata(auth, body.model, { signal });
      auth = sameAccount(auth, await getAuth());
      signal?.throwIfAborted();
      if (metadata?.enableThinking === true) body = { ...body, enable_thinking: true };
    }
    const makeRequest = current => {
      // Build a fresh allowlist. SDK bearer/cookie/API credentials are never copied here.
      const outgoing = new Headers({ accept: stream ? 'text/event-stream' : 'application/json',
        'content-type': 'application/json', apikey: options.anonKey });
      if (body.endpoint === 'get_quota_status') outgoing.set('authorization', 'Bearer ' + current.key);
      const captcha = suppliedHeaders?.get?.('x-captcha-token');
      if (captcha) outgoing.set('x-captcha-token', captcha);
      return fetch(options.gatewayURL, { method: 'POST', headers: outgoing, redirect: 'error', credentials: 'omit',
        signal: stream ? signal : requestSignal(signal, options.timeoutMs),
        body: JSON.stringify({ ...body, __auth_token: current.key }) });
    };
    let response = await makeRequest(auth);
    // A busy free model must not read to Magpie as a spent account: retry the
    // transient codes once, then answer with wording Magpie's quota words miss.
    if (body.endpoint === 'chat' && response.status === 429) {
      const first = await peekReason(response);
      if (BUSY_CODES.has(first.code) || !first.code) {
        await response.body?.cancel();
        await sleep(900, signal);
        signal?.throwIfAborted();
        response = await makeRequest(auth);
        if (BUSY_CODES.has(first.code) && response.status === 429) {
          const second = await peekReason(response);
          if (!SPENT_CODES.has(second.code)) {
            await response.body?.cancel();
            response = busyResponse(response.headers.get('retry-after') ?? '5');
          }
        }
      }
    }
    let shouldRenew = response.status === 401;
    if (response.status === 403) {
      const error = await response.clone().json().catch(() => null);
      shouldRenew = ['invalid_session', 'jwt_expired', 'token_expired'].includes(reasonOf(error));
    }
    if (shouldRenew && auth.metadata.refreshToken) {
      await response.body?.cancel();
      auth = await renew(getAuth, auth, signal);
      auth = sameAccount(auth, await getAuth());
      signal?.throwIfAborted();
      response = await makeRequest(auth);
    }
    return response;
  }
  async function publicCatalog(endpoint, { signal } = {}) {
    const data = await responseJSON(await fetch(options.gatewayURL, {
      method: 'POST', headers: headers(), redirect: 'error', credentials: 'omit',
      signal: requestSignal(signal, options.timeoutMs), body: JSON.stringify({ endpoint }),
    }));
    if (!Array.isArray(data?.models)) throw new Error('NexusVAI 模型目录响应缺少 models 数组');
    return data.models.filter(row => row && typeof row.id === 'string' && row.chat === true
      && row.available !== false && row.disabled !== true);
  }
  async function catalog(auth, { signal } = {}) {
    signal?.throwIfAborted();
    let rows;
    if (auth && !isSession(auth)) {
      if (!token(auth.key)) throw new Error('请先配置 NexusVAI API Key');
      const data = await responseJSON(await fetch(options.apiBaseURL + '/models', {
        headers: { accept: 'application/json', authorization: 'Bearer ' + token(auth.key) },
        redirect: 'error', credentials: 'omit', signal: requestSignal(signal, options.timeoutMs),
      }));
      if (!Array.isArray(data?.data)) throw new Error('NexusVAI /models 响应缺少 data 数组');
      // /v1/models identifies the API's actual IDs but omits context and input capabilities.
      const metadata = new Map((await publicCatalog('model_public_catalog', { signal })).map(row => [row.id, row]));
      rows = data.data.flatMap(row => {
        const id = typeof row === 'string' ? row : row?.id;
        const detail = metadata.get(id);
        return detail ? [{ ...(row && typeof row === 'object' ? row : {}), ...detail, id }] : [];
      });
    } else rows = await publicCatalog('model_ui_catalog', { signal });
    return rememberCatalog(auth, rows);
  }
  async function modelMetadata(auth, id, { signal } = {}) {
    signal?.throwIfAborted();
    const key = catalogKey(auth);
    const cached = catalogs.get(key);
    let rows = cached?.until > Date.now() ? cached.rows : null;
    if (!rows) {
      let pending = loadingCatalogs.get(key);
      if (!pending) {
        if (loadingCatalogs.size >= 256) throw new Error('模型目录加载队列繁忙，请稍后重试');
        // One caller's cancellation must not abort metadata discovery for other requests.
        pending = catalog(auth);
        loadingCatalogs.set(key, pending);
        pending.finally(() => {
          if (loadingCatalogs.get(key) === pending) loadingCatalogs.delete(key);
        }).catch(() => {});
      }
      rows = await waitFor(pending, signal);
    }
    signal?.throwIfAborted();
    return rows.find(row => row.id === id);
  }
  async function quota(getAuth, { signal } = {}) {
    const auth = await getAuth();
    if (!isSession(auth)) {
      if (!token(auth?.key)) throw new Error('请先登录 NexusVAI');
      return responseJSON(await fetch(options.apiBaseURL + '/balance?limit=0', {
        headers: { accept: 'application/json', authorization: 'Bearer ' + token(auth.key) },
        redirect: 'error', credentials: 'omit', signal: requestSignal(signal, options.timeoutMs),
      }));
    }
    return responseJSON(await gateway(getAuth, { endpoint: 'get_quota_status' }, { signal }));
  }
  return { sendOtp, verifyOtp, importSession: (value, context) => validateSession(parseSessionInput(value), context),
    validateSession, session, renew, gateway, catalog, quota };
}
