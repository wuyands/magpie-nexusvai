import { test } from 'node:test';
import assert from 'node:assert/strict';
import NexusVAI from '../index.mjs';
import { nexusClient } from '../src/client.mjs';
import { settings } from '../src/config.mjs';
import {
  ACCESS, ANON_KEY, EMAIL, EXPIRED_ACCESS, FUTURE_SECONDS, OTHER_ACCESS, REFRESH,
  ROTATED_ACCESS, ROTATED_REFRESH, USER_ID, account, deferred, json, chatFixture as pluginFixture,
  pluginFixture as rawPluginFixture,
  session,
} from './helpers/fixture.mjs';

async function failureOf(promise) {
  let result;
  try { result = await promise; } catch (error) { return error; }
  assert.equal(result?.type, 'failed', 'a failed authentication must never return a successful session');
  return result;
}

function assertNoSecret(value, secrets) {
  const text = value instanceof Error ? `${value.name}: ${value.message} ${value.cause?.message ?? ''}` : JSON.stringify(value);
  for (const secret of secrets) assert.ok(!text.includes(secret), 'failure output must not disclose fixture credentials');
}

test('the only entry export is a side-effect-free async factory and config preserves user settings', async t => {
  const module = await import('../index.mjs');
  assert.deepEqual(Object.keys(module), ['default']);
  const plugin = await NexusVAI();
  assert.equal(plugin.provider.id, 'nexusvai');
  assert.equal(plugin.auth.provider, 'nexusvai');
  const config = { provider: { custom: { name: 'Keep me' }, nexusvai: { name: 'User title', marker: true } } };
  await plugin.config(config);
  assert.equal(config.provider.custom.name, 'Keep me');
  assert.equal(config.provider.nexusvai.name, 'User title');
  assert.equal(config.provider.nexusvai.marker, true);
  const f = await pluginFixture(t);
  const fresh = {};
  await f.plugin.config(fresh);
  assert.equal(fresh.provider.nexusvai.npm, '@ai-sdk/openai-compatible');
  assert.equal(fresh.provider.nexusvai.api, f.root + '/sdk/v1');
  assert.equal(f.calls.length, 0, 'factory and config must not request OTP, catalogs, or inference');
});

test('email OAuth asks only email first, sends OTP once, and verifies the entered code before saving metadata', async t => {
  const f = await pluginFixture(t);
  const method = f.plugin.auth.methods[0];
  assert.equal(method.type, 'oauth');
  assert.deepEqual(method.prompts.map(prompt => prompt.key), ['email']);
  const flow = await method.authorize({ email: `  ${EMAIL.toUpperCase()}  ` });
  assert.equal(flow.method, 'code');
  assert.equal(flow.url ?? '', '');
  assert.equal(typeof flow.instructions, 'string');
  assert.ok(flow.instructions.length > 0);
  assert.equal(f.calls.length, 1, 'OTP is sent by authorize, not during prompt construction');
  const otp = f.requests('POST', '/auth/v1/otp');
  assert.equal(otp.length, 1);
  assert.equal(otp[0].json.email, EMAIL);
  assert.equal(otp[0].json.create_user, false, 'login must opt out of Supabase implicit registration');
  assert.equal(otp[0].headers.apikey, ANON_KEY);
  assert.equal(otp[0].headers.authorization, `Bearer ${ANON_KEY}`);
  assert.equal(f.requests('POST', '/auth/v1/verify').length, 0);

  const result = await flow.callback('654321');
  assert.equal(result.type, 'success');
  assert.equal(result.key, ACCESS);
  assert.equal(result.metadata.refreshToken, REFRESH);
  assert.equal(result.metadata.expiresAt, FUTURE_SECONDS * 1_000);
  assert.equal(result.metadata.email, EMAIL);
  assert.equal(result.metadata.userId, USER_ID);
  assert.equal(result.metadata.mode, 'session');
  const verify = f.requests('POST', '/auth/v1/verify');
  assert.equal(verify.length, 1);
  assert.equal(verify[0].json.email, EMAIL);
  assert.equal(verify[0].json.token, '654321');
  assert.equal(verify[0].json.type, 'email');
  assert.equal(f.requests('POST', '/auth/v1/otp').length, 1, 'callback must not resend email');
  assert.equal(f.requests('GET', '/auth/v1/user').length, 1);
  assert.equal(f.requests('GET', '/auth/v1/user')[0].headers.authorization, `Bearer ${ACCESS}`);
});

