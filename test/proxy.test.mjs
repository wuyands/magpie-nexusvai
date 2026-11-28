import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACCESS, ANON_KEY, OTHER_ACCESS, ROTATED_ACCESS, ROTATED_REFRESH, SSE, account, deferred, json, chatFixture as pluginFixture, session } from './helpers/fixture.mjs';

const chatBody = (overrides = {}) => ({ model: 'gpt-fixture', messages: [{ role: 'user', content: 'fixture question' }], stream: true, ...overrides });

test('SDK chat maps to webpage gateway with current-account body token, preserves tool parameters, and strips credential headers', { timeout: 5_000 }, async t => {
  const tail = deferred();
  t.after(() => tail.resolve());
  const bytes = Buffer.from(SSE);
  // Split in the middle of UTF-8 reasoning text, not at a tidy event boundary.
  const split = bytes.indexOf(Buffer.from('推理')) + 1;
  const f = await pluginFixture(t, { handlers: {
    'POST /functions/v1/chat-gateway': async (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'x-fixture-upstream': 'preserved' });
      res.write(bytes.subarray(0, split));
      await tail.promise;
      res.end(bytes.subarray(split));
    },
  } });
  const transport = await f.plugin.auth.loader(f.getAuth);
  assert.equal(transport.baseURL, f.root + '/sdk/v1');
  f.setAuth(account({ key: OTHER_ACCESS }));
  const fields = chatBody({
    tools: [{ type: 'function', function: { name: 'weather', description: 'fixture tool', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }],
    tool_choice: { type: 'function', function: { name: 'weather' } },
    parallel_tool_calls: false,
    stream_options: { include_usage: true },
    max_tokens: 321,
    temperature: 0.2,
  });
  const response = await transport.fetch(f.root + '/sdk/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer stale-fixture-token', cookie: 'cf_clearance=drop-fixture', 'x-api-key': 'stale-api-fixture', 'x-goog-api-key': 'stale-google-fixture', 'content-length': '1', 'content-type': 'application/json', 'x-captcha-token': 'fixed-captcha-fixture' },
    body: JSON.stringify({ ...fields, endpoint: 'api_delete_key', __auth_token: 'attacker-fixture-token' }),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  assert.equal(response.headers.get('x-fixture-upstream'), 'preserved');
  const reader = response.body.getReader();
  const chunks = [];
  let prefixLength = 0;
  while (prefixLength < split) {
    const part = await reader.read();
    assert.equal(part.done, false, 'SSE prefix is readable while the upstream tail is still held');
    chunks.push(part.value);
    prefixLength += part.value.byteLength;
  }
  assert.deepEqual(Buffer.concat(chunks), bytes.subarray(0, split));
  tail.resolve();
  for (;;) { const next = await reader.read(); if (next.done) break; chunks.push(next.value); }
  assert.deepEqual(Buffer.concat(chunks), bytes, 'reasoning, tools, usage, comments, CRLF, and [DONE] must survive byte-for-byte');

  assert.equal(f.chatRequests().length, 1);
  const call = f.chatRequests()[0];
  assert.equal(call.url, '/functions/v1/chat-gateway');
  assert.equal(call.method, 'POST');
  assert.equal(call.json.endpoint, 'chat');
  assert.equal(call.json.__auth_token, OTHER_ACCESS);
  for (const [key, value] of Object.entries(fields)) assert.deepEqual(call.json[key], value, `preserve SDK field ${key}`);
  assert.equal(call.headers.apikey, ANON_KEY);
  assert.equal(call.headers.authorization, undefined);
  assert.equal(call.headers.cookie, undefined);
  assert.equal(call.headers['x-api-key'], undefined);
  assert.equal(call.headers['x-goog-api-key'], undefined);
  assert.equal(call.headers['x-captcha-token'], 'fixed-captcha-fixture');
  assert.equal(Number(call.headers['content-length']), Buffer.byteLength(call.body), 'rewritten body needs a newly computed length');
  assert.ok(!JSON.stringify(call).includes('attacker-fixture-token'));
  assert.ok(!JSON.stringify(call).includes('stale-fixture-token'));
});

