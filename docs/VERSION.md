# 版本介绍 · magpie-welfare-hub

本文件只记录各版本做了什么。

## v3.7.0（当前，2026-12-02）

底座加固 + 四个公益站接入自动签到链路。

- **采集改为「真草稿」**：扩展采集未登记站点时不再直接建站，而是生成待确认草稿
  （含每个字段的来源路径）。草稿元数据在 `drafts.json`，凭据值在 vault；用户在
  页面上确认后才建站，且可在确认时改站点类型。
- **错误码拆分**：上游失败统一为 **502** `upstream_unreachable` /
  `upstream_timeout` / `refresh_transient`，`detail` 含目标主机、上游原始状态码与
  是否走代理；刷新锁竞争为 **409** `refresh_busy`。此前的 503 会被误读成「本地挂了」。
- **持久化出站代理**：`settings.proxyUrl` / 站点级 `proxyUrl` 只存 `host:port`，
  `user:pass` 单独存 vault，日志/错误/UI 只见 `host:port`；回环地址强制直连。
- **两级验证**：`SiteView.verify = { balance, checkin }`，`http_auto` 只授予
  签到信封已实测且无 Turnstile 的适配器。
- **新适配器 `new-api-session`**（family）：New-API 的 Cookie 会话 fork
  （us-3.nianhuaapi.com / chuan.sylu.cc / alilexiwalker.dpdns.org）。鉴权链为
  Cookie → `POST /api/user/auth/refresh`（无 body）→ Bearer；签到
  `GET /api/user/checkin?month=` 查状态、`POST /api/user/checkin` 执行。
- **新适配器 `toter`**（plugin）：go.toter.me 自定义 Next.js 后端，纯 Cookie 会话；
  `GET /api/auth/me` 取余额与 `hasSignedInToday`，`POST /api/user/signin` 签到。
- **修复 `Vault.normalizeV2()` 白名单**：此前每次 vault 写入都会静默丢弃
  `proxyAuth` 与 `drafts`，导致代理凭据消失、草稿确认后凭据为空。
- `bun run check` 的 `check` 脚本补上 `--timeout=20000`，DPAPI 测试不再假失败。

`bun run check` 为 **324 pass / 0 fail**，`built dist/plugin.js`。

## v3.6.2（2026-12-01）

弹窗标题栏显示扩展版本号（`Welfare Hub 伴侣 v3.6.2`）。解压加载的扩展会一直
使用缓存的 popup，直到在 `edge://extensions` 上点一次「重新加载」；此前用户
看到的是旧弹窗却无法判断，现在一眼就能确认加载的是哪一版。

## v3.6.1（2026-12-01）

修复伴侣扩展在个别 Edge 配置下「连不上本地 Service」的反馈，并让失败原因可见。

- **弹窗「测试连接」**：直接请求 `GET /api/health`，显示 Service 版本与往返耗时；
  连不上时明确提示检查端口与系统代理，而不是只给一句笼统错误。
- **双回环地址回退**：传输失败时自动在 `127.0.0.1` 与 `localhost` 之间再试一次，
  IPv6/DNS 解析差异不再卡死配对；Service 已应答的 HTTP 错误不回退，避免重复请求。
- **权限匹配修正**：`chrome.permissions` 的 Origin 模式不能带端口，改为
  `协议://主机名/*`；此前非默认端口的站点授权会因无效模式失败（配对与采集同受影响）。
- **首条消息重试**：Service Worker 尚未就绪时 `Receiving end does not exist` 自动重试一次。
- **真机复现**：以本机 Edge `158.0.4370.45` + 临时配置加载解压扩展，扩展 ID 正确，
  `fetch('/api/health')` 200，弹窗 → Service Worker → Service 的配对路径返回
  真实的 `pair_code_expired`（401），确认代码路径可达；干净配置下未能复现网络错误，
  因此把诊断与回退补足，若用户环境仍有代理/策略拦截，弹窗会直接指出。
  在隔离实例 14391 上跑通完整闭环：页面签发配对码 → 弹窗配对
  （`配对成功`，徽标「已配对」）→ 状态显示固定 Origin 与 `tokenCount: 1`；
  指向未监听端口时提示「连不上本地 Service（… / …）」并给出端口/代理指引。