test('numeric QQ email still explicitly disables registration', async t => {
  const f = await pluginFixture(t);
  await f.plugin.auth.methods[0].authorize({ email: '123456789@qq.com' });
  assert.equal(f.requests('POST', '/auth/v1/otp')[0].json.create_user, false);
});

test('incorrect OTP returns a sanitized failure without profile lookup or persisted auth', async t => {
  const f = await pluginFixture(t, { handlers: {
    'POST /auth/v1/verify': (_req, res) => json(res, 403, { error_code: 'otp_expired', message: `bad code 654321; ${REFRESH}` }),
  } });
  const flow = await f.plugin.auth.methods[0].authorize({ email: EMAIL });
  const failure = await failureOf(flow.callback('654321'));
  assertNoSecret(failure, ['654321', REFRESH]);
  assert.equal(f.requests('GET', '/auth/v1/user').length, 0);
  assert.equal(f.saved.length, 0);
});

test('authorize and code callback propagate cancellation without a late successful login', { timeout: 5_000 }, async t => {
  const verifying = deferred();
  const release = deferred();
  t.after(() => release.resolve());
  const f = await pluginFixture(t, { handlers: {
    'POST /auth/v1/verify': async (_req, res) => { verifying.resolve(); await release.promise; json(res, 200, session()); },
  } });
  const cancelled = new AbortController();
  cancelled.abort();
  await failureOf(f.plugin.auth.methods[0].authorize({ email: EMAIL }, { signal: cancelled.signal }));
  assert.equal(f.calls.length, 0);
  const flow = await f.plugin.auth.methods[0].authorize({ email: EMAIL });
  const controller = new AbortController();
  const pending = failureOf(flow.callback('654321', { signal: controller.signal }));
  await verifying.promise;
  controller.abort();
  const failure = await pending;
  assertNoSecret(failure, ['654321', ACCESS, REFRESH]);
  release.resolve();
  assert.equal(f.requests('GET', '/auth/v1/user').length, 0);
  assert.equal(f.saved.length, 0);
});

const serializedSession = JSON.stringify(session());
const base64Session = 'base64-' + Buffer.from(serializedSession).toString('base64url');
const middle = Math.floor(base64Session.length / 2);
const imports = [
  ['Supabase session JSON', serializedSession, true],
  ['localStorage export', JSON.stringify({ cancri_supabase_auth: serializedSession }), true],
  ['access token', ACCESS, false],
  ['Bearer access token', `Bearer ${ACCESS}`, false],
  ['percent-encoded Supabase Cookie', `sb-fixture-auth-token=${encodeURIComponent(serializedSession)}; cf_clearance=fixed-unused`, true],
  ['reversed chunked Supabase base64 Cookie', `sb-fixture-auth-token.1=${base64Session.slice(middle)}; sb-fixture-auth-token.0=${base64Session.slice(0, middle)}; other=fixed-unused`, true],
];
for (const [label, value, hasRefresh] of imports) {
  test(`Cookie/Session login accepts ${label} and validates /auth/v1/user`, async t => {
    const f = await pluginFixture(t);
    const method = f.plugin.auth.methods[1];
    assert.equal(method.type, 'api');
    assert.equal(method.keyless, true);
    assert.ok(method.prompts.every(prompt => prompt.type === 'password'));
    const result = await method.authorize({ session: value });
    assert.equal(result.type, 'success');
    assert.equal(result.key, ACCESS);
    assert.equal(result.metadata.email, EMAIL);
    assert.equal(result.metadata.userId, USER_ID);
    assert.equal(result.metadata.expiresAt, FUTURE_SECONDS * 1_000);
    if (hasRefresh) assert.equal(result.metadata.refreshToken, REFRESH);
    const user = f.requests('GET', '/auth/v1/user');
    assert.equal(user.length, 1);
    assert.equal(user[0].headers.authorization, `Bearer ${ACCESS}`);
    assert.equal(user[0].headers.apikey, ANON_KEY);
    assert.equal(user[0].headers.cookie, undefined, 'browser cookies are parsed locally, never forwarded');
    assert.equal(f.requests('POST', '/auth/v1/otp').length, 0);
  });
}

