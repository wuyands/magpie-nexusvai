import assert from 'node:assert/strict';
import { createServer } from 'node:http';

export const EMAIL = 'nexusvai-fixture-0000@qq.com';
export const USER_ID = '00000000-0000-4000-8000-000000000001';
export const ANON_KEY = 'public-anon-fixture-only';
export const REFRESH = 'refresh-fixture-only';
export const ROTATED_REFRESH = 'refresh-rotated-fixture-only';
export const FUTURE_SECONDS = 4_102_444_800;
export const jwt = (exp = FUTURE_SECONDS, sub = USER_ID) => [
  Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url'),
  Buffer.from(JSON.stringify({ sub, exp, email: EMAIL, role: 'authenticated' })).toString('base64url'),
  'fixed-fixture-signature',
].join('.');
export const ACCESS = jwt();
export const ROTATED_ACCESS = jwt(FUTURE_SECONDS - 100);
export const EXPIRED_ACCESS = jwt(1);
export const OTHER_ACCESS = jwt(FUTURE_SECONDS, '00000000-0000-4000-8000-000000000002');

export const session = (overrides = {}) => ({
  access_token: ACCESS,
  refresh_token: REFRESH,
  expires_at: FUTURE_SECONDS,
  expires_in: 3_600,
  token_type: 'bearer',
  user: { id: USER_ID, email: EMAIL },
  ...overrides,
});

export const account = (overrides = {}) => ({
  type: 'api',
  key: ACCESS,
  metadata: { mode: 'session', refreshToken: REFRESH, expiresAt: FUTURE_SECONDS * 1_000, email: EMAIL, userId: USER_ID },
  ...overrides,
});

export const API_MODELS = [
  { id: 'gpt-6-sol', object: 'model', owned_by: 'nexusvai', max_output_tokens: 128_000 },
  { id: 'gpt-6-astra-pro5x', object: 'model', owned_by: 'nexusvai', max_output_tokens: 128_000 },
  { id: 'cancri-alpha-0.8b', object: 'model', owned_by: 'nexusvai', display_name: 'Cancri title only', max_output_tokens: 48 },
];

export const PUBLIC_CATALOG = {
  models: [
    { id: 'gpt-6-sol', canonicalId: 'gpt-6-sol', displayName: 'GPT-6 Sol', chat: true, available: true, disabled: false,
      maxInputTokens: 1_050_000, maxOutputTokens: 128_000, multimodal: false, enableThinking: true },
    { id: 'gpt-6-astra-pro5x', canonicalId: 'gpt-6-astra-pro5x', displayName: 'GPT-6 Astra', chat: true, available: true, disabled: false,
      maxInputTokens: 922_000, maxOutputTokens: 128_000, image: false, multimodal: true, enableThinking: false },
    { id: 'cancri-alpha-0.8b', canonicalId: 'cancri-alpha-0.8b', displayName: 'Cancri α title only', chat: false, apiOnly: true,
      available: true, disabled: false, maxInputTokens: 1_024, maxOutputTokens: 48, multimodal: false, enableThinking: false },
    { id: 'public-only-model-fixture', displayName: 'Must not appear in API-key catalog', chat: true, available: true,
      maxInputTokens: 99_999, maxOutputTokens: 9_999 },
  ],
};

// Deliberately mixes usable, disabled, non-chat, and alias model IDs.
export const CATALOG = [
  {
    id: 'claude-fixture', canonicalId: 'claude-upstream-fixture', displayName: 'Claude fixture', brand: 'Anthropic',
    chat: true, available: true, disabled: false, enableThinking: true, multimodal: true,
    maxInputTokens: 123_456, maxOutputTokens: 7_891, inputPricePerM: 2.5, outputPricePerM: 12.5,
  },
  { id: 'gpt-fixture', displayName: 'GPT fixture', brand: 'OpenAI', chat: true, available: true, maxInputTokens: 98_765, maxOutputTokens: 4_321 },
  { id: 'disabled-fixture', chat: true, available: true, disabled: true, maxInputTokens: 1_000, maxOutputTokens: 100 },
  { id: 'unavailable-fixture', chat: true, available: false },
  { id: 'image-fixture', image: true, chat: false, available: true },
  { id: 'video-fixture', video: true, chat: false, available: true },
];

export const QUOTA = {
  ok: true,
  tier: 'pro',
  plan_code: 'pro-fixture',
  billing_mode: 'wallet_v3',
  wallet: { balance_cny: 12.3456, debt_cny: 1.25, cumulative_recharge_cny: 99, tier: 'pro' },
  free_pool: { remaining: 77, period_end: '2100-01-01T00:00:00Z' },
  daily_paid: { remaining: 18 },
  monthly_quota: 100,
  monthly_remaining: 65,
  token_window: { used_5h: 1_200, limit_5h: 6_000, used_week: 4_000, limit_week: 20_000 },
};

