import { test } from 'node:test';
import assert from 'node:assert/strict';
import { settings } from '../src/config.mjs';
import { ACCESS, ANON_KEY, API_MODELS, EMAIL, QUOTA, REFRESH, json, pluginFixture } from './helpers/fixture.mjs';

test('settings reject credential-bearing and non-HTTP destinations without echoing secrets', () => {
  for (const field of ['authBaseURL', 'gatewayURL', 'baseURL', 'apiBaseURL']) {
    for (const value of ['file:///tmp/fixture', 'https://user:fixed-password@example.invalid', 'https://example.invalid/?key=fixed-query-secret', 'https://example.invalid/#fixed-hash-secret']) {
      assert.throws(() => settings({ [field]: value }), error => {
        assert.ok(!error.message.includes('fixed-password'));
        assert.ok(!error.message.includes('fixed-query-secret'));
        return true;
      });
    }
  }
  const opts = settings({ authBaseURL: 'http://127.0.0.1:1234/prefix///' });
  assert.equal(opts.authBaseURL, 'http://127.0.0.1:1234/prefix');
});

test('dynamic model_ui_catalog maps only available chat models and preserves exact limits and one SDK protocol', async t => {
  const f = await pluginFixture(t);
  const models = await f.plugin.provider.models({}, { auth: await f.getAuth() });
  assert.deepEqual(Object.keys(models).sort(), ['claude-fixture', 'gpt-fixture']);
  assert.equal(models['claude-fixture'].name, 'Claude fixture');
  assert.equal(models['claude-fixture'].api.id, 'claude-fixture', 'use catalog IDs rather than a hard-coded vendor alias');
  assert.equal(models['claude-fixture'].limit.context, 123_456);
  assert.equal(models['claude-fixture'].limit.output, 7_891);
  assert.equal(models['gpt-fixture'].limit.context, 98_765);
  assert.equal(models['gpt-fixture'].limit.output, 4_321);
  assert.equal(models['claude-fixture'].capabilities.reasoning, true);
  assert.ok(Object.values(models).every(model => model.api.npm === '@ai-sdk/openai-compatible'));
  assert.ok(Object.values(models).every(model => model.api.url === f.root + '/sdk/v1'));
  const call = f.calls[0];
  assert.equal(call.url, '/functions/v1/chat-gateway');
  assert.equal(call.method, 'POST');
  assert.deepEqual(call.json, { endpoint: 'model_ui_catalog' });
  assert.equal(call.headers.apikey, ANON_KEY);
  assert.equal(call.headers.authorization, undefined, 'public catalog must not send an account session');
  assert.ok(!JSON.stringify(models).includes(REFRESH));
});

test('a valid empty catalog is distinguished from discovery failure so old models survive outages', async t => {
  const f = await pluginFixture(t, { handlers: {
    'POST /functions/v1/chat-gateway': (_req, res) => json(res, 503, { code: 'upstream_unavailable' }),
  } });
  await assert.rejects(f.plugin.provider.models({ models: { existing: {} } }, { auth: await f.getAuth() }), /503/);
  const empty = await pluginFixture(t, { handlers: {
    'POST /functions/v1/chat-gateway': (_req, res) => json(res, 200, { models: [] }),
  } });
  assert.deepEqual(await empty.plugin.provider.models({}, { auth: await empty.getAuth() }), {});
  const malformed = await pluginFixture(t, { handlers: {
    'POST /functions/v1/chat-gateway': (_req, res) => json(res, 200, { models: null }),
  } });
  await assert.rejects(malformed.plugin.provider.models({}, { auth: await malformed.getAuth() }));
});

test('discovery honors caller cancellation before any network request', async t => {
  const f = await pluginFixture(t);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(f.plugin.provider.models({}, { auth: await f.getAuth(), signal: controller.signal }), { name: 'AbortError' });
  assert.equal(f.calls.length, 0);
});

