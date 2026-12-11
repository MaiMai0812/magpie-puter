# magpie-puter

把 [Puter](https://puter.com) 接入 Magpie 的 provider 插件。用 Puter 账号自己的 **auth token** 调 `api.puter.com` 的 `ai-chat` 驱动，模型目录取 Puter 公开目录，账户卡取 `/metering/usage` 的 credits。

## 为什么不用 OpenAI 兼容端点

Puter 有一个 `https://api.puter.com/puterai/openai/v1/chat/completions`，但它只认浏览器 user session，拿账号 token 打会回：

```json
{"error":{"message":"This endpoint is only available to user sessions","type":"permission_error"}}
```

所以这个插件走 Puter 自己的驱动协议：

```
POST https://api.puter.com/drivers/call
Content-Type: text/plain;actually=json
Accept: application/x-ndjson

{"auth_token":"<token>","interface":"puter-chat-completion","driver":"ai-chat",
 "method":"complete","args":{"model":"...","messages":[...],"stream":true,...}}
```

上游回 NDJSON（`text` / `reasoning` / `tool_use_start` / `tool_input_delta` / `tool_use` / `usage`），插件把它翻译成 OpenAI 的 `chat.completion.chunk` SSE，Magpie 的 AI SDK 直接消费。

## 安装

**不要**用 `magpie plugin add "D:\...\magpie-puter"`：它会把中文路径按 GBK 解码，写出非法 JSON。更关键的是，`plugins.json` 里的裸包名 `magpie-puter` 会被 Magpie 当成 npm 包去 `bun add`，而 npm/npmmirror 上没有这个包，于是：

```
bun add magpie-puter: exit status 1: GET https://registry.npmmirror.com/magpie-puter - 404
```

本地插件必须按「本地 tarball + 包名 spec + 关自动更新」安装：

```powershell
# 1. 在插件目录打 tarball（已打过就跳过）
cd "D:\IT\DSH工作区\反代\Fix\magpie-puter"
npm pack

# 2. 复制 tarball 到 Magpie 的 plugins/dist，并跑注册脚本
#    脚本会写 node_modules、plugins.json、plugins/package.json、auth、logins
node "D:\IT\DSH工作区\反代\Fix\magpie-puter\install-puter.mjs"

# 3. 重启 Magpie
```

`install-puter.mjs` 做五件事：

1. 把 `magpie-puter-0.1.0.tgz` 复制到 `plugins\dist\`；
2. 把插件本体放进 `plugins\node_modules\magpie-puter`；
3. `plugins.json` 写 `{"spec":"magpie-puter","autoUpdate":"off"}`——spec 是包名（宿主靠它找入口），`autoUpdate:off` 让它不再去 registry 查更新；
4. `plugins/package.json` 写依赖 `"magpie-puter": "file:./dist/magpie-puter-0.1.0.tgz"`——bun 只从本地 tarball 装；
5. 写 `plugin-auth.json` 的 `puter` 条目与 `logins.json` 的 `plugin:puter`。

它不会覆盖已有账号；重复运行是幂等的。

装完在 Magpie 的 Providers 里会出现 **Puter**。插件装进：

```
C:\Users\superv\.config\magpie\plugins\node_modules\magpie-puter
```

## 登录

只有一种方式：粘贴 Puter 的 auth token。

1. 打开 <https://puter.com> 并登录。
2. DevTools → Console：

   ```js
   localStorage.getItem("puter.auth.token.v2")
   ```

   返回的是 JSON 字符串，形如 `{"token":"eyJ..."}`；把里面的 `token` 值（或整串 JSON，插件会自己取）粘进 Magpie。
3. 也可以直接用 DSH 导出的 `puter.json` 里 `accounts[0].credential.access`。

插件会用 `GET https://api.puter.com/whoami` 验活，失败不会保存。

> Puter 的 auth token 没有 refresh token，也不会过期（JWT 里没有 `exp`）。换账号就重新粘一个。

## 模型

- 插件启动时先拉一次 `GET /puterai/chat/models/details`（949 条原始目录，过滤后约 179 条文本模型）写进 provider 配置；拉不到就退回内置的 24 个常用模型。
- Magpie 网关的 `puter/*` 列表来自 `providers.json` 里该 provider 的 `models` 选择；全新安装默认选 3 个（`deepseek-v4-1-flash-1017`、`gpt-6.2-astra`、`kimi-k3.1-pro`），其余在 Providers → Puter → 模型里勾选。`plugin-providers.json` 同时保留 179 条完整目录。
- 默认只保留 Puter 自己直连的上游：`alibaba`、`byteplus`、`claude`、`deepseek`、`gemini`、`minimax`、`mistral`、`moonshotai`、`openai-completion`、`together-ai`、`xai`、`zai`。
- 不含 `openrouter:` / `infron` 聚合条目，也不含 `openai-responses`（不是 chat-completion 模型）。要聚合条目可给插件选项：

  ```json
  {"includeAggregators": true}
  ```

- 上下文窗口取目录的 `context`；`max_tokens` 会按目录的 `max_tokens` 截断。
- 目录拉取失败时保留 Magpie 已有的列表，不会用空结果覆盖。

## 工具调用

OpenAI 形状的 `tools` 会转成 Puter 的 `{type:"function",function:{name,description,parameters}}`；历史里的 `tool_calls` 转成 `tool_use` 块，`role:"tool"` 转成独占一条 user 消息的 `tool_result` 块。没有配对的 `tool_use` / `tool_result` 会被丢掉，避免上游 422。

## 账户卡

`auth.usage` 读 `GET /metering/usage`：

- `balance`：`allowanceInfo.remaining` + `unit`（credits）。
- `Monthly allowance` 进度条：`monthUsageAllowance`。
- `Purchased credits` 进度条：`addons.purchasedCredits` / `consumedPurchaseCredits`。

## 文件

```
magpie-puter/
  package.json
  index.mjs          # 插件入口：config / auth / provider
  lib/puter.mjs      # Puter API、消息序列化、NDJSON→SSE 翻译
  install-puter.mjs  # 手工安装：注册 spec、写 token、登记账号（幂等，先备份）
  test-local.mjs     # 本地 19 项检查（真 token、真上游）
  README.md
```

## 本地检查

```powershell
cd "D:\IT\DSH工作区\反代\Fix\magpie-puter"
node test-local.mjs
```

覆盖：配置声明、实时目录、文本对话、工具调用、工具结果回灌、reasoning 帧、额度卡。会真的打 Puter 上游，消耗少量 credits。

## 已知边界

- Puter token 不是 API key，不能用于 `puterai/openai/v1`。
- 没有 refresh 流程；token 失效只能重新粘。
- 模型可用性由 Puter 账户额度/策略决定；目录里有不等于账户能跑（例如 `kimi-k3.1-pro` 可能回 `upstream_credits_exhausted`）。
- `openrouter:openai/gpt-5.2` 这类条目可能被 Puter 以 `Policy Violation` 拒绝，默认列表已排除聚合条目。
