import { PROVIDER, settings } from './src/config.mjs';
import { nexusClient } from './src/client.mjs';
import { modelCatalog, quotaUsage } from './src/models.mjs';
import { apiFetch, sessionFetch } from './src/proxy.mjs';
import { token } from './src/session.mjs';

export default async function NexusVAI(input = {}, options = {}) {
  const opts = settings(options);
  const client = nexusClient(input, opts);
  return {
    async config(config) {
      config.provider ??= {};
      config.provider[PROVIDER] ??= { name: 'NexusVAI', npm: '@ai-sdk/openai-compatible', api: opts.baseURL, models: {} };
    },
    provider: {
      id: PROVIDER,
      async models(provider, { auth, signal } = {}) {
        const rows = await client.catalog(auth, { signal });
        const apiMode = Boolean(auth && auth.metadata?.mode !== 'session');
        return modelCatalog(rows, provider, { ...opts, apiMode,
          baseURL: apiMode ? opts.apiBaseURL : opts.baseURL });
      },
    },
    auth: {
      provider: PROVIDER,
      methods: [
        {
          type: 'oauth', label: '邮箱验证码登录',
          prompts: [{ type: 'text', key: 'email', message: '已有 NexusVAI 账号邮箱（qq.com / foxmail.com）' }],
          async authorize(inputs, { signal } = {}) {
            const email = await client.sendOtp(inputs?.email, { signal });
            return {
              url: '', method: 'code', instructions: '验证码已发送，请输入邮件中的完整验证码。若验证码错误，请重新发起登录。',
              callback: (code, context = {}) => client.verifyOtp(email, code, { signal: context.signal ?? signal }),
            };
          },
        },
        {
          type: 'api', keyless: true, label: 'Cookie / Session 导入',
          prompts: [{ type: 'password', key: 'session', message: 'cancri_supabase_auth 完整 JSON、JWT 或含 Supabase 会话的 Cookie' }],
          authorize: (inputs, context = {}) => client.importSession(inputs?.session ?? inputs?.cookie, context),
        },
        {
          type: 'api', keyless: true, label: '官方 API Key（可选，独立 API 计费）',
          prompts: [{ type: 'password', key: 'apiKey', message: 'NexusVAI 控制台 cancri_sk_… API Key' }],
          async authorize(inputs, { signal } = {}) {
            const key = token(inputs?.apiKey);
            if (!key || /\s/.test(key)) return { type: 'failed', error: '请填写有效的 NexusVAI API Key' };
            const auth = { type: 'api', key, metadata: { mode: 'api' } };
            await client.catalog(auth, { signal });
            // The models endpoint is public. Balance validates that the supplied key is accepted.
            await client.quota(async () => auth, { signal });
            return { type: 'success', key, metadata: { mode: 'api' } };
          },
        },
      ],
      async loader(getAuth) {
        const auth = await getAuth();
        if (!token(auth?.key)) throw new Error('请先登录 NexusVAI 或导入 Cookie / Session');
        const session = auth.metadata?.mode === 'session';
        return {
          baseURL: session ? opts.baseURL : opts.apiBaseURL,
          apiKey: token(auth.key), headers: {},
          fetch: session ? sessionFetch(getAuth, client, opts) : apiFetch(getAuth, opts),
        };
      },
      async usage(getAuth, _provider, { signal } = {}) {
        const quota = await client.quota(getAuth, { signal });
        return quotaUsage(quota, await getAuth());
      },
    },
  };
}