test('ordinary Cloudflare cookies fail locally and do not echo raw cookie secrets', async t => {
  const f = await pluginFixture(t);
  const clearance = 'fixed-clearance-fixture-secret';
  let failure;
  try { await f.plugin.auth.methods[1].authorize({ session: `cf_clearance=${clearance}; _ga=fixed-ga-fixture` }); }
  catch (error) { failure = error; }
  assert.ok(failure, 'plain Cloudflare cookie should fail session parsing');
  assertNoSecret(failure, [clearance, 'fixed-ga-fixture']);
  assert.equal(f.calls.length, 0);
});

test('a rejected /auth/v1/user session never becomes a valid imported account', async t => {
  const f = await pluginFixture(t, { handlers: {
    'GET /auth/v1/user': (_req, res) => json(res, 401, { message: `invalid fixture session ${ACCESS}` }),
  } });
  const failure = await failureOf(f.plugin.auth.methods[1].authorize({ session: ACCESS }));
  assertNoSecret(failure, [ACCESS]);
  assert.equal(f.saved.length, 0);
});

test('expired session refresh is single-flight across concurrent requests and persists full rotated auth', { timeout: 5_000 }, async t => {
  const refreshing = deferred();
  const release = deferred();
  t.after(() => release.resolve());
  const f = await pluginFixture(t, { auth: account({
    key: EXPIRED_ACCESS,
    metadata: { mode: 'session', refreshToken: REFRESH, expiresAt: 1_000, email: EMAIL, userId: USER_ID, customFixture: 'keep-this' },
  }), handlers: {
    'POST /auth/v1/token?grant_type=refresh_token': async (_req, res, call) => {
      assert.deepEqual(call.json, { refresh_token: REFRESH });
      refreshing.resolve();
      await release.promise;
      json(res, 200, session({ access_token: ROTATED_ACCESS, refresh_token: ROTATED_REFRESH, expires_at: FUTURE_SECONDS - 100 }));
    },
  } });
  const transport = await f.plugin.auth.loader(f.getAuth);
  const first = f.plugin.auth.usage(f.getAuth);
  await refreshing.promise;
  const second = f.plugin.auth.usage(f.getAuth);
  const third = transport.fetch(f.root + '/sdk/v1/chat/completions', { method: 'POST', body: '{"model":"gpt-fixture","messages":[],"stream":true}' });
  release.resolve();
  const [usageA, usageB, response] = await Promise.all([first, second, third]);
  await response.text();
  assert.equal(typeof usageA.balance, 'string');
  assert.equal(usageB.balance, usageA.balance);
  assert.equal(f.requests('POST', '/auth/v1/token?grant_type=refresh_token').length, 1);
  const stored = await f.getAuth();
  assert.equal(stored.type, 'api');
  assert.equal(stored.key, ROTATED_ACCESS);
  assert.equal(stored.metadata.refreshToken, ROTATED_REFRESH);
  assert.equal(stored.metadata.email, EMAIL);
  assert.equal(stored.metadata.expiresAt, (FUTURE_SECONDS - 100) * 1_000);
  assert.equal(stored.metadata.customFixture, 'keep-this');
  assert.equal(f.saved.length, 1);
  assert.equal(f.saved[0].path.id, 'nexusvai');
  assert.equal(f.saved[0].body.type, 'api');
  assert.ok(f.chatRequests().every(call => call.json.__auth_token === ROTATED_ACCESS));
  assert.ok(f.calls.filter(call => call.json?.endpoint === 'model_ui_catalog').every(call => call.json.__auth_token === undefined));
});

