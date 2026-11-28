function positiveInteger(value) { return Number.isInteger(value) && value > 0; }
function own(value, key) { return value && Object.hasOwn(value, key) ? value[key] : undefined; }

function isFreeModel(row, apiMode) {
  // The API catalog describes per-call billing; web subscription benefits do not apply there.
  if (apiMode) return row?.gateCostTier === 'free' || row?.costTier === 'free';
  if (row?.gateCostTier) return row.gateCostTier === 'free';
  const welfare = row?.isWelfare === true || /-welfare/i.test(row?.id ?? '')
    || /订阅福利/.test(row?.displayName ?? row?.display_name ?? row?.name ?? '');
  return row?.costTier === 'free' || welfare;
}

export function modelCatalog(rows, provider = {}, options = {}) {
  if (!Array.isArray(rows)) throw new Error('NexusVAI 模型目录须为数组');
  const models = {};
  for (const row of rows) {
    const id = typeof row === 'string' ? row : row?.id;
    if (typeof id !== 'string' || !id.trim() || ['__proto__', 'constructor', 'prototype'].includes(id)) continue;
    // Web catalog also includes image/video generation entries that are not chat endpoints.
    if (typeof row === 'object' && (row.chat === false || row.available === false || row.disabled === true)) continue;
    const old = own(provider.models, id) ?? {};
    const override = own(options.modelOverrides, id) ?? {};
    const input = row?.maxInputTokens ?? row?.max_input_tokens ?? row?.context_length;
    const output = row?.maxOutputTokens ?? row?.max_output_tokens;
    const limit = {
      context: positiveInteger(input) ? input : positiveInteger(old.limit?.context) ? old.limit.context : 32768,
      output: positiveInteger(output) ? output : positiveInteger(old.limit?.output) ? old.limit.output : 4096,
      ...override.limit,
    };
    if (![limit.context, limit.output].every(positiveInteger)) throw new Error(`模型 ${id} 的 limit 须为正整数`);
    const inputCapabilities = { text: true, image: row?.multimodal === true, audio: false, video: false, pdf: false };
    const outputCapabilities = { text: true, image: false, audio: false, video: false, pdf: false };
    const capabilities = {
      temperature: true, toolcall: false, reasoning: row?.enableThinking === true, attachment: row?.multimodal === true,
      ...old.capabilities, ...override.capabilities,
      input: { ...inputCapabilities, ...old.capabilities?.input, ...override.capabilities?.input },
      output: { ...outputCapabilities, ...old.capabilities?.output, ...override.capabilities?.output },
    };
    models[id] = {
      ...old, id, name: override.name ?? row?.displayName ?? row?.display_name ?? old.name ?? id,
      api: { id, url: options.baseURL, npm: '@ai-sdk/openai-compatible' }, limit, capabilities,
      free: typeof override.free === 'boolean' ? override.free : isFreeModel(row, options.apiMode),
      ...(override.cost ? { cost: override.cost } : {}),
    };
  }
  return models;
}

function numeric(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}
function money(value) { return '¥' + value.toFixed(4); }
function quotaWindow(name, usedValue, limitValue, unit = 'tokens') {
  const amount = numeric(usedValue);
  const limit = numeric(limitValue);
  if (amount === null && limit === null) return null;
  return {
    name, display: `${amount === null ? '未知' : amount.toLocaleString('en-US')} / ${limit === null ? '未知' : limit.toLocaleString('en-US')} ${unit}`,
    ...(amount === null ? {} : { amount }), ...(limit === null ? {} : { limit }), unit,
    ...(amount !== null && limit !== null && limit > 0 ? { used: Math.max(0, Math.min(100, amount / limit * 100)) } : {}),
  };
}

export function quotaUsage(value, auth) {
  const data = value?.data ?? value;
  if (!data || typeof data !== 'object') throw new Error('NexusVAI 额度响应格式无效');
  const windows = [];
  const output = { ...(auth?.metadata?.email ? { user: auth.metadata.email } : {}), windows };
  const plan = data.plan_v4?.plan_code ?? data.plan_code ?? data.tier;
  if (typeof plan === 'string' && plan) output.plan = plan;
  if (typeof data.expires_at === 'string') output.until = data.expires_at;
  const balance = numeric(data.wallet?.balance_cny ?? (data.currency === 'CNY' ? data.balance : undefined));
  if (balance !== null) {
    output.balance = money(balance);
    windows.push({ name: '账户余额', display: money(balance), balance, unit: 'CNY' });
  }
  const debt = numeric(data.wallet?.debt_cny ?? (data.currency === 'CNY' ? data.debt : undefined));
  if (debt !== null && debt !== 0) windows.push({ name: '账户欠费', display: money(debt), balance: -debt, unit: 'CNY' });
  const tw = data.token_window;
  if (tw) {
    for (const window of [quotaWindow('5 小时 Token 窗口', tw.used_5h, tw.limit_5h), quotaWindow('每周 Token 窗口', tw.used_week, tw.limit_week)])
      if (window) windows.push(window);
  }
  const monthlyLimit = numeric(data.monthly_quota);
  const monthlyRemaining = numeric(data.monthly_remaining);
  if (monthlyLimit !== null && monthlyRemaining !== null) {
    const window = quotaWindow('每月额度', Math.max(0, monthlyLimit - monthlyRemaining), monthlyLimit, 'credits');
    window.display = `剩余 ${monthlyRemaining.toLocaleString('en-US')} / ${monthlyLimit.toLocaleString('en-US')} credits`;
    windows.push(window);
  } else if (monthlyRemaining !== null) {
    windows.push({ name: '每月剩余额度', display: `${monthlyRemaining.toLocaleString('en-US')} credits` });
  }
  for (const [name, remaining] of [['免费共享池剩余', data.free_pool?.remaining], ['每日剩余额度', data.daily_paid?.remaining], ['加油包余额', data.topup_balance]]) {
    const number = numeric(remaining);
    if (number !== null) windows.push({ name, display: `${number.toLocaleString('en-US')} credits` });
  }
  if (data.free_pool?.period_end) {
    const window = windows.find(item => item.name === '免费共享池剩余');
    if (window) window.display += `（${data.free_pool.period_end} 重置）`;
  }
  if (data.billing_mode === 'plan_v4' && data.plan_v4?.active === false)
    windows.push({ name: '套餐状态', display: '当前没有生效的订阅套餐' });
  return output;
}
