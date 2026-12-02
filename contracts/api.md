# contracts/api.md — Magpie 插件契约（v2）

本文件是 `magpie-welfare-hub` 的唯一接口契约。所有模块只依赖本文件与
`contracts/remote.md`，不得自行扩展 manifest 或 API 形态。

## 1. 本机环境探测（2026-11-29）

| 项目 | 实测值 |
| --- | --- |
| Magpie | `magpie 0.1.5085` |
| Magpie CLI | `C:\Users\wy\AppData\Local\Programs\magpie\magpie.exe` |
| 用户配置目录 | `C:\Users\wy\.config\magpie\` |
| 插件包目录 | `C:\Users\wy\.config\magpie\plugins\` |
| 插件数据 | `%APPDATA%\magpie-welfare-hub\` |
| Magpie 内置 Bun | `%USERPROFILE%\.cache\magpie\bun\<version>\magpie-bun.exe`；实测 `1.4.5`、`1.4.4` 共存 |
| 真实页面插件样例 | `@magpie-community/page-fingerprint@0.2.3` |
| 插件安装命令 | `magpie plugin add <name | npm | git | path>` |

### Bun 探测规律（`scripts/run-checkin.ps1`）

1. `$env:MAGPIE_BUN` 显式指定时优先；
2. `$env:USERPROFILE\.cache\magpie\bun\*` 下按版本号数值降序取第一个
   `magpie-bun.exe`；
3. `%LOCALAPPDATA%\Programs\magpie` 下递归找 `bun.exe` / `magpie-bun.exe`；
4. PATH 中的 `bun.exe`；
5. 全部失败：把带时间戳的错误追加到 `checkin-task.log`，退出码 2。

## 2. 页面插件 manifest

```json
{
  "type": "module",
  "main": "dist/plugin.js",
  "magpie": {
    "page": {
      "title": "Welfare Hub",
      "titles": { "zh": "公益站中心" },
      "file": "page/index.html",
      "service": { "port": 4391, "option": "port" }
    },
    "options": { "port": 4391 },
    "permissions": []
  }
}
```

- `magpie.page.file` 是 Magpie 窗口内的启动页；它是沙箱 frame，负责导航到 Service。
- `magpie.permissions` 是页面读取宿主数据的白名单，本插件不需要，固定 `[]`。
- 默认导出：

```js
export default {
  id: "magpie-welfare-hub",
  server: async (_input, options = {}) => ({}),
};
```

`server()` 必须幂等；Service 使用 `Bun.serve`，只监听 `127.0.0.1`。

### 页面启动与主题

- `page/index.html` 先加载 `_magpie/bridge.js`，再由外部 `page/boot.js` 解析
  `window.magpie.service` / `window.magpie.ready` 并 `location.replace(serviceUrl)`。
  **不得使用内联脚本**：Magpie CSP 会拦截，页面会停在“正在连接…”。
- Service 在 `/` 返回 `page/app.html`，注入一次性页面 nonce；`/assets/app.js`、
  `/assets/app.css`、`/assets/capture-errors.js`、`/assets/origin-rule.js` 由
  Service 从 `page/` 读取。两个辅助脚本都是纯函数、经典脚本（挂到 `globalThis`），
  由 `bun test` 直接断言：`capture-errors.js` 是错误码 → 文案映射，
  `origin-rule.js` 是页面侧 Origin 规则，与 `src/shared/validate.ts` 的
  `normalizeOrigin` 双向对照，避免前后端各写一份而漂移。
- 页面资源与 API 全部使用**相对路径**：`magpie web` 会代理到
  `/_magpie/plugin/<id>/_magpie/service/`，根路径 `/assets`、`/api` 会绕过代理。
- 主题：宿主把 `theme=dark|light`、`lang`、`uiOrigin` 写入 Service URL；
  `prefers-color-scheme` 仅作独立浏览器兜底。无外链 CDN、无内联脚本。

## 3. Service HTTP 契约

### 监听、鉴权与 CORS

- 仅绑定 `127.0.0.1`，端口来自 `options.port` → `MAGPIE_WELFARE_HUB_PORT` → `4391`。
- `Host` 去端口/方括号后必须是 `127.0.0.1`、`localhost` 或 `::1`，否则
  `403 host_not_allowed`。
- 页面 nonce（60 秒、单次）→ `POST /api/session` → 24 小时会话 token。
  master token 绝不写入 HTML，不支持 `?token=`。
- 会话 token **跨 Service 重启有效**：只把 `sha256(token)` 与过期时间原子写入
  `sessions.json`（明文 token 绝不落盘），启动时加载并跳过已过期项，校验时对
  `X-Plugin-Token` 取 sha256 再比对。上限 128 条，超限逐出最旧。
- 宿主重启插件时，新宿主若发现 4391 已被旧 Service 占用会先 attach；旧宿主退出
  后由新宿主的看门狗重新绑定该端口（每 2 秒探 `/api/health`，连续两次失败才接管，
  端口仍被占用则持续重试）。页面侧轮询 `/api/health`，Service 恢复后自动重载外壳
  换取新 nonce（15 秒内至多重载一次）。
- `/api/*` 需要请求头 `X-Plugin-Token`。`/api/health` 与 `/api/session` 例外。
- `Origin`：缺省、`null`、同源或任意本机回环 origin 放行；`chrome-extension://`
  仅放行已固定的伴侣扩展 Origin（见下节握手）；其余 `403 origin_not_allowed`。
- 只对 `/api/*` 返回 CORS（`OPTIONS 204`、允许 `Content-Type` /
  `X-Plugin-Token` / `X-Extension-Token`）；HTML 壳与静态资源不加 CORS，防止
  沙箱页面读取 nonce。
- 所有响应：`Referrer-Policy: no-referrer`、`X-Content-Type-Options: nosniff`、
  `Cache-Control: no-store`。
- **握手失败日志**：事件 `auth.rejected`（level=`warn`）携带结构化 `fields`：
  `stage`（`origin` | `nonce` | `token`）、`reason`
  （`origin_not_allowed` / `missing_nonce` \| `invalid_nonce` \| `expired_nonce` /
  `missing_token` \| `unknown_token` \| `expired_token`）、`origin`（净化后 ≤120 字符，
  缺失为 `"(none)"`）。成功签发记 `auth.session_issued`（含 `origin`），启动加载记
  `session.loaded`（含 `count`）。**任何分支都不记录 token/nonce 原值**，所有字段经
  `redactDeep`。

### API 一览

错误体：`{ "error": { "code": string, "message": string, "detail"?: unknown } }`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 无鉴权健康检查；返回插件 `version`（当前 `3.7.0`） |
| POST | `/api/session` | 无鉴权；一次性 nonce 换会话令牌 |
| GET | `/api/overview` | 计数、站点视图、迁移/污染警告、最近日志 |
| GET | `/api/sites` | 站点视图（明文凭据永不返回） |
| POST | `/api/sites` | 新增站点；`apiKey` / `mgmt` 只写 vault |
| POST | `/api/sites/discover` | `{url}` 被动识别站点类型/换算率/签到模式。**单快照 + 预算 2**：GET `/api/status` 1 次，仅 404 时补 1 次只读 `/setup/status`；所有适配器 `match(snapshot)` 共享该快照，超预算/不可达 → 安全降级 `custom` + warning |
| PATCH | `/api/sites/:id` | 修改站点/凭据；`clearApiKey`、`clearMgmt` 可清除 |
| DELETE | `/api/sites/:id` | 删除站点、vault 凭据与签到记录，并 `unlink` 该站的每站刷新锁 `<dataDir>/locks/refresh-<id>.lock`（best-effort）；不存在返回 `404 site_not_found` |
| POST | `/api/sites/:id/checkin` | `{dryRun?: boolean, note?}`，默认 dryRun=true |
| POST | `/api/sites/:id/checkin/assist` | `browser_assist`：打开签到页（无调试端口） |
| POST | `/api/sites/:id/checkin/confirm` | `browser_assist`：读 `/api/user/self` 后记 `manual` |
| POST | `/api/sites/:id/manual-checkin` | 人工打卡 `{note?}`（UTC+8 幂等，离线） |
| GET | `/api/sites/:id/balance` | 优先 mgmt 凭据；读适配器的 self 接口（new-api：`/api/user/self`；xingchiapi：`/api/v1/auth/me`） |
| GET | `/api/sites/:id/tokens` | 脱敏令牌列表 |
| GET | `/api/sites/:id/tokens/:tokenId/key` | 按需返回单把完整 Key；POST `{apply:true}` 才写入 apiKey；不落日志 |
| POST | `/api/sites/:id/models` | 被动模型目录；需要 API Key，绝不发 chat/completion |
| POST | `/api/auth/parse-curl` | `{siteId,text,apply?}` 解析 bash/cmd/fetch；默认写入 mgmt/apiKey；URL 与站点 origin 不一致时 400 `curl_origin_mismatch`，不写入；Bearer 站点还会从 body 提取 `refresh_token` / `refreshToken` / `auth_token`（仅回传 `hasRefreshToken`，不回显值） |
| POST | `/api/sites/:id/browser/login` | 用独立 Profile 打开**无调试端口**的普通登录窗口 |
| POST | `/api/auth/browser/capture` | `{siteId}` 从已关闭的 Profile 读取 Cookie → vault.mgmt 后**立即返回**（不再同步拉余额/令牌）；失败分类见下 |
| POST | `/api/sites/:id/browser/close` | 温和关闭浏览器 |
| POST | `/api/sites/:id/open` | `{target:"site"|"checkin"}`，后端 `explorer.exe` 打开 |
| GET | `/api/browser/status` | 浏览器路径、独立 Profile、锁状态 |
| POST | `/api/browser/close` | 关闭登录窗口 |
| POST | `/api/import/template` | `{template}` 或 `{path}`；路径仅限数据目录 |
| GET | `/api/settings` | 非敏感设置 + `hasRemoteToken` |
| PUT | `/api/settings` | 修改设置；`remoteToken` 只写 vault |
| GET | `/api/magpie/providers` | 实时 `magpie providers`（脱敏） |
| POST | `/api/magpie/sites/:id/add` | 只把台账内站点加入本机 Magpie（API Key） |
| DELETE | `/api/magpie/sites/:id` | 只移除台账内站点 |
| POST | `/api/remote/sync/:id` | 推送单个站点到 transfer-station（API Key） |
| DELETE | `/api/remote/sites/:id` | 从远端移除 |
| GET | `/api/logs` | 最近日志（已脱敏） |
| GET | `/api/env` | bun 探测结果、目录、版本（无凭据） |

**不存在 `/api/sites/:id/probe`**。模型目录只读 `/models`、`/v1/models` 或
Gemini `/v1beta/models`；任何聊天/最小 Token 探活请求都已移除。

### 伴侣扩展（`extension/`）契约

MV3 扩展与 Service 的两次握手机制，目的是让网页本身永远无法静默换取长期凭据：

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| POST | `/api/extension/pair-code` | 页面 token | 生成一次性 6 位配对码（内存，5 分钟，最多 8 次错误猜测），返回 `{code, expiresAt, pinnedOrigin, tokenCount}` |
| POST | `/api/extension/pair` | 配对码 + `chrome-extension://` Origin | 校验码与已固定 Origin 后签发随机令牌，明文只在此响应出现一次，vault 只存 SHA-256；返回 `{token, origin}` |
| GET | `/api/extension/status` | 页面 token | `{pinnedOrigin, tokenCount, pairingActive}`，供设置页展示 |
| POST | `/api/extension/revoke` | 页面 token | 删除全部扩展令牌，返回 `{ok, removed}` |
| POST | `/api/extension/pin` | 页面 token | 预固定 `chrome-extension://<id>`（未配对前也可用），body `{origin}` |
| GET | `/api/extension/sites` | `X-Extension-Token` | 仅返回 `{id,name,origin}`，绝不含凭据 |
| GET | `/api/extension/capture-hints?origin=<page-origin>` | `X-Extension-Token` | 返回该 origin 的采集提示 `{origin, storage[], cookies[]}`；未知 origin 返回空集合，缺参 400 `capture_origin_required`，非法 URL 400 `capture_origin_invalid`；见下 |
| POST | `/api/extension/capture` | `X-Extension-Token` | `{origin, cookies[], localStorage{}, sessionStorage{}}`；见下 |

- **Origin 白名单**：只接受 `settings.extension.allowedOrigin`（`chrome-extension://<32 位 a–p id>`）。
  首个 `/api/extension/pair` 与 `OPTIONS` 预检发生在固定之前，因此这两个请求不经过
  通用 Origin 门禁；其余 `/api/extension/*` 仍需固定 Origin + 有效令牌，页面自身路由
  （pair-code/status/revoke/pin）仍要 `X-Plugin-Token`。其他网页 Origin 一律
  `403 origin_not_allowed`。
- **capture 语义**：`normalizeCapture` 丢弃畸形 cookie/localStorage/sessionStorage 项而非整体拒绝；
  `cookieHeaderFor` 只保留与站点 host 相同或其后缀的 Cookie（按名去重）；
  `localStorageCredential` 只把 **3 段 JWT** 形状的 `auth_token` 当作 Bearer，
  并识别 `refresh_token` / `refreshToken` 与 `userId` / `user_id` / `new_api_user`；
  `sessionStorage` 仅补 `localStorage` 未命中的键。
- **capture-hints 语义**：由适配器 `SiteAdapter.captureHints(site)`（可选）产出的采集提示，
  经 `GET /api/extension/capture-hints?origin=` 下发，扩展据此定位凭据。载荷：
  ```json
  { "origin": "https://xingchiapi.com",
    "storage": [ { "area": "local", "path": "auth_token", "as": "bearer" },
                 { "area": "local", "path": "refresh_token", "as": "refresh" } ],
    "cookies": [ { "name": "<cookie-name>", "httpOnly": true, "as": "cookie" } ] }
  ```
  - `area`：`local` | `session`。`path`：点号嵌套 + `[i]` / `[*]`（如 `auth.tokens.refresh`）；
    `[*]` 取**首个非空匹配**；值本身是 JSON 字符串时会先解析。路径求值见
    `src/shared/json-path.ts`（扩展须镜像同一文法）。
  - `as`：扩展据 canonical 映射把解析值改键写入 capture 载荷——`bearer→auth_token`、
    `refresh→refresh_token`、`userId→userId`；cookie 照常进 `cookies[]`。
  - `cookies[].httpOnly` 仅为**描述/请求**，服务端无法核验、**不得**据其假设已收到（尽力而为）。
  - 未知 origin → `200 {origin, storage: [], cookies: []}`，扩展退化为默认采集。
  - xingchiapi 当前给 `auth_token→bearer`、`refresh_token→refresh`，`cookies: []`（userId/ cookie 未观测，不臆造）。
- **未登记站点**：只创建待确认草稿（`deployTarget: local_only`、`checkinMode: manual_link`，
  绝不代选部署目标），由用户在插件页手动补全后保存；已登记站点只合并凭据，
  cookie-only 站点不会凭空获得 bearerToken。
- 撤销令牌后，旧 `X-Extension-Token` 立即失效（哈希已删除），需重新配对。

`SiteView` 另含 `hasRefreshToken?: boolean`：Bearer 站点存有 refreshToken 时为 true，
卡片据此显示「调用前会自动刷新」。另含 `adapterId: string`（存储中的 `siteType`
**原样**回显）与 `adapterMissing: boolean`（该 `siteType` 无已注册适配器时为 true；前端
据此渲染降级卡，且该站的余额/签到/目录一律 `adapter_missing` 失败）。

### 站点与视图

```ts
type AdapterId = string;   // 开放；内建为 new-api|xingchiapi|one-api|veloera|sub2api|custom
type SiteType = AdapterId; // 旧名别名
type CheckinMode = "http_auto" | "browser_assist" | "manual_link" | "none";
type AuthState = "ok" | "unauthenticated" | "needs_relogin" | "apikey_invalid";

interface Site {
  id: string;            // ^[a-z0-9][a-z0-9_-]{1,31}$
  remoteId: string;      // 默认 id
  name: string;
  origin: string;        // https（仅回环允许 http）
  baseUrl: string;       // 与 origin 相同或显式覆盖；远端推送须 https 公网
  siteType: AdapterId;   // 开放字符串：内建六值或任意已注册插件 id（须匹配 ^[a-z0-9][a-z0-9_-]{1,31}$）
  proto: "openai" | "anthropic" | "gemini";
  checkinMode: CheckinMode;   // 创建默认 manual_link
  deployTarget: "local_only" | "remote_only" | "both"; // 创建时必填
  quotaPerUsd: number;   // 默认 500000
  checkinPath?: string;  // 默认 /api/user/sign_in
  checkinPage?: string;  // browser_assist 页面，默认 /console/personal
  userId?: string;       // New-Api-User 头
  authStatus?: "needs_relogin" | "apikey_invalid";
}

interface SiteView extends Site {
  hasKey: boolean;       // 兼容旧页面：mgmt 或 apiKey 之一
  hasMgmt: boolean;
  hasApiKey: boolean;
  authState: AuthState;
  balance?: BalanceSummary;
  catalog?: CatalogView;
  checkin?: CheckinView; // status: ok | manual | fail | none
  remoteEligible: boolean;
  adapterId: string;         // = site.siteType，原样回显
  adapterMissing: boolean;   // true：无已注册适配器，该站 fail-closed（adapter_missing）
  bearerAuth: boolean;   // 该 siteType 以 Bearer JWT 鉴权（页面提示用）
  token?: TokenExpiryView; // 仅 Bearer 站点
}

interface TokenExpiryView {
  expiresAt: string | null;  // 来自 JWT `exp`
  remainingSec: number | null;
  expired: boolean;
  shortLived: boolean;       // 签发有效期（exp-iat）≤ 24h：不适合 http_auto
  expiringSoon: boolean;     // 长效令牌剩余 < 24h：提醒重新登录，不标红
  refreshable: boolean;      // 存有 refreshToken 且适配器有已验证的刷新路径
}
```

`refreshable` 为 true 时，余额/令牌/dryRun/签到等任一 mgmt 调用都会在请求前检查
`exp`：剩余时间在**预刷新窗口**内就 `POST` 适配器的刷新接口（xingchiapi 为
`/api/v1/auth/refresh {refresh_token}`），成功后把新的 `bearerToken` /
`refreshToken` / `expiresAt` 写回 vault。

- **预刷新窗口** = `min(2h, 令牌自身有效期 exp-iat 的一半)`；`iat` 未知时取 2h，故
  短寿命 JWT 不会每次调用都刷新。
- **并发**：进程内按 `siteId` single-flight（同站并发只发一次刷新）；跨进程用数据目录下
  每站锁 `<dataDir>/locks/refresh-<siteId>.lock` 互斥，拿锁后**先重读 vault**，已被另一方
  刷新则直接复用、不再发请求。锁有界等待约 5s，超时抛 `refresh_transient`。
- **分类**：刷新响应 `400/401/403` 且确认 vault 仍是旧 token → 落 `needs_relogin` 并抛
  401 `token_expired{detail:{status,auth:"rejected"}}`；网络错误 / 5xx / 2xx 不可解析 →
  抛 `refresh_transient{detail:{status,transient:true}}`（**绝不**标掉登）。
- **幂等 GET 重放**：余额/令牌/dryRun 等幂等 GET 若在刷新后仍 401，仅**重放该 GET 1 次**；
  签到 **POST 收到 401 绝不自动重发**。

因此 24h 令牌不会让 `http_auto` 断签，页面文案也从「有效期较短」变为
「调用前会自动刷新，无需处理」。

`apiKey` 与 `mgmt` 绝不写入 `sites.json`。v1 的 `manual_only` 会一次性迁移为
`manual_link`。

鉴权状态：

- `unauthenticated`：没有 mgmt（例如迁移后只有 `sk-`、从未登录的站），
  需要浏览器/cURL 登录；
- `needs_relogin`：mgmt 请求返回 401，或刷新接口**真拒**（400/401/403）且 vault
  仍是旧 token；自动补签跳过；capture 或 parse-curl 成功后自动清除；遇 401 不自动重试。
  **瞬时失败（网络错误 / 5xx）绝不置此标志**（抛 `refresh_transient`）；
- `apikey_invalid`：模型目录返回 401；只影响远端同步，不触发重新登录；
- `ok`：有可用 mgmt。

### 适配器与发现（adapter）

- **id 开放**：`AdapterId = string`，`Site.siteType` 接受任意匹配
  `^[a-z0-9][a-z0-9_-]{1,31}$` 的 id；非法字符 400 `invalid_siteType`。存储中的 id
  **原样保留**（含未被安装的 id），导入模板同理（不回落 `new-api`）。
- **解析与 fail-closed**：已注册 id → 其适配器；`undefined`/`custom` → 通用 New-API
  兼容适配器；**未注册 id → 哨兵**，其任何请求/解析方法抛
  **409 `adapter_missing`**（「适配器已移除」），余额/签到/目录一律失败；该错误**不**参与
  `needs_relogin`。重装插件（重新注册该 id）后自动恢复。
- **两层结构**：`families/<family>/`（共享线协议）与 `plugins/<id>/{index.ts,fixture.json,adapter.test.ts}`；
  注册表 `registry.ts` 为显式 import 清单。
- **脚手架**：`bun run adapter:new <id>` 生成三件套并登记（返回 New-API 兼容占位 +
  可通过单测）；`bun run adapter:remove <id>` 反登记并删除。两者幂等、失败回滚、不覆盖既有。
- **`verified` 门槛**：只给实测且带脱敏 fixture 的适配器置 `true`。详见 `docs/ADAPTER_SOP.md`。

#### 已实测的适配器

**`new-api-session`（family，2026-12-02 被动观察 us-3.nianhuaapi.com / chuan.sylu.cc /
alilexiwalker.dpdns.org 三站，响应完全一致）** — 线协议与经典 New-API 相同，只有鉴权链不同：

1. 凭据只有 Cookie 会话（`new_api_has_session` + 一个 HttpOnly session cookie），**无
   `localStorage`**；仅带 Cookie 请求 `GET /api/user/self` 返回 **401**。
2. `POST /api/user/auth/refresh`，**无请求体**、纯 Cookie 鉴权，返回
   `data.access_token`（JWT）与 `data.access_expires_at`（**绝对 Unix 秒**，不是
   `expires_in`）。此后所有请求改用 `Authorization: Bearer <access_token>`。
3. 签到状态：`GET /api/user/checkin?month=YYYY-MM` → `data.stats.checked_in_today`。
4. 签到动作：`POST /api/user/checkin`（可选 `?turnstile=<token>`），无 body。
5. `verified: { balance: true, checkin: "pending" }`：余额经 refresh→Bearer→`/api/user/self` 200
   实测；签到**动作**端点来自站点自身 bundle、但从未执行过，响应信封未确认。**不实现
   `match`**（`match: () => false`）
   ——被动快照无法区分这些 fork，站点类型在建站时显式写入。
6. 会话 cookie 的**真实名称尚未确认**（JS 只能读到 `new_api_has_session` 这个标记，
   HttpOnly 会话 cookie 的名称不可从页面 JS 获取）。扩展把 hint 的 cookie 名单当作
   **白名单**，猜一个名字会静默过滤掉真正的凭据，故 `captureHints` 两个数组都留空
   （`storage: []`, `cookies: []`）：扩展回落到**完整同源 cookie jar**；`cookieHeaderFor`
   已剔除异域 cookie 并按名去重，采集整罐在此安全。`new_api_has_session` 也不列入
   （它是标记而非凭据）。

**`toter`（plugin，`go.toter.me`，2026-12-02 只读采样）** — 自建 Next.js 后端，非 New-API
（`/api/user/self` 为 404），Cookie 鉴权、无 Bearer：

- `GET /api/auth/me` → `{success, data:{id, username, quota, permanentQuota, dailyQuota,
  apiKey, hasSignedInToday, ...}}`；余额取 `quota`（`quotaPerUsd` 建站时校准）。
- `POST /api/user/signin` 为签到动作；该动作从未执行过，故 `verified.checkin` 保持
  `"pending"`，`verified.balance: true`。
- **无 token 列表端点**：`noTokenList: true`，`getTokens` 在发起任何请求前直接返回 `[]`
  （不臆造 URL，也不会把 404 报成 `tokens_failed`）。
- 会话 cookie 名称**尚未确认**，`captureHints` 留空（`storage: []`, `cookies: []`），
  由扩展回落自身默认值。

### 签到模式与门禁

| 模式 | 行为 |
| --- | --- |
| `http_auto` | 允许 HTTP 签到；必须当日 dryRun 成功（`dryOk`）后 PATCH 切换 |
| `browser_assist` | `/checkin/assist` 打开签到页；用户在浏览器完成后 `/confirm` 只读适配器的签到状态接口（new-api：`/api/user/self`；xingchiapi：`GET /api/v1/user/checkin`），站内已签到记 `ok`，否则记 `manual` |
| `manual_link` | `/checkin` 真实签到返回 `409 use_manual_checkin`；打开签到页后 `/manual-checkin` 人工打卡 |
| `none` | 不签到 |

dryRun 只请求适配器的 self 接口，不调用签到接口；它允许在切换 `http_auto` 前执行。
只有成功 dryRun 会写入当日 `dryOk`；人工打卡或浏览器确认即使计入连续天数，
也不能解锁 `http_auto`。
`ok`/`manual` 都计入连续天数；同日重复为幂等。签到与余额、Magpie、远端同步解耦。

### 远端同步资格

`remoteEligible` / `POST /api/remote/sync/:id` 同时要求：

1. `deployTarget` 含远端，且 `baseUrl` 是 https 公网地址；
2. vault 中存在 **API Key**（只有 mgmt 凭据一律拒绝，避免管理令牌污染 Provider）；
3. `authStatus !== "apikey_invalid"`；
4. `catalog.json` 最近一次模型目录成功且模型数 > 0；
5. 若存在当日余额快照，必须成功且剩余额度 > 0。

## 4. 数据文件（`%APPDATA%\magpie-welfare-hub\`）

| 文件 | 内容 |
| --- | --- |
| `sites.json` | 站点台账（无密钥） |
| `settings.json` | 超时、浏览器、远端隧道参数；`extension.allowedOrigin` 为已固定的扩展 Origin |
| `checkins.json` | 每日签到/打卡记录、连续天数 |
| `catalog.json` | 被动模型目录（替代 `health.json`/`probes.json`） |
| `probes.json` | **仅旧版遗留**；首次读目录时迁移到 `catalog.json` |
| `balances.json` | 每日余额快照（用于“今日变动”） |
| `logs.jsonl` | 脱敏日志 |
| `vault.bin` | DPAPI(CurrentUser) 加密的 v2 凭据 |
| `vault.bin.bak` | 上一次 vault 密文 |
| `vault.v1.bak` | v1 → v2 迁移前的一次性原密文备份（只写一次，不覆盖） |
| `browser-profile/` | Edge/Chrome 独立登录 Profile；禁止提交 |
| `checkin.lock` | 补签文件锁 |
| `checkin-task.log` | 计划任务日志 |
| `sessions.json` | 页面会话 token 的 sha256 与过期时间（`{version:1, sessions:{<sha256hex>:<expiryMs>}}`）；无明文 token |
| `.acl-ok` | 数据目录 ACL 加固标记 |

初始化时用数组参数调用：

```
icacls <dataDir> /inheritance:r /grant:r <domain\user>:F
```

## 5. 凭据与 DPAPI

`vault.bin` 是 PowerShell DPAPI 加密后的 JSON；明文结构：

```ts
interface VaultData {
  version: 2;
  sites: Record<string, {
    mgmt?: {
      accessToken?: string;
      bearerToken?: string;   // Bearer JWT 站点（xingchiapi）
      refreshToken?: string;  // 已验证刷新路径才使用；请求前 120s 自动换新
      expiresAt?: number;     // JWT exp，毫秒，仅显示
      cookie?: string;
      userId?: string;
      updatedAt?: string;
    };
    apiKey?: string;
    updatedAt?: string;
  }>;
  remoteToken?: string;
  uiToken?: string;
  migratedAt?: string;
  // 伴侣扩展令牌：只存 SHA-256，明文仅在配对响应出现一次；配对/吊销即增删。
  extensionTokens?: Array<{
    hash: string;      // sha256(token) hex，64 位
    origin: string;    // chrome-extension://<id>
    createdAt: string;
    lastUsedAt?: string;
  }>;
}
```

- **mgmt**：余额、令牌列表、签到、浏览器捕获使用；可含 Cookie / accessToken / userId。
- **apiKey**：模型目录、Magpie Provider、远端同步使用。两类凭据互不替代。
- v1 → v2 迁移只在 Service 内、文件锁中重读执行一次；复制原密文到
  `vault.v1.bak`（已存在则不覆盖）。`sk-` 前缀归 `apiKey`，其余归
  `mgmt.accessToken`。迁移报告写入日志，不包含任何凭据。
- 独立 CLI 以 `migrate: false` 打开 vault；遇到 v1 只读退出，退出码 3，
  不修改 vault、不创建 `vault.v1.bak`。
- PowerShell 固定脚本（明文/密文只走 stdin/stdout，不放进命令行参数）：

```powershell
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security
$in=[Console]::In.ReadToEnd().Trim()
$plain=[Convert]::FromBase64String($in)
$cipher=[System.Security.Cryptography.ProtectedData]::Protect($plain,$null,'CurrentUser')
[Console]::Out.Write([Convert]::ToBase64String($cipher))
```

解密用 `Unprotect`。原子写（tmp → rename）并保留 `vault.bin.bak`；`with()`
作用域结束后清空明文副本，包括嵌套 `mgmt` / `apiKey` / `remoteToken` / `uiToken`。

## 6. 浏览器登录与捕获

- 只使用系统 Edge/Chrome 的**独立 Profile**（`browser-profile/`），不碰用户日常 Profile。
- 启动参数：`--user-data-dir=<profile>`、`--no-first-run`、`--no-default-browser-check`、
  `--disable-background-networking`；**绝不添加任何调试端口**（`--remote-debugging-port` /
  `-pipe`）。Chromium 一旦带调试端点，页面 `navigator.webdriver` 即为 `true`，
  Cloudflare Turnstile 会直接判「验证失败」，因此登录窗口必须是普通窗口。
- 捕获：**在登录窗口关闭后**读取 `<profile>/Default/Network/Cookies`：
  - Profile 仍被占锁时给最多 **3 秒宽限（每 300ms 重试）**；仍被占用则返回
    `409 browser_still_open`（页面显示「结束登录浏览器」，调 `POST /api/browser/close`，
    只结束插件自己拉起的进程树），不再盲等 20 秒；
  - 错误码**无重叠**，且任何失败都**不覆盖已有 `mgmt`**：
    `422 cookie_db_unreadable`（读不到 `Cookies` / `Local State`）、
    `422 dpapi_failed`（DPAPI 解包失败）、
    `422 no_matching_host`（目标 host 一行都没有）、
    `422 v20_app_bound_encryption`（鉴权 Cookie 密文前缀为 `v20`；仅 `cf_clearance` 为
    `v20` 而鉴权 Cookie 为 `v10` 不算失败）、
    `422 session_cookie_not_persisted`（有行但缺少鉴权 Cookie，如只有 `cf_clearance`）、
    `422 no_credential_captured`（捕获结果为空，保留原凭据）；
  - 鉴权 Cookie 名单按站点类型：new-api / one-api / veloera / sub2api / custom 均以
    `session` 为登录 Cookie（sub2api 另含 `sub2api_session`）；
  - 复制 `Cookies` / `-wal` / `-shm` 到临时目录后用 `Bun.sqlite` 只读打开；临时目录
    无论成败都 `rm(..., {recursive:true, force:true})`，不留 `wh-cookie-*` 残留；
  - `v10` 值用 AES-256-GCM 解密，密钥来自 `Local State` 的
    `os_crypt.encrypted_key`（去掉 `DPAPI` 前缀后由 PowerShell DPAPI 解包）；
  - 明文为 `SHA-256(host_key) || value`，剥离前 32 字节；
  - 按 host 后缀过滤，只拼当前站点 origin 的 Cookie。
- **只保存 Cookie**，不生成访问令牌，也不读取 localStorage。
- **已知限制**：Chromium 只在关闭时落盘长期 Cookie；登录会话 Cookie
  （无过期时间）从不写盘，无法从 Profile 读取。此类站点请改用 cURL 粘贴，
  或让站点把登录态写成带过期时间的 Cookie。
- 启动参数另含 `--disable-background-mode`，避免关窗后进程驻留继续占锁。
- 关闭：`taskkill /PID`（不带 `/F`）发送正常退出信号，等待最多 5 秒让浏览器
  落盘 Cookie，再 `kill()`。
- `Bun.serve` 显式 `idleTimeout: 60`；capture 只做一次 DPAPI 读写后快速返回，
  余额与令牌由页面在成功后并发刷新，避免超时被掐断成前端 `Failed to fetch`。
- Profile 锁：尝试重命名 `SingletonLock`/`lockfile` 探测；被占用返回
  `409 browser_profile_locked`，提示「请先关闭插件浏览器窗口」。
- 首次选定浏览器后写入 `settings.browser.kind`，后续不再反复探测切换。
- `BROWSER_LOGIN_STUB=1` 不启动真实浏览器；`BROWSER_LOGIN_STUB_COOKIES="a=b;c=d"`
  供测试注入 Cookie，不接触真实 Profile。
- 外链只允许 https 公网 URL，后端用 `explorer.exe <url>` 数组参数打开；
  `explorer.exe` 常返回退出码 1，**不得以此判失败**。

## 7. 共享 Bun 进程约束

- 网络 `AbortSignal.timeout`（默认 15 秒）；CLI `Bun.spawn` 30 秒超时并 `kill()`。
- 所有定时器、请求、后台补签都 `try/catch`，不产生未捕获拒绝。
- 只用异步 `fs/promises`、`Bun.spawn`；禁止 `readFileSync` 循环、`spawnSync`。
- `vault.bin` 以操作作用域解密：一次批量操作/请求周期内一次，结束即释放。
