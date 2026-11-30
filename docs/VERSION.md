# 版本介绍 · magpie-welfare-hub

本文件只记录各版本做了什么，不包含任何执行提示词。

## v3.3.1（当前，2026-11-30）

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

验收：`bun test` **146 pass / 0 fail**（15 个文件），`bun run build` 通过。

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
