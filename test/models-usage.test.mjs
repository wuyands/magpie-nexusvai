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

function catalogRowsFixture(t, rows, options = {}) {
  return pluginFixture(t, { options, handlers: {
    'POST /functions/v1/chat-gateway': (_req, res, call) => {
      assert.equal(call.json?.endpoint, 'model_ui_catalog');
      return json(res, 200, { models: rows });
    },
  } });
}

for (const { label, row, free } of [
  { label: 'free tiers identify Gemini without a free name or prices', free: true,
    row: { id: 'gemini-2.5-flash-lite', displayName: 'Gemini 2.5 Flash Lite', gateCostTier: 'free', costTier: 'free' } },
  { label: 'free gate wins over paid cost tier and false welfare', free: true,
    row: { id: 'gate-eligible', gateCostTier: 'free', costTier: 'paid', isWelfare: false } },
  { label: 'paid gate wins over free cost tier and true welfare', free: false,
    row: { id: 'gate-billed', gateCostTier: 'paid', costTier: 'free', isWelfare: true } },
  { label: 'cost tier supplies free eligibility when the gate is absent', free: true,
    row: { id: 'cost-eligible', costTier: 'free' } },
  { label: 'boolean welfare supplies free eligibility when the gate is absent', free: true,
    row: { id: 'welfare-eligible', costTier: 'paid', isWelfare: true } },
  { label: 'false welfare supplies no free eligibility', free: false,
    row: { id: 'welfare-ineligible', isWelfare: false } },
  { label: 'string welfare supplies no free eligibility', free: false,
    row: { id: 'welfare-string', isWelfare: 'true' } },
  { label: 'a paid ID containing free supplies no free eligibility', free: false,
    row: { id: 'chat-free-pro', costTier: 'paid' } },
  { label: 'a paid gate overrides welfare derived from the ID', free: false,
    row: { id: 'chat-welfare', gateCostTier: 'paid', costTier: 'paid' } },
  { label: 'a welfare ID supplies free eligibility when the gate is absent', free: true,
    row: { id: 'subscription-chat-welfare', costTier: 'paid' } },
  { label: 'a subscription welfare display name supplies free eligibility when the gate is absent', free: true,
    row: { id: 'subscription-chat', displayName: 'Gemini 订阅福利', costTier: 'paid' } },
  { label: 'a display name containing free supplies no free eligibility', free: false,
    row: { id: 'named-pro', displayName: 'Free branded paid chat', costTier: 'paid' } },
  { label: 'a missing price supplies no free eligibility or zero price', free: false,
    row: { id: 'unknown-price', displayName: 'Unknown price chat' } },
]) {
  test(`session model free metadata: ${label}`, async t => {
    const f = await catalogRowsFixture(t, [{ chat: true, available: true, ...row }]);
    const models = await f.plugin.provider.models({}, { auth: await f.getAuth() });
    assert.deepEqual(Object.keys(models), [row.id]);
    const model = models[row.id];
    assert.notEqual(model.cost?.input, 0, 'missing input price must remain unknown even for an eligible free model');
    assert.notEqual(model.cost?.output, 0, 'missing output price must remain unknown even for an eligible free model');
    assert.equal(model.free === true, free, 'Magpie recognizes only an explicit true free flag');
  });
}

for (const [label, tier] of [
  ['paid gate', { gateCostTier: 'paid', costTier: 'free', isWelfare: true }],
  ['paid cost tier without a gate', { costTier: 'paid', isWelfare: false }],
]) {
  test(`authoritative ${label} clears a stale provider free flag`, async t => {
    const id = 'previously-eligible';
    const f = await catalogRowsFixture(t, [{ id, chat: true, available: true, ...tier }]);
    const models = await f.plugin.provider.models({ models: { [id]: { free: true } } }, { auth: await f.getAuth() });
    assert.equal(models[id].free, false, 'current paid metadata must replace the saved free state');
  });
}