test('thinking model metadata controls the webpage enable_thinking field without overriding an explicit false', async t => {
  const f = await pluginFixture(t);
  const transport = await f.plugin.auth.loader(f.getAuth);
  const cases = [
    { body: chatBody({ model: 'claude-fixture' }), expected: true },
    { body: chatBody({ model: 'claude-fixture', enable_thinking: false }), expected: false },
    { body: chatBody({ model: 'gpt-fixture' }), expected: undefined },
  ];
  for (const { body, expected } of cases) {
    const response = await transport.fetch(f.root + '/sdk/v1/chat/completions', { method: 'POST', body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), SSE);
    const call = f.chatRequests().at(-1);
    assert.equal(call.json.enable_thinking, expected);
    if (expected === undefined) assert.ok(!Object.hasOwn(call.json, 'enable_thinking'), 'ordinary models do not receive a fabricated reasoning option');
  }
  assert.equal(f.chatRequests().length, cases.length);
  for (const metadata of f.calls.filter(call => call.json?.endpoint === 'model_ui_catalog')) {
    assert.equal(metadata.headers.authorization, undefined);
    assert.equal(metadata.headers.cookie, undefined);
    assert.deepEqual(metadata.json, { endpoint: 'model_ui_catalog' });
  }
});

test('transport accepts a native Request and keeps tool-result messages intact', async t => {
  const f = await pluginFixture(t);
  const transport = await f.plugin.auth.loader(f.getAuth);
  const messages = [
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_fixture', type: 'function', function: { name: 'weather', arguments: '{"city":"北京"}' } }] },
    { role: 'tool', tool_call_id: 'call_fixture', content: '{"temperature":20}' },
  ];
  const request = new Request(f.root + '/sdk/v1/chat/completions', { method: 'POST', headers: { authorization: 'Bearer drop-request-fixture', cookie: 'drop=this-fixture' }, body: JSON.stringify(chatBody({ messages })) });
  const response = await transport.fetch(request);
  assert.equal(await response.text(), SSE);
  assert.deepEqual(f.chatRequests()[0].json.messages, messages);
  assert.equal(f.chatRequests()[0].headers.authorization, undefined);
  assert.equal(f.chatRequests()[0].headers.cookie, undefined);
  assert.equal(f.chatRequests()[0].json.__auth_token, ACCESS);
});

test('transport rejects cross-origin, prefix escape, other protocol paths, and non-POST requests before sending', async t => {
  const f = await pluginFixture(t);
  const transport = await f.plugin.auth.loader(f.getAuth);
  for (const url of [
    `http://localhost:${new URL(f.root).port}/sdk/v1/chat/completions`,
    f.root + '/other/v1/chat/completions',
    f.root + '/sdk/v10/chat/completions',
    f.root + '/sdk/v1/chat/completions/extra',
    f.root + '/sdk/v1/responses',
    f.root + '/sdk/v1/messages',
    f.root + '/sdk/v1/../chat/completions',
  ]) await assert.rejects(transport.fetch(url, { method: 'POST', body: JSON.stringify(chatBody()) }));
  await assert.rejects(transport.fetch(f.root + '/sdk/v1/chat/completions', { method: 'GET' }));
  assert.equal(f.calls.length, 0);
});

test('429 and Retry-After are returned unchanged without replaying a potentially billable chat', async t => {
  const errorBody = '{"error":{"code":"rate_limit","message":"fixture rate limit"}}';
  const f = await pluginFixture(t, { handlers: {
    'POST /functions/v1/chat-gateway': (_req, res) => { res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '17', 'x-fixture-upstream': 'limited' }); res.end(errorBody); },
  } });
  const transport = await f.plugin.auth.loader(f.getAuth);
  const response = await transport.fetch(f.root + '/sdk/v1/chat/completions', { method: 'POST', body: JSON.stringify(chatBody()) });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '17');
  assert.equal(response.headers.get('x-fixture-upstream'), 'limited');
  assert.equal(await response.text(), errorBody);
  assert.equal(f.chatRequests().length, 1);
  assert.equal(f.saved.length, 0);
});