`bun run check` 仍为 **201 pass / 0 fail / 951 断言**（19 个文件，159.71s），
`built dist/plugin.js`；Service 路由未变，本版只动扩展端。

## v3.6（2026-12-01）

新增零依赖的 MV3 伴侣扩展 `extension/`，把「打开公益站 → 复制 cURL →
粘进插件」压成「点一下」。扩展只做一件事——把**当前标签页**的登录态交给本机
Service，其余判断仍归插件页。

- **固定扩展 ID**：`manifest.json` 内置公开 `key`，解压加载后 ID 恒为
  `edihnbmjiejijiaggocockknmgnkhmoo`；私钥 `.pem` 与 `id.txt`、`key.b64.txt`
  全部 gitignore，不进仓库。Service 的 CORS 只放行这一个
  `chrome-extension://<id>`，配对成功前 `allowedOrigin` 为空，数据路由一律拒绝。
- **配对握手**：插件页「扩展」面板点「生成配对码」得到 6 位数字（内存态，5 分钟
  过期，最多 8 次错误即作废），在扩展弹窗里填入并配对。扩展侧只拿到一次性明文
  令牌，vault 里存的是 SHA-256 哈希（`extensionTokens`），插件页可随时吊销。
- **按站点授权**：`host_permissions` 只有 `http://127.0.0.1/*`、`http://localhost/*`
  （动态端口也能连本机 Service），站点域名走
  `optional_host_permissions: ["https://*/*","http://*/*"]`，`chrome.permissions.request`
  在点击处理器第一句同步调用，保证用户手势不丢。
- **一次性采集**：Cookie 用 `chrome.cookies.getAll({url})` 取当前站点自己的；
  `localStorage` 由 `chrome.scripting.executeScript` 在页面内读取，只挑
  `userId` 与常见 JWT 字段（`token`/`access_token`/`refresh_token`/`auth_token`）。
  外部站点 Cookie 不落 `chrome.storage`，只随请求发给本机 Service 后即弃。
- **未知站点只生成草稿**：未识别的域名按 `normalizeCapture` 生成
  `deployTarget: local_only`、`checkinMode: manual_link` 的待确认草稿，必须回到
  插件页补充部署目标并保存——扩展不会替用户选择 `deployTarget`。
- **服务端安全收口**：`/api/extension/pair|sites|capture` 走扩展令牌；
  `pair-code|status|revoke|pin` 仍走页面令牌。配对码先校验 Origin 再消费，
  拒绝的 Origin 不能烧掉用户的配对码；不同 Origin 携带旧令牌一律 401。
  修复 `normalizeV2` 每次读盘丢弃 `extensionTokens` 导致扩展被静默解除配对的
  隐患，并让 `SiteView.hasRefreshToken` 真正反映已存刷新令牌。

验收：`bun run check` 全绿——**201 pass / 0 fail / 951 断言**（19 个文件），
`built dist/plugin.js`；隔离实例 14391 上跑通「预检 → 配对码 → 配对 → 采集 →
站点列表 → 状态 → 吊销」全链路，未知站点采集生成 `xingchiapi` 草稿
（`local_only` / `manual_link`，外部域 Cookie 已剔除，刷新令牌入库），
并以真实浏览器确认设置页面板渲染、配对码显示与状态回读。
**真实点击链路（Edge 加载解压扩展 → 弹窗配对 → 授权采集）需在 Edge 中手工完成**：
ego 无法加载解压扩展，自动化只能验证后端接收与持久化。

变更文件：