for (const { label, override, tier, oldFree, free } of [
  { label: 'true opts a paid model in', override: true, tier: 'paid', oldFree: false, free: true },
  { label: 'false opts a free model out', override: false, tier: 'free', oldFree: true, free: false },
  { label: 'a string does not opt a paid model in', override: 'true', tier: 'paid', oldFree: false, free: false },
  { label: 'a number does not opt a free model out', override: 0, tier: 'free', oldFree: true, free: true },
]) {
  test(`modelOverrides.free: ${label} while preserving cost override`, async t => {
    const id = 'override-chat';
    const cost = { input: 3.25, output: 11.75, cache: { read: 0.5, write: 1.25 } };
    const f = await catalogRowsFixture(t, [{ id, chat: true, available: true, gateCostTier: tier }], {
      modelOverrides: { [id]: { free: override, cost } },
    });
    const models = await f.plugin.provider.models({ models: { [id]: { free: oldFree, cost: { input: 99, output: 199 } } } }, {
      auth: await f.getAuth(),
    });
    assert.deepEqual(models[id].cost, cost, 'free resolution must preserve the existing cost override contract');
    assert.equal(models[id].free, free, 'only explicit boolean overrides may supersede current metadata');
  });
}

test('free eligibility still excludes disabled, unavailable and non-chat catalog rows', async t => {
  const rows = [
    { id: 'usable-chat', chat: true, available: true, gateCostTier: 'free' },
    { id: 'disabled-chat', chat: true, available: true, disabled: true, gateCostTier: 'free' },
    { id: 'unavailable-chat', chat: true, available: false, gateCostTier: 'free' },
    { id: 'image-only', chat: false, image: true, available: true, gateCostTier: 'free' },
    { id: 'video-only', chat: false, video: true, available: true, gateCostTier: 'free' },
  ];
  const f = await catalogRowsFixture(t, rows);
  const models = await f.plugin.provider.models({}, { auth: await f.getAuth() });
  assert.deepEqual(Object.keys(models), ['usable-chat']);
  assert.equal(models['usable-chat'].free, true);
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

test('API free metadata uses either free tier but excludes subscription-only welfare and public-only IDs', async t => {
  const ids = ['api-conflicting-tiers', 'api-subscription-welfare', 'api-explicit-free'];
  const rows = [
    { id: ids[0], gateCostTier: 'paid', costTier: 'free' },
    { id: ids[1], displayName: 'API 订阅福利', costTier: 'paid', isWelfare: true },
    { id: ids[2], displayName: 'API eligible chat', gateCostTier: 'free', costTier: 'paid' },
    { id: 'public-only-free', gateCostTier: 'free' },
  ].map(row => ({ chat: true, available: true, ...row }));
  const f = await pluginFixture(t, {
    auth: { type: 'api', key: 'cancri_sk_' + 'b'.repeat(48), metadata: { mode: 'api' } },
    handlers: {
      'GET /api/v1/models': (_req, res) => json(res, 200, { object: 'list', data: ids.map(id => ({ id, object: 'model' })) }),
      'POST /functions/v1/chat-gateway': (_req, res, call) => {
        assert.equal(call.json?.endpoint, 'model_public_catalog');
        return json(res, 200, { models: rows });
      },
    },
  });
  const models = await f.plugin.provider.models({ models: { [ids[1]]: { free: true } } }, { auth: await f.getAuth() });
  assert.deepEqual(Object.keys(models).sort(), [...ids].sort(), 'public metadata must not add IDs absent from API discovery');
  assert.equal(models[ids[0]].free, true, 'the API catalog accepts a free cost tier despite a paid gate');
  assert.equal(models[ids[1]].free, false, 'web subscription welfare must not make an API model free or preserve a stale flag');
  assert.equal(models[ids[2]].free, true, 'an explicitly free API model needs no free name or numeric price');
  for (const model of Object.values(models)) {
    assert.notEqual(model.cost?.input, 0, 'missing API input price must remain unknown');
    assert.notEqual(model.cost?.output, 0, 'missing API output price must remain unknown');
    assert.equal(model.api.url, f.root + '/api/v1');
  }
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