test('a transient busy 429 is retried once and the retry response is returned', { timeout: 5_000 }, async t => {
  let calls = 0;
  const f = await pluginFixture(t, { handlers: {
    'POST /functions/v1/chat-gateway': (_req, res) => {
      calls += 1;
      return calls === 1
        ? json(res, 429, { error: { code: 'model_queue_full', message: 'fixture queue full' } })
        : json(res, 200, { id: 'completion-fixture', choices: [{ message: { role: 'assistant', content: 'busy retry fixture' } }] });
    },
  } });
  const transport = await f.plugin.auth.loader(f.getAuth);
  const response = await transport.fetch(f.root + '/sdk/v1/chat/completions', { method: 'POST', body: JSON.stringify(chatBody({ stream: false })) });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).choices[0].message.content, 'busy retry fixture');
  assert.equal(f.chatRequests().length, 2);
});

test('a persistently busy 429 answers with wording that cannot trip a quota breaker', { timeout: 5_000 }, async t => {
  const f = await pluginFixture(t, { handlers: {
    'POST /functions/v1/chat-gateway': (_req, res) => {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '12' });
      res.end('{"error":{"code":"welfare_concurrent_limit","message":"当前模型额度已用完，请切换其他模型再试。"}}');
    },
  } });
  const transport = await f.plugin.auth.loader(f.getAuth);
  const response = await transport.fetch(f.root + '/sdk/v1/chat/completions', { method: 'POST', body: JSON.stringify(chatBody({ stream: false })) });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '12');
  const body = await response.json();
  assert.equal(body.error.code, 'model_busy');
  assert.doesNotMatch(JSON.stringify(body), /额度|余额|欠费|限流|套餐|上限/);
  assert.equal(f.chatRequests().length, 2);
});

test('a real exhausted-allowance 429 is returned untouched and never replayed', async t => {
  const errorBody = '{"error":{"code":"free_pool_exhausted","message":"本月免费共享池（1亿 token）已用完"}}';
  const f = await pluginFixture(t, { handlers: {
    'POST /functions/v1/chat-gateway': (_req, res) => { res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '60', 'x-fixture-upstream': 'exhausted' }); res.end(errorBody); },
  } });
  const transport = await f.plugin.auth.loader(f.getAuth);
  const response = await transport.fetch(f.root + '/sdk/v1/chat/completions', { method: 'POST', body: JSON.stringify(chatBody({ stream: false })) });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '60');
  assert.equal(response.headers.get('x-fixture-upstream'), 'exhausted');
  assert.equal(await response.text(), errorBody);
  assert.equal(f.chatRequests().length, 1);
  assert.equal(f.saved.length, 0);
});

test('cancelling during the busy retry delay stops before a second chat is sent', { timeout: 5_000 }, async t => {
  const f = await pluginFixture(t, { handlers: {
    'POST /functions/v1/chat-gateway': (_req, res) => json(res, 429, { error: { code: 'model_queue_full', message: 'fixture queue full' } }),
  } });
  const transport = await f.plugin.auth.loader(f.getAuth);
  const controller = new AbortController();
  t.after(() => controller.abort());
  setTimeout(() => controller.abort(new Error('fixture cancel')), 200);
  const request = new Request(f.root + '/sdk/v1/chat/completions', { method: 'POST', body: JSON.stringify(chatBody({ stream: false })), signal: controller.signal });
  await assert.rejects(() => transport.fetch(request));
  assert.equal(f.chatRequests().length, 1);
});

test('webpage chat carries the site turn fields, ask-user flag and default sampling', async t => {
  const fixture = await pluginFixture(t, { handlers: {
    'POST /functions/v1/chat-gateway': (_req, res) => json(res, 200, { id: 'completion-fixture', choices: [{ message: { role: 'assistant', content: 'turn fixture' } }] }),
  } });
  const transport = await fixture.plugin.auth.loader(fixture.getAuth);
  const response = await transport.fetch(fixture.root + '/sdk/v1/chat/completions', { method: 'POST', body: JSON.stringify(chatBody({ stream: false })) });
  assert.equal(response.status, 200);
  const sent = fixture.chatRequests()[0].json;
  assert.equal(sent.endpoint, 'chat');
  assert.match(sent.client_turn_id, /^turn_\d+_[a-z0-9]{8}$/);
  assert.equal(sent.request_kind, 'direct_chat');
  assert.equal(typeof sent.queue_session_id, 'string');
  assert.equal(sent.cancri_ask_user, true);
  assert.equal(sent.temperature, 0.6);
  assert.equal(sent.web_search_enabled, false);
  assert.equal(sent.__auth_token, ACCESS);
});

