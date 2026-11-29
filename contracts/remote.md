# contracts/remote.md — transfer-station 远端契约

本文件是 `magpie-welfare-hub` 与本机/远端常驻中转站 `transfer-station` 的
唯一契约。远端尚未提供定稿时，以本文件为准；阶段一结束后若远端给出不同定义，
只改本文件并同步两侧，不在代码里私加字段。

## 1. 连接

- 远端只监听 `127.0.0.1:3431`（本机视角）。
- 默认通过 SSH 隧道访问：

  ```
  ssh -N -L 13431:127.0.0.1:3431 -o BatchMode=yes -o ExitOnForwardFailure=yes
      -o ServerAliveInterval=15 LightsailUS
  ```

  - 本地端口默认 `13431`（可在设置中改，避免与手动 `3431` 冲突）。
  - 隧道就绪前不得发请求；就绪判定：`127.0.0.1:13431` TCP 可连接。
  - 一次同步/删除操作结束后关闭该次拉起的 `ssh` 进程。
- 若设置里已有现成隧道地址（例如 `http://127.0.0.1:3431`），直接复用，不再拉起
  `ssh`。
- Base URL 只允许 `http://127.0.0.1:<port>` 或 `https://`；禁止把
  `X-Welfare-Token` 发往公网明文 HTTP。

## 2. 鉴权

- 每个请求只带请求头：`X-Welfare-Token: <token>`。
- 禁止 `?t=`、Cookie、Basic Auth。
- token 存本机 vault 的 `remoteToken`，不落日志、不写站点台账。

## 3. 推送渠道

`POST /api/channels/sync`

```json
{
  "id": "codexrelay",
  "name": "Codex Relay",
  "baseUrl": "https://relay.example.com",
  "apiKey": "sk-...",
  "proto": "openai",
  "models": ["gpt-4o-mini"],
  "connect": true
}
```

约束：

- `id` 用站点 `remoteId`。
- `baseUrl` 必须是 `https://`，且主机不得是回环、私网、链路本地地址，也禁止
  用户名/密码/查询/片段。
- `proto` ∈ `openai | anthropic | gemini`。
- `models` 非空字符串数组（来自最近一次模型列表）。
- `connect` 为布尔值（设置项，默认 `true`）。
- 只推送同时满足以下条件的站点：
  1. `deployTarget ∈ {remote_only, both}`；
  2. 最近 24 小时内最后一次模型列表拉取或探活成功，且未被标记归零。
- 客户端日志不得记录请求体；服务端响应不得包含 `apiKey`。

成功响应（2xx）：

```json
{ "ok": true, "id": "codexrelay", "action": "created" | "updated" }
```

失败响应：`{ "error": "..." }` 或 `{ "error": { "code": "...", "message": "..." } }`。
客户端把状态码与 `error` 摘要写入 UI 与脱敏日志，不记录请求体。

## 4. 剔除渠道

`DELETE /api/sites/<remoteId>`

- 2xx：移除成功。
- `409`：远端预设站点，不可删除。必须向用户明确提示：
  “远端预设站点仅支持断开或清空 Key，不能删除。”
- `404`：远端已不存在，视为成功（幂等）。
- 其他：原样报告状态码 + 脱敏错误摘要。

## 5. 错误与超时

- 单次请求超时 15 秒，`redirect: "manual"`（远端不应重定向；遇到 3xx 直接报错）。
- 不自动重试写操作；用户可手动再次点击。
- 409、401、403、5xx 的提示必须区分：
  - `401/403`：token 无效或无权限；
  - `409`：预设站点限制；
  - `5xx`：远端内部错误，稍后再试。

## 6. 远端数据责任边界

- 本插件只在用户点击“同步”时上传站点 `baseUrl`、`apiKey`、`models`、`name`、
  `remoteId`、`proto`、`connect`。
- 不上传本地签到日志、备注、余额历史。
- 远端响应中的 `apiKey` 一律忽略且不得回显。
