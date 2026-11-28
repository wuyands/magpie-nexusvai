// Optional integration against the pinned, unmodified official Magpie Bun host.
// All vendor URLs and credentials are localhost fixtures; no real OTP or inference.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  ACCESS, CATALOG, EMAIL, FUTURE_SECONDS, QUOTA, REFRESH, SSE, USER_ID,
  json, serverFixture, session,
} from '../test/helpers/fixture.mjs';

const HOST_SHA256 = '223444becd7e9ceb44e8dd617aed9d7bbd0f56e6fda5a2fa89e5978e97955a29';
const HOST_BLOB = 'bbb3763a0ad6a53cf350acf0b6b54f8d8ec382d1';
const HOST_COMMIT = '36c4ee039984dd7fc8955315d76881b042d75dbc';
const LIMIT_MS = 20_000;
const trace = process.env.MAGPIE_HOST_SMOKE_TRACE === '1' ? value => console.error(JSON.stringify(value)) : () => {};
const provider = 'nexusvai';
const directory = fileURLToPath(new URL('../', import.meta.url));
const checks = [];
const cleanups = [];
const waiting = new Map();
let child;
let closed;
let lines;
let temporary;
let timer;
let serial = 0;
let lastRpc = '';
let stopping = false;
let hostFailure;
let blockedRequests = 0;

function rejectWaiting(error) {
  for (const call of waiting.values()) call.reject(error);
  waiting.clear();
}

function send(message) {
  if (hostFailure) throw hostFailure;
  if (!child?.stdin.writable) throw new Error('Official host stdin is closed');
  trace({ direction: 'out', id: message.id, method: message.method });
  child.stdin.write(JSON.stringify(message) + '\n');
}

function rpc(method, params = {}) {
  lastRpc = method;
  const id = ++serial;
  return new Promise((resolveCall, reject) => {
    const call = { method, resolve: resolveCall, reject, chunks: [], head: undefined };
    waiting.set(id, call);
    try { send({ id, method, params }); }
    catch (error) { waiting.delete(id); reject(error); }
  });
}

function receive(line) {
  let message;
  try { message = JSON.parse(line); } catch { trace({ direction: 'in', unparsedBytes: Buffer.byteLength(line) }); return; }
  trace({ direction: 'in', id: message.id, event: message.event, resultType: typeof message.result,
    resultKeys: message.result && typeof message.result === 'object' ? Object.keys(message.result) : undefined,
    error: Boolean(message.error) });
  if (message.event === 'log' && /smoke blocked non-fixture fetch/.test(message.message ?? '')) blockedRequests++;
  const call = waiting.get(message.id);
  if (!call) return;
  if (message.event === 'head') {
    call.head = message;
    return;
  }
  if (message.event === 'chunk') {
    const bytes = Buffer.from(message.data, 'base64');
    call.chunks.push(bytes);
    // The official wire charges decoded bytes plus 2048 bytes per frame.
    // Return credit while reading, so a response larger than the window completes.
    send({ method: 'credit', params: { id: message.id, n: bytes.length + 2048 } });
    return;
  }
  if (!Object.hasOwn(message, 'result') && !message.error) return;
  waiting.delete(message.id);
  if (message.error) {
    call.reject(new Error(`${call.method} RPC failed: ${message.error.message}`));
    return;
  }
  call.resolve(call.method === 'fetch'
    ? { head: call.head, bytes: Buffer.concat(call.chunks), frames: call.chunks.length }
    : message.result);
}

function checkAuth(auth) {
  assert.equal(auth?.type, 'api');
  assert.ok(auth.key === ACCESS, 'host must persist the validated fixture access token');
  assert.equal(auth.metadata.mode, 'session');
  assert.ok(auth.metadata.refreshToken === REFRESH, 'host must retain the explicitly returned refresh token');
  assert.equal(auth.metadata.expiresAt, FUTURE_SECONDS * 1000);
  assert.equal(auth.metadata.email, EMAIL);
  assert.equal(auth.metadata.userId, USER_ID);
  assert.equal(auth.metadata.session, undefined, 'raw password-prompt answer must not be duplicated into metadata');
}