test('model permission 403 remains a model error and never rotates the account', async t => {
  const f = await pluginFixture(t, { handlers: {
    'POST /functions/v1/chat-gateway': (_req, res) => json(res, 403, { code: 'model_not_allowed', message: 'fixture plan restriction' }),
  } });
  const transport = await f.plugin.auth.loader(f.getAuth);
  const response = await transport.fetch(f.root + '/sdk/v1/chat/completions', { method: 'POST', body: JSON.stringify(chatBody()) });
  assert.equal(response.status, 403);
  assert.equal((await response.json()).code, 'model_not_allowed');
  assert.equal(f.chatRequests().length, 1);
  assert.equal(f.saved.length, 0);
});

test('invalid session renews once, persists rotated refresh metadata, and retries chat with the new body token', async t => {
  const f = await pluginFixture(t, { handlers: {
    'POST /functions/v1/chat-gateway': (_req, res, call) => call.json.__auth_token === ROTATED_ACCESS
      ? json(res, 200, { id: 'completion-fixture', choices: [{ message: { role: 'assistant', content: 'renewed fixture' } }] })
      : json(res, 401, { code: 'invalid_session' }),
  } });
  const transport = await f.plugin.auth.loader(f.getAuth);
  const response = await transport.fetch(f.root + '/sdk/v1/chat/completions', { method: 'POST', body: JSON.stringify(chatBody({ stream: false })) });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).choices[0].message.content, 'renewed fixture');
  assert.equal(f.requests('POST', '/auth/v1/token?grant_type=refresh_token').length, 1);
  assert.equal(f.chatRequests().length, 2);
  assert.equal((await f.getAuth()).key, ROTATED_ACCESS);
  assert.equal((await f.getAuth()).metadata.refreshToken, ROTATED_REFRESH);
});

test('an already aborted SDK request never reaches the fixture', async t => {
  const f = await pluginFixture(t);
  const transport = await f.plugin.auth.loader(f.getAuth);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(transport.fetch(f.root + '/sdk/v1/chat/completions', { method: 'POST', signal: controller.signal, body: JSON.stringify(chatBody()) }), { name: 'AbortError' });
  assert.equal(f.calls.length, 0);
});

test('aborting a native Request interrupts the returned SSE body', { timeout: 5_000 }, async t => {
  const tail = deferred();
  t.after(() => tail.resolve());
  const f = await pluginFixture(t, { handlers: {
    'POST /functions/v1/chat-gateway': async (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"first"}}]}\n\n');
      await tail.promise;
      res.end('data: [DONE]\n\n');
    },
  } });
  const transport = await f.plugin.auth.loader(f.getAuth);
  const controller = new AbortController();
  const request = new Request(f.root + '/sdk/v1/chat/completions', { method: 'POST', signal: controller.signal, body: JSON.stringify(chatBody()) });
  const response = await transport.fetch(request);
  const reader = response.body.getReader();
  assert.equal((await reader.read()).done, false);
  controller.abort();
  await assert.rejects(reader.read(), { name: 'AbortError' });
  tail.resolve();
});

test('chat streaming uses the host cancellation lifetime rather than the short control-plane timeout', { timeout: 5_000 }, async t => {
  const f = await pluginFixture(t, { options: { timeoutMs: 1_000 }, handlers: {
    'POST /functions/v1/chat-gateway': (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"start"}}]}\n\n');
      const timer = setTimeout(() => res.end('data: [DONE]\n\n'), 1_150);
      res.on('close', () => clearTimeout(timer));
    },
  } });
  const transport = await f.plugin.auth.loader(f.getAuth);
  const response = await transport.fetch(f.root + '/sdk/v1/chat/completions', { method: 'POST', body: JSON.stringify(chatBody()) });
  assert.match(await response.text(), /data: \[DONE\]/);
});