- 新增 `extension/`（`manifest.json`、`background.js`、`popup.html/js/css`、`icons/`；
  `.pem`、`id.txt`、`key.b64.txt` 已 gitignore）
- 新增 `src/service/extension.ts`（配对、令牌哈希、`normalizeCapture`、`cookieHeaderFor`）
- 新增 `tests/extension.test.ts`（19 个用例 / 127 断言）
- 修改 `src/service/app.ts`（扩展路由、Origin 白名单、配对码限次）、
  `src/service/store.ts`（`hasRefreshToken`）、`src/shared/vault.ts`（保留 `extensionTokens`）、
  `src/shared/settings.ts`、`src/shared/types.ts`、`page/app.js`、`page/app.html`、`page/app.css`
- 文档：`contracts/api.md`（扩展契约）、`README.md`（3 步安装）、`docs/REPORT.md`、
  `docs/VERSION.md`；`package.json` 版本 → 3.6.0

## v3.5（2026-11-30）

在 v3.4 的适配器层之上，补上 Bearer 站点 24h 令牌的自动续期：站点自己的
`refresh_token` 现在有入口存进 vault，令牌到期前由 `freshCredential()` 自动换新，
签到不再需要每天重新登录。

- **24h 令牌自动续期**：xingchiapi 同时下发 24h JWT 和长效 `refresh_token`，
  但此前没有任何入口能把 refresh token 存进 vault，`freshCredential()` 的刷新
  逻辑等于空转。现在 Bearer 站点的凭据面板多一个「自动刷新」输入框，直接写
  `mgmt.refreshToken`；粘贴的 cURL / localStorage 片段里的 `refresh_token`、
  `refreshToken`、`auth_token` 也会被解析（仅对 Bearer 站点落库，响应只回传
  `hasRefreshToken`，不回显值）。存好后卡片提示变为「调用前会自动刷新，无需
  处理」，签到、余额、令牌调用前 120 秒自动换新并写回 vault。
- **刷新令牌保存如实反馈**：面板以 Service 返回的 `token.refreshable` 为准，
  没有可用访问令牌时明确提示「刷新令牌未保存」，不再显示一句笼统的成功。

验收：`bun test` **182 pass / 0 fail**（18 个文件，824 断言），`bun run build` 通过，
`scripts/e2e/run-e2e.mjs` **15/15 PASS + 1 skipped**（隔离实例 14391）；
`14391` 上以真实粘贴的 cURL 跑通「识别 → 建站 → Bearer 面板 → 导入 →
脱敏令牌列表 → 余额 → `dryRun`」闭环，全程未发真实签到；
真实 `4391` 站点在用户明确确认后完成一次 `http_auto` 签到（`签到成功`，连续 1 天），
并以真实浏览器验证「自动刷新」面板：渲染、保存、清空输入框、不回显值。

## v3.4（2026-11-30）

用真实浏览器（`ego-browser`）把「导入站点 → 凭据 → 余额/令牌 → 签到 → 删除」
整条链路跑了一遍，修掉跑通过程中暴露的前后端割裂；随后在真实已登录站点上
只读观察，加入适配器层与 Bearer JWT 支持。

- **E2E 实例可禁用补签**：`src/service/standalone.ts` 支持
  `MAGPIE_WELFARE_HUB_NO_CATCHUP=1`，向 `createApp` 传 `startCatchup: false`，
  测试实例不会在启动 50ms 后触发补签，隔离测试不会误动签到记录。
- **无效 Origin 不再白跑一次请求**：向导与编辑弹窗在提交前调用
  `page/origin-rule.js` 检查（https 任意；http 仅回环），直接把提示打在字段旁，
  不再发出注定 400 `invalid_origin` 的请求。该规则由 `bun test` 与 Service 的
  `normalizeOrigin` 双向对照，不会各自漂移。
- **预检失败的原因不再被覆盖**：编辑站点切 `http_auto` 而 dryRun 不通过时，
  旧实现先弹「预检未通过」再弹「站点已更新」，用户只看到后者。现在合并成一条
  toast，明确说明已保留手动链接及原因。