for (const trigger of ['expired', '401']) {
  test(`a late refresh never overwrites a switched account or sends the original messages to it (${trigger})`, { timeout: 5_000 }, async t => {
    const refreshing = deferred();
    const release = deferred();
    t.after(() => release.resolve());
    const originalKey = trigger === 'expired' ? EXPIRED_ACCESS : ACCESS;
    const messages = [{ role: 'user', content: 'private-fixture-message-owned-by-account-a' }];
    const f = await pluginFixture(t, { auth: account({ key: originalKey, metadata: {
      mode: 'session', refreshToken: REFRESH, expiresAt: trigger === 'expired' ? 1_000 : FUTURE_SECONDS * 1_000,
      email: EMAIL, userId: USER_ID,
    } }), handlers: {
      'POST /auth/v1/token?grant_type=refresh_token': async (_req, res) => {
        refreshing.resolve(); await release.promise;
        json(res, 200, session({ access_token: ROTATED_ACCESS, refresh_token: ROTATED_REFRESH }));
      },
      'POST /functions/v1/chat-gateway': (_req, res, call) => {
        if (trigger === '401' && call.json.__auth_token === originalKey) return json(res, 401, { code: 'invalid_session' });
        return json(res, 200, { choices: [{ message: { role: 'assistant', content: 'this must not succeed after switching users' } }] });
      },
    } });
    const transport = await f.plugin.auth.loader(f.getAuth);
    const pending = transport.fetch(f.root + '/sdk/v1/chat/completions', {
      method: 'POST', body: JSON.stringify({ model: 'gpt-fixture', messages, stream: false }),
    }).then(response => ({ response }), error => ({ error }));
    await refreshing.promise;
    const other = account({ key: OTHER_ACCESS, metadata: {
      mode: 'session', email: 'second-fixture@example.invalid', userId: '00000000-0000-4000-8000-000000000002',
      expiresAt: FUTURE_SECONDS * 1_000, customFixture: 'second-account',
    } });
    f.setAuth(other);
    release.resolve();
    const outcome = await pending;
    if (outcome.response) await outcome.response.body?.cancel();
    assert.deepEqual(await f.getAuth(), other, 'current-account identity wins over stale refresh completion');
    assert.equal(f.saved.length, 0, 'stale refresh must not call client.auth.set in the new account scope');
    const gateway = f.chatRequests();
    assert.ok(gateway.every(call => call.json.__auth_token !== OTHER_ACCESS), 'an account-A request must never acquire account-B credentials');
    assert.equal(gateway.length, trigger === 'expired' ? 0 : 1, 'only an initial account-A request is allowed before a reactive refresh');
    if (trigger === '401') {
      assert.equal(gateway[0].json.__auth_token, originalKey);
      assert.deepEqual(gateway[0].json.messages, messages);
    }
    assert.ok(outcome.error, 'switching users must reject the pending account-A request');
    assert.equal(outcome.error.name, 'AccountChangedError');
    assert.equal(outcome.error.code, 'ACCOUNT_CHANGED');
    assertNoSecret(outcome.error, [originalKey, OTHER_ACCESS, 'private-fixture-message-owned-by-account-a']);
  });

  test(`same-user token rotation during pending refresh continues with the current token (${trigger})`, { timeout: 5_000 }, async t => {
    const refreshing = deferred();
    const release = deferred();
    t.after(() => release.resolve());
    const originalKey = trigger === 'expired' ? EXPIRED_ACCESS : ACCESS;
    const messages = [{ role: 'user', content: 'same-user-concurrent-rotation-fixture' }];
    const f = await pluginFixture(t, { auth: account({ key: originalKey, metadata: {
      mode: 'session', refreshToken: REFRESH, expiresAt: trigger === 'expired' ? 1_000 : FUTURE_SECONDS * 1_000,
      email: EMAIL, userId: USER_ID,
    } }), handlers: {
      'POST /auth/v1/token?grant_type=refresh_token': async (_req, res) => {
        refreshing.resolve(); await release.promise;
        json(res, 200, session({ access_token: ACCESS, refresh_token: 'refresh-late-fixture-only' }));
      },
      'POST /functions/v1/chat-gateway': (_req, res, call) => call.json.__auth_token === ROTATED_ACCESS
        ? json(res, 200, { choices: [{ message: { role: 'assistant', content: 'same-user-rotation-succeeded' } }] })
        : json(res, 401, { code: 'invalid_session' }),
    } });
    const transport = await f.plugin.auth.loader(f.getAuth);
    const pending = transport.fetch(f.root + '/sdk/v1/chat/completions', {
      method: 'POST', body: JSON.stringify({ model: 'gpt-fixture', messages, stream: false }),
    });
    await refreshing.promise;
    const rotated = account({ key: ROTATED_ACCESS, metadata: {
      mode: 'session', refreshToken: ROTATED_REFRESH, email: EMAIL, userId: USER_ID,
      expiresAt: (FUTURE_SECONDS - 100) * 1_000, customFixture: 'concurrent-rotation-is-newer',
    } });
    f.setAuth(rotated);
    release.resolve();
    const response = await pending;
    assert.equal(response.status, 200, 'rotating credentials for the same identity should not abort the request');
    assert.equal((await response.json()).choices[0].message.content, 'same-user-rotation-succeeded');
    assert.deepEqual(await f.getAuth(), rotated, 'the late refresh must not replace a newer same-user session');
    assert.equal(f.saved.length, 0);
    const gateway = f.chatRequests();
    assert.equal(gateway.length, trigger === 'expired' ? 1 : 2);
    assert.equal(gateway.at(-1).json.__auth_token, ROTATED_ACCESS);
    assert.deepEqual(gateway.at(-1).json.messages, messages);
    assert.equal(f.requests('POST', '/auth/v1/token?grant_type=refresh_token').length, 1);
  });
}

