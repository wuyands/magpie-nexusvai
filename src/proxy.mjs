import { randomUUID } from 'node:crypto';
import { token } from './session.mjs';

// The site's own turn id shape: turn_<epoch ms>_<8 lowercase base36 chars>.
function turnId() {
  return `turn_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function inspectTarget(request, baseURL, allowedPaths) {
  const target = new URL(request.url);
  const base = new URL(baseURL);
  const path = target.pathname.slice(base.pathname.replace(/\/+$/, '').length);
  if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname.replace(/\/+$/, '') + '/')
      || !allowedPaths.includes(path) || target.username || target.password || target.search || target.hash)
    throw new Error('模型请求地址超出了 NexusVAI 配置的入口或支持的路径');
  return path;
}

function modelList(rows) {
  return { object: 'list', data: rows.filter(row => typeof row === 'string' ||
    (row && row.chat !== false && row.available !== false && row.disabled !== true)).map(row => ({
      id: typeof row === 'string' ? row : row.id, object: 'model', owned_by: 'nexusvai',
    })) };
}

// Keep incremental SSE bytes unchanged: tool/reasoning deltas, usage-only frames, errors,
// comments and [DONE] all remain visible to Magpie's OpenAI-compatible parser.
export function sessionFetch(getAuth, client, options) {
  return async (url, init) => {
    const request = new Request(url, init);
    const path = inspectTarget(request, options.baseURL, ['/chat/completions', '/models']);
    request.signal.throwIfAborted();
    if (path === '/models') {
      if (request.method !== 'GET') throw new Error('模型目录只支持 GET');
      const rows = await client.catalog(await getAuth(), { signal: request.signal });
      return Response.json(modelList(rows));
    }
    if (request.method !== 'POST') throw new Error('Chat Completions 只支持 POST');
    let body;
    try { body = await request.json(); }
    catch (error) {
      request.signal.throwIfAborted();
      throw new Error('Chat Completions 请求体须为 JSON 对象');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.model !== 'string'
      || !body.model.trim() || !Array.isArray(body.messages))
      throw new Error('Chat Completions 请求须包含 model 和 messages 数组');
    const followup = body.messages.at(-1)?.role === 'tool' || body.messages.at(-1)?.role === 'function';
    // Mirror the site's own turn shape (cancri_chat.js:13691-13700): the gateway
    // expects cancri_ask_user, a turn_<ms>_<rand> id and .6 temperature.
    const payload = {
      ...body, endpoint: 'chat', client_turn_id: turnId(),
      request_kind: followup ? 'tool_followup_chat' : 'direct_chat',
      queue_session_id: randomUUID(), web_search_enabled: body.web_search_enabled ?? false,
      cancri_ask_user: true,
    };
    if (payload.temperature === undefined) payload.temperature = 0.6;
    delete payload.__auth_token;
    return client.gateway(getAuth, payload, { signal: request.signal, headers: request.headers, stream: true });
  };
}

export function apiFetch(getAuth, options) {
  return async (url, init) => {
    const request = new Request(url, init);
    const path = inspectTarget(request, options.apiBaseURL, ['/chat/completions', '/models']);
    if ((path === '/chat/completions' && request.method !== 'POST') || (path === '/models' && request.method !== 'GET'))
      throw new Error('API 请求方法与路径不匹配');
    const auth = await getAuth();
    if (auth?.metadata?.mode === 'session' || !token(auth?.key)) throw new Error('NexusVAI API Key 已移除，请重新配置');
    const headers = new Headers(request.headers);
    for (const name of ['authorization', 'cookie', 'x-api-key', 'x-goog-api-key', 'apikey', 'proxy-authorization']) headers.delete(name);
    headers.set('authorization', 'Bearer ' + token(auth.key));
    return fetch(new Request(request, { headers, redirect: 'error', credentials: 'omit' }));
  };
}