test('session usage displays the actual CNY wallet independently from monthly/token allowances', async t => {
  const f = await pluginFixture(t);
  const usage = await f.plugin.auth.usage(f.getAuth);
  assert.equal(usage.user, EMAIL);
  assert.equal(typeof usage.balance, 'string');
  assert.match(usage.balance, /CNY|¥|￥/);
  const wallet = usage.windows.find(window => window.unit === 'CNY' && window.balance === QUOTA.wallet.balance_cny);
  assert.ok(wallet, 'the CNY wallet amount must remain a finite numeric sorting value');
  assert.equal(wallet.used, undefined, 'a wallet without total allowance has no fabricated used percentage');
  assert.equal(wallet.limit, undefined);
  const monthly = usage.windows.find(window => window.limit === QUOTA.monthly_quota && window.amount === QUOTA.monthly_quota - QUOTA.monthly_remaining);
  assert.ok(monthly, 'monthly allowance is separate from money');
  assert.equal(monthly.used, 35);
  const fiveHours = usage.windows.find(window => window.limit === QUOTA.token_window.limit_5h && window.amount === QUOTA.token_window.used_5h);
  assert.ok(fiveHours, 'five-hour token window is separate from money');
  assert.equal(fiveHours.used, 20);
  const week = usage.windows.find(window => window.limit === QUOTA.token_window.limit_week && window.amount === QUOTA.token_window.used_week);
  assert.ok(week, 'weekly token window is separate from money');
  assert.equal(week.used, 20);
  const call = f.calls[0];
  assert.equal(call.url, '/functions/v1/chat-gateway');
  assert.equal(call.json.endpoint, 'get_quota_status');
  assert.equal(call.json.__auth_token, (await f.getAuth()).key);
  assert.equal(call.headers.cookie, undefined);
});

test('quota-only responses do not invent a zero CNY wallet or convert credits into money', async t => {
  const f = await pluginFixture(t, { handlers: {
    'POST /functions/v1/chat-gateway': (_req, res) => json(res, 200, { ok: true, monthly_quota: 50, monthly_remaining: 40, free_pool: { remaining: 12 } }),
  } });
  const usage = await f.plugin.auth.usage(f.getAuth);
  assert.ok(!usage.windows.some(window => window.unit === 'CNY' && window.balance === 0));
  assert.ok(!usage.balance || !/¥|￥|CNY/.test(usage.balance));
  assert.ok(usage.windows.some(window => window.amount === 10 && window.limit === 50));
});

test('API model IDs are enriched from public metadata with exact limits and capabilities, excluding title-only models', async t => {
  const key = 'cancri_sk_' + 'a'.repeat(48);
  const f = await pluginFixture(t, { auth: { type: 'api', key, metadata: { mode: 'api' } } });
  const models = await f.plugin.provider.models({}, { auth: await f.getAuth() });
  assert.deepEqual(Object.keys(models).sort(), ['gpt-6-astra-pro5x', 'gpt-6-sol']);
  assert.ok(API_MODELS.some(row => row.id === 'cancri-alpha-0.8b'), 'API listings really include a non-chat title model');
  assert.equal(models['cancri-alpha-0.8b'], undefined);
  assert.equal(models['public-only-model-fixture'], undefined, 'public catalog must not expand the API-key model ID set');
  assert.equal(models['gpt-6-sol'].limit.context, 1_050_000);
  assert.equal(models['gpt-6-sol'].limit.output, 128_000);
  assert.equal(models['gpt-6-sol'].capabilities.reasoning, true);
  assert.equal(models['gpt-6-sol'].capabilities.input.image, false);
  assert.equal(models['gpt-6-astra-pro5x'].limit.context, 922_000);
  assert.equal(models['gpt-6-astra-pro5x'].limit.output, 128_000);
  assert.equal(models['gpt-6-astra-pro5x'].capabilities.input.image, true, 'multimodal enables vision even when image-generation flag is false');
  for (const model of Object.values(models)) {
    assert.equal(model.api.npm, '@ai-sdk/openai-compatible');
    assert.equal(model.api.url, f.root + '/api/v1');
  }
  const api = f.requests('GET', '/api/v1/models');
  assert.equal(api.length, 1);
  assert.equal(api[0].headers.authorization, `Bearer ${key}`);
  const metadata = f.requests('POST', '/functions/v1/chat-gateway');
  assert.equal(metadata.length, 1);
  assert.deepEqual(metadata[0].json, { endpoint: 'model_public_catalog' });
  assert.equal(metadata[0].headers.apikey, ANON_KEY);
  assert.equal(metadata[0].headers.authorization, undefined);
  assert.equal(metadata[0].headers.cookie, undefined);
  assert.ok(!JSON.stringify(metadata[0]).includes(key));
  assert.ok(!JSON.stringify(metadata[0]).includes(ACCESS));
  assert.equal(f.requests('GET', '/auth/v1/user').length, 0);
});