test('renew rejects changed opaque tokens when neither session has a comparable account identity', async t => {
  const original = account({ key: 'opaque-original-fixed-fixture', metadata: {
    mode: 'session', refreshToken: REFRESH, expiresAt: FUTURE_SECONDS * 1_000,
  } });
  const changed = account({ key: 'opaque-changed-fixed-fixture', metadata: {
    mode: 'session', refreshToken: 'opaque-changed-refresh-fixture', expiresAt: FUTURE_SECONDS * 1_000,
  } });
  const f = await pluginFixture(t, { auth: original });
  const client = nexusClient(f.input, settings(f.options));
  f.setAuth(changed);
  await assert.rejects(client.renew(f.getAuth, original), error => {
    assert.equal(error.name, 'AccountChangedError');
    assert.equal(error.code, 'ACCOUNT_CHANGED');
    assertNoSecret(error, [original.key, changed.key, REFRESH]);
    return true;
  });
  assert.equal(f.calls.length, 0);
  assert.equal(f.saved.length, 0);
  assert.deepEqual(await f.getAuth(), changed);
});

test('a cold model metadata lookup cannot deliver the original account messages after an account switch', { timeout: 5_000 }, async t => {
  const loading = deferred();
  const release = deferred();
  t.after(() => release.resolve());
  const f = await rawPluginFixture(t, { handlers: {
    'POST /functions/v1/chat-gateway': async (_req, res, call) => {
      if (call.json.endpoint === 'model_ui_catalog') {
        loading.resolve(); await release.promise;
        return json(res, 200, { models: [{ id: 'gpt-fixture', chat: true, available: true, maxInputTokens: 32_768, maxOutputTokens: 4_096 }] });
      }
      return json(res, 200, { choices: [] });
    },
  } });
  const transport = await f.plugin.auth.loader(f.getAuth);
  const pending = transport.fetch(f.root + '/sdk/v1/chat/completions', {
    method: 'POST', body: JSON.stringify({ model: 'gpt-fixture', messages: [{ role: 'user', content: 'private-before-model-lookup-fixture' }] }),
  }).then(response => ({ response }), error => ({ error }));
  await loading.promise;
  const changed = fullIdentity(OTHER_ACCESS, '00000000-0000-4000-8000-000000000002', 'changed-fixture@example.invalid');
  f.setAuth(changed);
  release.resolve();
  const outcome = await pending;
  if (outcome.response) await outcome.response.body?.cancel();
  assert.ok(outcome.error);
  assert.equal(outcome.error.name, 'AccountChangedError');
  assert.equal(outcome.error.code, 'ACCOUNT_CHANGED');
  assertNoSecret(outcome.error, [ACCESS, OTHER_ACCESS, 'private-before-model-lookup-fixture']);
  assert.equal(f.chatRequests().length, 0);
  assert.equal(f.saved.length, 0);
  assert.deepEqual(await f.getAuth(), changed);
  const catalogs = f.calls.filter(call => call.json?.endpoint === 'model_ui_catalog');
  assert.equal(catalogs.length, 1);
  assert.deepEqual(catalogs[0].json, { endpoint: 'model_ui_catalog' });
  assert.equal(catalogs[0].headers.authorization, undefined);
  assert.equal(catalogs[0].headers.cookie, undefined);
});