- **可回归的浏览器脚本**：`scripts/e2e/`（16 个用例）覆盖首屏、识别、建站、
  粘贴 cURL、令牌文案、余额、打卡、模型目录、编辑、删除确认、主题、连点保护、
  设置保存与 Service 重启自愈；脱敏在页内完成，不读粘贴框、不截凭据弹窗。
  重启自愈由 `run-reconnect.mjs` 真实执行：从 `netstat` 取 14391 的 PID，
  校验命令行是 `standalone.ts`、数据目录名含 `wh-e2e-` 才 `taskkill /F`，
  再用同一数据目录拉起，全程拒绝 4391。
- **适配器层**：`src/service/adapters/` 把余额、令牌、签到、刷新、请求头按站点类型
  收口，只内置**已实测验证**的两类：`new-api`（原契约不变）与 `xingchiapi`。
  `one-api` / `veloera` / `sub2api` / `custom` 只保留注册空位，复用 New-API 契约，
  不凭记忆编造路径。每个已验证适配器都带脱敏 fixture（`tests/fixtures/xingchiapi/`），
  由 `tests/adapters.test.ts` 直接断言。
- **xingchiapi（Bearer JWT）**：在真实已登录站点上只读观察后确认——`Authorization:
  Bearer` 的 HS256 JWT（`localStorage.auth_token`，有效期正好 24h），信封
  `{code,message,data}`，`data.balance` 已是美元；`/api/v1/auth/me` 读余额、
  `/api/v1/keys` 读令牌（服务端返回明文 `sk-`，适配器内脱敏后才离开）、
  `POST /api/v1/user/checkin` 签到（重复返回 `CHECKIN_ALREADY_CLAIMED`，记成功）、
  `GET /api/v1/user/checkin` 读签到状态、`POST /api/v1/auth/refresh` 刷新。
  所有路径均由页面自身 XHR 被动观察得到，未主动请求上游。
- **Bearer 站点直接提示粘贴 cURL**：登录浮层对 Bearer 站点不再显示读不到的 Cookie
  捕获块，改为「该站使用 Bearer 令牌登录，请粘贴 cURL」；粘贴导入后立即并发读
  余额与令牌，失败分开说明，不再停在「读取中…」。
- **令牌有效期按签发时长判断**：旧实现用**剩余**时间判「有效期较短」，导致
  正好 24h 的令牌一导入就永远提示「不适合 http_auto」。改为按 `exp - iat`
  计算签发时长（`shortLived`），另加 `expiringSoon`（长效令牌最后一天，只提醒
  重新登录、不标红），已过期且无刷新路径记 `needs_relogin`，遇 401 不自动重试。

验收：`bun test` **179 pass / 0 fail**（18 个文件），`bun run build` 通过，
`scripts/e2e/run-e2e.mjs` **16/16 PASS**（隔离实例 14391）；
`14391` 上以真实粘贴的 cURL 跑通「识别 → 建站 → Bearer 面板 → 导入 →
脱敏令牌列表 → 余额 → `dryRun`」闭环，全程未发真实签到。

## v3.3.1（2026-11-30）

在 v3.3 的基础上补齐「宿主重启后 Service 消失」与「令牌列表说谎」两处遗留问题，
本次只做修复与文档同步，没有新增接口。

- **宿主重启后 Service 会自己回来**：Magpie 重启插件宿主时，新宿主常常先
  「attach」到旧宿主仍在运行的 Service 上；旧宿主随即退出，端口 4391 就没有
  任何进程监听，页面只能报「本地 Service 暂时不可达」。现在 attach 之后会启动
  看门狗（每 2 秒探 `/api/health`，连续两次失败才动手），旧 Service 消失时由
  新宿主重新绑定端口，端口仍被占用则继续重试。
