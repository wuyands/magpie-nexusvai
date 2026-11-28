# magpie-nexusvai

[NexusVAI](https://www.nexusvai.xyz/chat/) 的 [Magpie](https://github.com/yetone/magpie) 供应商插件，支持邮箱验证码登录、Cookie／Session 导入、自动续期、动态模型发现和流式聊天反代。零第三方运行时依赖。

## 安装

需要支持供应商插件的新版 Magpie；Magpie 使用 Bun 加载插件。

```sh
magpie plugin add github:wuyands/magpie-nexusvai
magpie plugin login nexusvai
```

登录后选择 `nexusvai/<模型 ID>` 使用；`magpie quota` 查看钱包与套餐额度。模型列表来自 NexusVAI 的实时目录，实际调用仍受账号套餐、余额、模型权限与站点限流影响。

已安装用户运行 `magpie plugin update` 更新插件；v0.1.2 让瞬时繁忙的 429 不再被 Magpie 误判为账号额度耗尽。

## 邮箱验证码登录

在登录方法中选择 **“邮箱验证码登录”**，输入已有 NexusVAI 账号的邮箱。插件先发送邮件，Magpie 随后显示验证码输入步骤；填入邮件中的完整数字验证码完成登录。

- 遵循当前站点邮箱规则：`qq.com` / `foxmail.com`。
- 使用登录已有账号的流程（`create_user: false`），不会自动注册账号。
- 验证码填错、过期或取消后，重新运行登录命令即可。
- 若站点要求人机验证，先在网站完成登录，再使用下面的 Session 导入方式。

## Cookie／Session 导入

NexusVAI 网页的主要登录态保存在浏览器 **localStorage**，键名为 `cancri_supabase_auth`。推荐导入完整 Session JSON，其中包含 `access_token` 和 `refresh_token`，插件可在到期时自动续期。

已在 Edge 登录时：

1. 打开 [NexusVAI 聊天页](https://www.nexusvai.xyz/chat/)。
2. 按 `F12`，进入 **应用程序（Application）→ 本地存储（Local Storage）→ https://www.nexusvai.xyz**。
3. 找到 `cancri_supabase_auth`，复制其完整值。
4. 在 Magpie 登录时选择 **“Cookie / Session 导入”**，粘贴到掩码输入框。

也支持以下输入形式：

| 输入 | 续期行为 |
| --- | --- |
| 完整 Supabase Session JSON | 带 `refresh_token` 时自动续期 |
| 包含 `cancri_supabase_auth` 的 localStorage 导出 | 从导出中提取会话 |
| JWT 或 `Bearer <JWT>` | 验证当前登录态；缺少刷新令牌时，到期需重新导入 |
| 含 Supabase auth-token 的 Cookie 字符串／浏览器 Cookie JSON | 支持 URL 编码、`base64-` 与分片会话 Cookie |

普通统计 Cookie、`cf_clearance` 等通常没有登录会话；输入中找不到会话时，插件会提示复制 localStorage。**站点当前公开前端使用 localStorage；Cookie 格式兼容仅适用于确实包含 Supabase 会话的导出。**

导入后通过账号资料接口验证有效性，保存邮箱、用户 ID、令牌和过期时间。会话保存在本机 Magpie 账号配置中；请勿将其粘贴到 GitHub Issue、日志或仓库。

## 网页反代与可选 API Key

邮箱和 Session 登录使用网页聊天网关，复用该账号的网页会话与套餐。插件将 Magpie 的 Chat Completions 请求改写成网站实际请求，保留消息、工具、采样参数和流式设置；所有模型统一使用 `@ai-sdk/openai-compatible`。

SSE 内容直接透传，包含文本、推理字段、工具调用和结束标记；保留上游状态、响应头与 `Retry-After`，支持请求取消。模型流式请求使用宿主取消信号，不套用短时的目录／额度超时。令牌过期时合并并发续期请求并完整保存轮转后的会话；续期或目录加载期间发生跨账号切换时，中止原请求。同一账号的令牌轮换可继续。

网页思考模型会按目录补上 `enable_thinking: true`，显式传入 `false` 时保留该选择。API 模式将 `/v1/models` 的实际 ID 与公开模型详情匹配，补齐上下文、输出及多模态能力，并排除标题专用模型。

插件只列出目录中启用的聊天模型，排除独立图像／视频生成条目。2026-11-28 公开目录为 77 条，其中 75 条为启用的聊天模型、9 条带免费标记；这只是当日目录快照，实际列表随上游变化。

免费标记来自站点目录，明确传给 Magpie 的 `free` 字段；不会依赖名称中的 `free` 或将缺失价格当作零。网页会话优先采用 `gateCostTier`；无该字段时采用 `costTier` 和站点的福利标记。官方 API 模式按 API 目录的免费档位判断，不套用网页订阅福利。免费模型仍受上游免费额度、权限与限流约束。

登录方法 **“官方 API Key（可选，独立 API 计费）”** 接受 NexusVAI 控制台已有的 `cancri_sk_…` 密钥，走官方 `/v1/chat/completions`，并通过 `/v1/balance?limit=0` 验证密钥。API Key 与网页登录会话用途不同，API 调用按网站 API 规则计费；插件不会自动创建密钥。

## 忙碌与额度错误的区分

官网前端遇到 429 只重试一次（`cancri_chat.js:13701`），但 Magpie 网关会把错误文案里的“额度／余额／套餐／上限”当成账号额度耗尽，让该 key 休息 15 分钟起、最长 8 天（`internal/gateway/routing.go` 的 `usedUpWords`／`longWords` 分类）。同一个 429 在网页里只是“稍后重试”，在 Magpie 里却会连累后续请求，看起来就是“没有额度”。

插件因此对网页聊天的 429 做分类：

- 瞬时繁忙码（`model_queue_full`、`welfare_concurrent_limit`、`welfare_global_rpm_exceeded`、`model_free_hour_limit`、`rate_limit_exceeded`、`request_timeout`，以及无 code 的 429）先等 900ms 重发一次，与官网一致。
- 重发仍繁忙时改成 `{"error":{"code":"model_busy","message":"NexusVAI 当前模型繁忙或排队已满…"}}`，保留 `Retry-After`；文案不含 Magpie 的额度关键词，避免误触发账号熔断。
- 真正的额度码（`free_pool_exhausted`、`daily_paid_limit_reached`、`model_quota_exceeded`、`monthly_quota_exhausted`、`insufficient_balance`、`plan_required`）原样透传，不重发、不改写，方便直接看到真实原因。
- 聊天请求补上官网会发的 `cancri_ask_user: true`、`client_turn_id`（`turn_<毫秒>_<8位>`）和默认 `temperature: 0.6`。

面板里的“额度”读的是插件 `usage()`：余额、5 小时／周窗口、每月额度、免费共享池剩余与重置时间都来自 `get_quota_status`，插件不会伪造 0；Magpie 自身也不会用这些数字预拦请求。

## 配置

默认配置无需修改。自建中继可通过插件选项指定：

```sh
magpie plugin options magpie-nexusvai '{"gatewayURL":"https://cn.nexusvai.xyz/functions/v1/chat-gateway","authBaseURL":"https://chat.nexusvai.xyz","timeoutMs":20000}'
```

| 选项 | 默认值／用途 |
| --- | --- |
| `authBaseURL` | `https://chat.nexusvai.xyz`；登录、账号验证和续期的根地址 |
| `gatewayURL` | `https://cn.nexusvai.xyz/functions/v1/chat-gateway`；完整网页网关 URL |
| `baseURL` | `https://cn.nexusvai.xyz/v1`；网页会话模式提供给 SDK 的虚拟兼容入口，由插件拦截并改写 |
| `apiBaseURL` | `https://cn.nexusvai.xyz/v1`；官方 API Key 模式的真实 `/v1` 入口 |
| `timeoutMs` | 默认 `20000`，范围 `1000`–`120000` 毫秒；控制面请求超时 |
| `modelOverrides` | 按目录原始 ID 覆盖显示名、上下文／输出限制、能力、价格和 `free` 布尔标记 |

Auth 与网页中继是不同入口；默认登录始终请求 `chat.nexusvai.xyz`。HTTP/SOCKS 出站代理由 Magpie 的供应商／账号代理设置负责。

```json
{
  "modelOverrides": {
    "YOUR_MODEL_ID": {
      "name": "自定义名称",
      "limit": { "context": 128000, "output": 8192 },
      "capabilities": {
        "toolcall": true,
        "input": { "text": true, "image": true }
      }
    }
  }
}
```

目录没有明确工具支持字段时，默认不宣称工具能力；确认模型支持后可用 `modelOverrides` 开启。多模态与思考能力取自目录。`modelOverrides.<模型 ID>.free` 仅接受 `true`／`false` 作为免费标记覆盖，优先于目录；它只控制客户端标记，上游仍按实际规则处理。目录缺失的限制依次沿用宿主已知值，最后采用 `context: 32768`、`output: 4096` 的客户端默认值，以上游实际限制为准。

钱包余额以 CNY 显示；月额度、免费池、每日额度和 Token 时间窗口分别展示，不将积分当作货币余额。站点要求验证码、额度耗尽或排队时，会保留其错误状态供客户端处理。

## 开发与验证

需要 Node.js 22+。测试只访问临时本机 HTTP fixture，不使用真实邮箱、账号或计费推理。

```sh
npm test
npm run check
npm pack --dry-run
```

测试覆盖验证码时序／取消、JSON／JWT／Cookie 导入、会话校验、并发续期与账号切换、动态模型映射、钱包和套餐额度、SSE 增量字节保留、工具消息、原生 Request、路径校验、403／429 与流式取消。

可选未修改官方宿主的离线集成验证，需要 Bun 与 Magpie 的 `internal/plugin/host.js`。Windows 下请将本次进程的 `TEMP`／`TMP` 指向可写目录（例如仓库内 `.host-smoke/`）；脚本会在其中创建并清理临时数据：

```powershell
$env:MAGPIE_HOST_JS='D:\path\to\magpie\internal\plugin\host.js'
$env:BUN_BIN='D:\path\to\bun.exe'
$env:TEMP=(Join-Path $PWD '.host-smoke')
$env:TMP=$env:TEMP
New-Item -ItemType Directory -Force -Path $env:TEMP | Out-Null
node scripts/host-smoke.mjs
```

验证覆盖验证码回调与持久化、Session 导入、模型、额度及 SSE。已在固定 Magpie 宿主提交 `36c4ee039984dd7fc8955315d76881b042d75dbc`、Bun 1.4.5 上通过 7 项检查；仅请求本机 fixture，不发送真实验证码或推理请求。

当前实现依据公开前端协议和本地 fixture 验证。真实账号的邮件发送、验证码挑战及一次聊天推理仍应在本人账号上完成端到端验证；离线测试通过不代表已经验证真实账号的计费／配额行为。

## 协议依据

2026-11-28 核对以下公开资源：

- [网页运行时配置](https://www.nexusvai.xyz/chat/cancri_config.js?v=20260829-relay-failover)：Auth 与中继地址。
- [网页聊天代码](https://www.nexusvai.xyz/chat/cancri_chat.js?v=20261127-public1)：Session、本地存储、模型目录、聊天与额度协议。
- [邮箱登录代码](https://www.nexusvai.xyz/chat/js/auth-login-chrome.js?v=20261030-login)：邮件 OTP 流程。
- [官方 API 文档](https://www.nexusvai.xyz/api/docs/)：独立 API Key 模式。
- [Magpie 插件文档](https://github.com/yetone/magpie/blob/main/site/public/docs/zh/plugins.html)：供应商、认证与 usage 契约；宿主核对固定提交 `36c4ee039984dd7fc8955315d76881b042d75dbc`。

独立社区插件，与 NexusVAI、Magpie 官方无隶属关系。MIT License。