const fullIdentity = (key, userId, email) => account({ key, metadata: {
  mode: 'session', email, userId, expiresAt: FUTURE_SECONDS * 1_000,
} });
for (const { label, original, changed } of [
  { label: 'different userId despite same email', original: account(),
    changed: fullIdentity(OTHER_ACCESS, '00000000-0000-4000-8000-000000000002', EMAIL) },
  { label: 'changed email despite same userId', original: account(),
    changed: fullIdentity(ROTATED_ACCESS, USER_ID, 'changed-fixture@example.invalid') },
]) {
  test(`switching identity while the initial 401 is in flight cannot retry the old messages (${label})`, { timeout: 5_000 }, async t => {
    const requested = deferred();
    const unauthorized = deferred();
    t.after(() => unauthorized.resolve());
    const messages = [{ role: 'user', content: 'account-a-message-before-401-fixture' }];
    const f = await pluginFixture(t, { auth: original, handlers: {
      'POST /functions/v1/chat-gateway': async (_req, res, call) => {
        if (call.json.__auth_token !== original.key) return json(res, 200, { choices: [] });
        requested.resolve(); await unauthorized.promise;
        return json(res, 401, { code: 'invalid_session' });
      },
    } });
    const transport = await f.plugin.auth.loader(f.getAuth);
    const pending = transport.fetch(f.root + '/sdk/v1/chat/completions', {
      method: 'POST', body: JSON.stringify({ model: 'gpt-fixture', messages, stream: false }),
    }).then(response => ({ response }), error => ({ error }));
    await requested.promise;
    f.setAuth(changed);
    unauthorized.resolve();
    const outcome = await pending;
    if (outcome.response) await outcome.response.body?.cancel();
    assert.equal(f.requests('POST', '/auth/v1/token?grant_type=refresh_token').length, 0);
    assert.equal(f.saved.length, 0);
    assert.deepEqual(await f.getAuth(), changed);
    const gateway = f.chatRequests();
    assert.equal(gateway.length, 1, 'the first renew check must also enforce account identity before replay');
    assert.equal(gateway[0].json.__auth_token, original.key);
    assert.deepEqual(gateway[0].json.messages, messages);
    assert.ok(outcome.error, 'identity conflict or uncertainty must reject the pending request');
    assert.equal(outcome.error.name, 'AccountChangedError');
    assert.equal(outcome.error.code, 'ACCOUNT_CHANGED');
    assertNoSecret(outcome.error, [original.key, changed.key, messages[0].content]);
  });
}