async function run() {
  if (!process.env.MAGPIE_HOST_JS || !process.env.BUN_BIN)
    throw new Error('Set MAGPIE_HOST_JS to official internal/plugin/host.js and BUN_BIN to bun.exe');
  const hostPath = resolve(process.env.MAGPIE_HOST_JS);
  const bunPath = resolve(process.env.BUN_BIN);
  const source = await readFile(hostPath);
  assert.equal(createHash('sha256').update(source).digest('hex'), HOST_SHA256, 'use the pinned unmodified official host');
  assert.equal(createHash('sha1').update(`blob ${source.length}\0`).update(source).digest('hex'), HOST_BLOB);
  const version = spawnSync(bunPath, ['--version'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
  assert.ifError(version.error);
  assert.equal(version.status, 0, 'Bun must run before starting the official host');
  const bunVersion = version.stdout.trim();
  checks.push('official host bytes and runnable Bun');

  const freeModel = {
    id: 'gemini-2.5-flash-lite', displayName: 'Gemini 2.5 Flash Lite',
    chat: true, available: true, gateCostTier: 'free', costTier: 'free',
  };
  const fixture = await serverFixture({ after: cleanup => cleanups.push(cleanup) }, {
    handlers: {
      'POST /functions/v1/chat-gateway': (_req, res, call) => {
        if (call.json?.endpoint === 'model_ui_catalog') return json(res, 200, { models: [...CATALOG, freeModel] });
        if (call.json?.endpoint === 'get_quota_status') return json(res, 200, QUOTA);
        if (call.json?.endpoint === 'chat') {
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'x-fixture-upstream': 'preserved' });
          return res.end(SSE);
        }
        return json(res, 404, { error: 'Unexpected fixture endpoint' });
      },
    },
    onCall: call => trace({ direction: 'fixture', method: call.method, path: call.url }),
  });
  for (const name of ['authBaseURL', 'gatewayURL', 'baseURL', 'apiBaseURL'])
    assert.equal(new URL(fixture.options[name]).origin, fixture.root, `${name} must use the fixture origin`);
  assert.ok(EMAIL.endsWith('@qq.com'));
  temporary = await mkdtemp(join(tmpdir(), 'magpie-nexusvai-host-'));
  const authPath = join(temporary, 'plugin-auth.json');
  const homePath = join(temporary, 'home');
  await mkdir(homePath);
  const guardPath = join(temporary, 'fixture-only-fetch.mjs');
  // A preload guards the child process as well as Node's fixture helper. It does
  // not patch host.js: the host wraps this fetch normally and still owns RPC.
  await writeFile(guardPath, `const original = globalThis.fetch;\nconst allowed = ${JSON.stringify(fixture.root)};\nglobalThis.fetch = function(input, init) {\n  const url = new URL(input instanceof Request ? input.url : input);\n  if (url.origin !== allowed) throw new Error('smoke blocked non-fixture fetch');\n  return original(input, init);\n};\n`);
  child = spawn(bunPath, ['--no-install', '--preload', guardPath, hostPath], {
    cwd: temporary,
    windowsHide: true,
    env: { ...process.env, HOME: homePath, USERPROFILE: homePath,
      XDG_CONFIG_HOME: join(temporary, 'config'), XDG_CACHE_HOME: join(temporary, 'cache') },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  closed = new Promise(resolveClose => child.once('close', (code, signal) => {
    if (!stopping) {
      hostFailure = new Error(`Official host exited early (code=${code}, signal=${signal})`);
      rejectWaiting(hostFailure);
    }
    resolveClose();
  }));
  child.once('error', error => { hostFailure = error; rejectWaiting(error); });
  child.stdin.on('error', error => { if (!stopping) { hostFailure = error; rejectWaiting(error); } });
  // Drain stderr without exposing authentication or request payloads in output.
  child.stderr.on('data', () => {});
  lines = createInterface({ input: child.stdout });
  lines.on('line', receive);

  const initial = await rpc('init', { authPath, directory: temporary, loadMillis: 3000, listMillis: 3000,
    plugins: [{ spec: 'magpie-nexusvai', target: directory, options: fixture.options }] });
  assert.equal(initial.plugins.length, 1);
  assert.equal(initial.plugins[0].spec, 'magpie-nexusvai');
  assert.equal(initial.plugins[0].error, undefined, 'official host must import the real plugin entry');
  checks.push('init loads actual plugin');

  const emailPrompt = await rpc('prompt', { provider, method: 0 });
  assert.equal(emailPrompt.prompt.key, 'email');
  assert.equal(emailPrompt.prompt.type, 'text');
  const noMorePrompts = await rpc('prompt', { provider, method: 0, inputs: { email: EMAIL } });
  assert.equal(noMorePrompts.prompt, null);
  assert.equal(fixture.requests('POST', '/auth/v1/otp').length, 0, 'prompt must not send OTP');
  const login = await rpc('authorize', { provider, method: 0, inputs: { email: EMAIL } });
  assert.equal(login.ok, true);
  assert.equal(login.url, '');
  assert.equal(login.method, 'code');
  assert.ok(login.instructions.length > 0);
  assert.equal(fixture.requests('POST', '/auth/v1/otp').length, 1);
  assert.equal(fixture.requests('POST', '/auth/v1/otp')[0].json.create_user, false);
  assert.equal(fixture.requests('POST', '/auth/v1/verify').length, 0);
  const signedIn = await rpc('callback', { session: login.session, code: '654321' });
  assert.equal(signedIn.ok, true);
  assert.equal(signedIn.provider, provider);
  assert.equal(signedIn.account, provider);
  const emailAuth = JSON.parse(await readFile(authPath, 'utf8'));
  checkAuth(emailAuth[signedIn.account]);
  assert.equal(fixture.requests('POST', '/auth/v1/otp').length, 1);
  assert.equal(fixture.requests('POST', '/auth/v1/verify').length, 1);
  assert.equal(fixture.requests('POST', '/auth/v1/verify')[0].json.token, '654321');
  checks.push('email prompt -> one OTP -> code callback -> persisted session metadata');

  const sessionPrompt = await rpc('prompt', { provider, method: 1 });
  assert.equal(sessionPrompt.prompt.key, 'session');
  assert.equal(sessionPrompt.prompt.type, 'password');
  const imported = await rpc('apiKey', { provider, method: 1, inputs: { session: JSON.stringify(session()) } });
  assert.equal(imported.ok, true);
  assert.equal(imported.provider, provider);
  assert.equal(imported.account, signedIn.account, 'same fixture user must settle to the existing account');
  const importedAuth = JSON.parse(await readFile(authPath, 'utf8'));
  assert.deepEqual(Object.keys(importedAuth), [provider]);
  checkAuth(importedAuth[provider]);
  assert.equal(fixture.requests('POST', '/auth/v1/otp').length, 1, 'session import must not send OTP');
  checks.push('password session import -> API save -> same-user account settlement');

  const providers = await rpc('providers');
  const row = providers.find(value => value.id === provider);
  assert.ok(row?.signedIn);
  assert.equal(row.authType, 'api');
  assert.equal(row.accountId, EMAIL);
  assert.deepEqual(row.methods.map(value => value.type), ['oauth', 'api', 'api']);
  assert.equal(row.methods[1].keyless, true);
  assert.equal(row.methods[2].keyless, true);
  assert.deepEqual(row.models.map(value => value.id).sort(), ['claude-fixture', freeModel.id, 'gpt-fixture']);
  assert.ok(row.models.every(value => value.npm === '@ai-sdk/openai-compatible' && value.url === fixture.options.baseURL));
  assert.equal(row.models.find(value => value.id === freeModel.id).free, true, 'official host must expose a plan-free model without free naming or zero prices');
  const claude = row.models.find(value => value.id === 'claude-fixture');
  assert.equal(claude.free, false, 'official host must not mark ordinary paid or unknown-price models free');
  assert.equal(claude.context, 123456);
  assert.equal(claude.output, 7891);
  assert.equal(claude.reasoning, true);
  checks.push('provider models and authentication methods through official host');

  const loaded = await rpc('load', { provider, account: imported.account });
  assert.equal(loaded.baseURL, fixture.options.baseURL);
  assert.equal(loaded.fetch, true);
  assert.ok(loaded.apiKey === ACCESS, 'loader must read the saved fixture account');
  const usage = await rpc('usage', { provider, account: imported.account });
  assert.equal(usage.user, EMAIL);
  assert.equal(usage.balance, '¥12.3456');
  const wallet = usage.windows.find(value => value.name === '账户余额');
  assert.equal(wallet.balance, 12.3456);
  assert.equal(wallet.used, null, 'host must retain an unknown wallet percentage');
  assert.equal(wallet.unit, 'CNY');
  checks.push('loader transport and usage wallet normalization');

  const requestBody = {
    model: 'claude-fixture', messages: [{ role: 'user', content: 'localhost fixture only' }], stream: true,
    tools: [{ type: 'function', function: { name: 'weather', parameters: { type: 'object' } } }],
  };
  const streamed = await rpc('fetch', { provider, account: imported.account, model: requestBody.model,
    npm: '@ai-sdk/openai-compatible', url: loaded.baseURL + '/chat/completions', method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer sdk-fixture-only', cookie: 'unused=fixture' },
    body: Buffer.from(JSON.stringify(requestBody)).toString('base64'), window: 4096 });
  assert.equal(streamed.head?.status, 200);
  assert.match(streamed.head.headers['content-type'], /^text\/event-stream/);
  assert.equal(streamed.head.headers['x-fixture-upstream'], 'preserved');
  assert.ok(streamed.frames > 0);
  assert.ok(streamed.bytes.equals(Buffer.from(SSE)), 'SSE reasoning, tool deltas, usage and DONE bytes must be unchanged');
  const chats = fixture.requests('POST', '/functions/v1/chat-gateway').filter(call => call.json?.endpoint === 'chat');
  assert.equal(chats.length, 1);
  const chat = chats[0];
  assert.equal(chat.headers.cookie, undefined);
  assert.equal(chat.headers.authorization, undefined);
  assert.ok(chat.json.__auth_token === ACCESS, 'session token belongs in the gateway JSON body');
  assert.equal(chat.json.model, requestBody.model);
  assert.deepEqual(chat.json.messages, requestBody.messages);
  assert.deepEqual(chat.json.tools, requestBody.tools);
  assert.equal(chat.json.stream, true);
  assert.equal(chat.json.request_kind, 'direct_chat');
  assert.ok(chat.json.client_turn_id && chat.json.queue_session_id);
  assert.equal(blockedRequests, 0);
  checks.push('fetch RPC head/chunk/credit -> exact SSE + gateway credential isolation');

  return { status: 'PASS', checks, bunVersion, hostCommit: HOST_COMMIT, hostSHA256: HOST_SHA256,
    fixtureRequests: fixture.calls.length, streamFrames: streamed.frames, streamBytes: streamed.bytes.length };
}

const started = Date.now();
try {
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error('Official Magpie host smoke exceeded its 20-second deadline');
      hostFailure = error;
      rejectWaiting(error);
      child?.kill();
      reject(error);
    }, LIMIT_MS);
  });
  const result = await Promise.race([run(), timeout]);
  console.log(JSON.stringify({ ...result, elapsedMs: Date.now() - started }, null, 2));
} catch (error) {
  // Keep only the failure reason; assertion dumps and saved auth contain fixtures
  // but are deliberately excluded from the public smoke output.
  const stage = [...waiting.values()].map(call => call.method).join(', ') || lastRpc || checks.at(-1) || 'runtime setup';
  console.error(`FAIL at ${stage} after ${checks.length} checks: ${String(error?.message ?? error).replaceAll(ACCESS, '[fixture-access]').replaceAll(REFRESH, '[fixture-refresh]')}`);
  if (temporary && process.env.MAGPIE_HOST_SMOKE_TRACE === '1') {
    const files = await Promise.all((await readdir(temporary)).map(async name => ({ name, bytes: (await stat(join(temporary, name))).size })));
    trace({ direction: 'temporary-files', files });
  }
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  stopping = true;
  rejectWaiting(new Error('Official host smoke cleanup'));
  if (child) {
    child.stdin.end();
    child.kill();
    await closed;
    lines?.close();
  }
  for (const cleanup of cleanups.reverse()) await cleanup();
  if (temporary) await rm(temporary, { recursive: true, force: true });
}