export const SSE = [
  ': keep-alive\r\n\r\n',
  'data: {"id":"fixture","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"reasoning_content":"推理片段"},"finish_reason":null}]}\n\n',
  'data:{"id":"fixture","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_fixture","type":"function","function":{"name":"weather","arguments":"{\\\"city\\\":"}}]},"finish_reason":null}]}\n\n',
  'data: {"id":"fixture","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\\"北京\\\"}"}}]},"finish_reason":null}]}\n\n',
  'data: {"id":"fixture","choices":[{"index":0,"delta":{"content":"回答片段"},"finish_reason":"tool_calls"}]}\n\n',
  'data: {"id":"fixture","choices":[],"usage":{"prompt_tokens":17,"completion_tokens":9,"total_tokens":26}}\n\n',
  'data: [DONE]\n\n',
].join('');

export const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

export function json(res, status, value, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(value));
}

// Chat-specific handlers can keep exact error/stream behavior while the client
// independently looks up model metadata on a cold cache.
export function withCatalog(handler) {
  return (req, res, call) => {
    if (call.json?.endpoint === 'model_ui_catalog') return json(res, 200, { models: CATALOG });
    if (call.json?.endpoint === 'model_public_catalog') return json(res, 200, PUBLIC_CATALOG);
    return handler(req, res, call);
  };
}

export async function serverFixture(t, { handlers = {}, onCall } = {}) {
  const calls = [];
  const sockets = new Set();
  const errors = [];
  const server = createServer(async (req, res) => {
    try {
      let body = '';
      for await (const chunk of req) body += chunk;
      let parsed;
      try { parsed = body ? JSON.parse(body) : undefined; } catch { /* raw-body assertions live in tests */ }
      const call = { url: req.url, method: req.method, headers: req.headers, body, json: parsed };
      calls.push(call);
      onCall?.(call);
      const handler = handlers[`${req.method} ${req.url}`];
      if (handler) return await handler(req, res, call);
      if (req.url === '/auth/v1/otp' && req.method === 'POST') return json(res, 200, {});
      if (req.url === '/auth/v1/verify' && req.method === 'POST') return json(res, 200, session());
      if (req.url === '/auth/v1/user' && req.method === 'GET') return json(res, 200, { id: USER_ID, email: EMAIL });
      if (req.url === '/auth/v1/token?grant_type=refresh_token' && req.method === 'POST')
        return json(res, 200, session({ access_token: ROTATED_ACCESS, refresh_token: ROTATED_REFRESH, expires_at: FUTURE_SECONDS - 100 }));
      if (req.url === '/api/v1/models' && req.method === 'GET') return json(res, 200, { object: 'list', data: API_MODELS });
      if (req.url === '/functions/v1/chat-gateway' && req.method === 'POST') {
        if (parsed?.endpoint === 'model_ui_catalog') return json(res, 200, { models: CATALOG });
        if (parsed?.endpoint === 'model_public_catalog') return json(res, 200, PUBLIC_CATALOG);
        if (parsed?.endpoint === 'get_quota_status') return json(res, 200, QUOTA);
        if (parsed?.endpoint === 'chat') {
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'x-fixture-upstream': 'preserved' });
          return res.end(SSE);
        }
      }
      return json(res, 404, { error: 'Unexpected fixture request', path: req.url });
    } catch (error) {
      errors.push(error);
      if (!res.headersSent) json(res, 500, { error: 'Fixture handler failed' });
      else res.destroy(error);
    }
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(async () => {
    const closed = new Promise(resolve => server.close(resolve));
    for (const socket of sockets) socket.destroy();
    await closed;
    assert.deepEqual(errors, [], 'localhost fixture handlers must complete without exceptions');
  });
  const root = `http://127.0.0.1:${server.address().port}`;
  return {
    root, calls,
    options: { authBaseURL: root, gatewayURL: root + '/functions/v1/chat-gateway', baseURL: root + '/sdk/v1', apiBaseURL: root + '/api/v1', anonKey: ANON_KEY, timeoutMs: 2_000 },
    requests: (method, url) => calls.filter(call => call.method === method && call.url === url),
    chatRequests: () => calls.filter(call => call.method === 'POST' && call.url === '/functions/v1/chat-gateway' && call.json?.endpoint === 'chat'),
  };
}

export async function pluginFixture(t, { auth = account(), handlers, options = {}, onCall } = {}) {
  const server = await serverFixture(t, { handlers, onCall });
  let current = structuredClone(auth);
  const saved = [];
  const input = { client: { auth: { set: async update => { saved.push(structuredClone(update)); current = structuredClone(update.body); } } } };
  const { default: NexusVAI } = await import('../../index.mjs');
  const plugin = await NexusVAI(input, { ...server.options, ...options });
  return { ...server, plugin, saved, input, getAuth: async () => structuredClone(current), setAuth: value => { current = structuredClone(value); } };
}

export async function chatFixture(t, options = {}) {
  const gatewayPath = 'POST /functions/v1/chat-gateway';
  const handler = options.handlers?.[gatewayPath];
  return pluginFixture(t, {
    ...options,
    handlers: { ...options.handlers, ...(handler ? { [gatewayPath]: withCatalog(handler) } : {}) },
  });
}

// Host defaults may exist in config, but hooks in this test process can only
// contact ephemeral loopback fixtures, never real accounts or inference APIs.
const nativeFetch = globalThis.fetch;
globalThis.fetch = function localOnlyFetch(input, init) {
  const url = new URL(input instanceof Request ? input.url : input);
  assert.ok(['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname), 'tests must not contact real NexusVAI services');
  return nativeFetch(input, init);
};