- **页面自动重连**：Service 重启会让页面 nonce 作废，旧实现只能让用户手点
  「刷新」。现在页面轮询 `/api/health`，Service 恢复后自动重载外壳换取新
  nonce；15 秒内只重载一次，避免死循环。
- **令牌列表不再说谎**：没有管理凭据时显示「尚未保存该站点的管理凭据」，
  Service 重启时显示「正在重启，稍后自动刷新」，上游没有兼容令牌接口时说明
  该站点不支持（如自研网关），其他失败显示「读取失败」，不再把「读不到」
  说成「没有可显示的令牌」。
- **删除站点可用**：Magpie 桌面 WebView 里 `window.confirm` 是返回 `false` 的空操作，
  导致所有确认型操作（删除站点、关闭未保存草稿、both 部署确认）被静默取消。
  改为页面内 `<dialog>` 确认；编辑弹窗新增「删除站点」按钮；删除不存在的站点
  返回 `404 site_not_found`。

## v3.3

修复「浏览器读取 Cookie 卡死 / `Failed to fetch`」，把捕获流程拆成
「快速读凭据 + 页面并发刷新」，并让每种失败都有精确、可操作的原因。

- **服务不再被掐断**：`Bun.serve` 显式 `idleTimeout: 60`（Bun 默认 10 秒）。
- **捕获只做一次 DPAPI 读写后立即返回**：余额与令牌改由页面在成功后
  并发请求；任一失败只显示该部分的提示，不再拖垮整个捕获。
- **短宽限代替盲等**：Profile 被占锁时最多等 3 秒（每 300ms 重试），仍被占用
  立即返回 `409 browser_still_open`，页面显示「结束登录浏览器」按钮
  （`POST /api/browser/close`，只结束插件自己拉起的进程树）。
- **无重叠错误码，失败绝不覆盖已有 `mgmt`**：
  `cookie_db_unreadable` / `dpapi_failed` / `no_matching_host` /
  `v20_app_bound_encryption` / `session_cookie_not_persisted` /
  `no_credential_captured`。仅 `cf_clearance` 为 `v20`、鉴权 Cookie 为 `v10`
  时**不算失败**。
- **鉴权 Cookie 名单按站点类型**（new-api / one-api / veloera / sub2api / custom
  均以 `session` 为登录 Cookie），不再按浏览器类型猜加密方式。
- **前端不再假死**：`runAction` 增加 `onError`，失败时恢复状态文案；
  「错误码 → 状态文案 + 建议」抽成纯函数 `page/capture-errors.js`，由 `bun test` 直接断言。
- **无残留**：`wh-cookie-*` 临时目录无论成败都整体删除；登录参数补
  `--disable-background-mode`。
- **Service 重启不再表现为 `Failed to fetch`**：GET 请求在连接被拒时自动重试
  （700ms × 2），失败时给出「本地 Service 暂时不可达」的可读提示；会话令牌
  失效时提示刷新，点「刷新」会重新握手或重载页面。

## v3.2

- 拆分凭据模型：`mgmt`（管理凭据）与 `apiKey`（调用密钥），
  `version: 2` + 一次性 `vault.v1.bak` 迁移。
- 彻底移除模型探活，改为被动模型目录（只 GET `/models`）。
- 极简登录：网址自动识别站点类型与换算率；系统 Edge/Chrome 独立 Profile 登录
  （无调试端口，可过人机验证）或粘贴 `cURL` / `fetch`。
- 4 级签到：`http_auto` / `browser_assist` / `manual_link` / `none`，
  与余额、Magpie、远端同步解耦。

## v3.1

- 首个可运行的本地 Magpie 页面插件：签到、余额、令牌、模型目录、
  本机 Magpie Provider 管理与远端中转同步。
- Bun + TypeScript，零第三方依赖；DPAPI `vault.bin`；
  `welfare-nonce` → `/api/session` → `X-Plugin-Token` 鉴权与严格 CSP。
