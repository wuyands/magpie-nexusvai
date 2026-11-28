export const PROVIDER = 'nexusvai';
export const PUBLIC_ANON_KEY = 'neon-auth-via-cf-shim';
export const DEFAULT_AUTH = 'https://chat.nexusvai.xyz';
export const DEFAULT_GATEWAY = 'https://cn.nexusvai.xyz/functions/v1/chat-gateway';
export const DEFAULT_API = 'https://cn.nexusvai.xyz/v1';

function urlSetting(value, fallback, name) {
  let url;
  try { url = new URL(value ?? fallback); } catch { throw new Error(`${name} 须为有效的 HTTP(S) 地址`); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new Error(`${name} 须为 HTTP(S) 地址，且不含用户信息、查询参数或片段`);
  return url.href.replace(/\/+$/, '');
}

export function settings(options = {}) {
  const timeoutMs = options.timeoutMs ?? 20000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120000)
    throw new Error('timeoutMs 须为 1000–120000 的整数');
  const modelOverrides = options.modelOverrides ?? {};
  if (!modelOverrides || typeof modelOverrides !== 'object' || Array.isArray(modelOverrides))
    throw new Error('modelOverrides 须为按模型 ID 索引的对象');
  const anonKey = options.anonKey ?? PUBLIC_ANON_KEY;
  if (typeof anonKey !== 'string' || !anonKey.trim() || /[\r\n]/.test(anonKey))
    throw new Error('anonKey 须为非空字符串');
  return {
    ...options, timeoutMs, modelOverrides, anonKey: anonKey.trim(),
    authBaseURL: urlSetting(options.authBaseURL, DEFAULT_AUTH, 'authBaseURL'),
    gatewayURL: urlSetting(options.gatewayURL, DEFAULT_GATEWAY, 'gatewayURL'),
    baseURL: urlSetting(options.baseURL, DEFAULT_API, 'baseURL'),
    apiBaseURL: urlSetting(options.apiBaseURL, DEFAULT_API, 'apiBaseURL'),
  };
}
