# 交付报告 · magpie-welfare-hub

日期：2026-11-29
宿主：Windows 11 Home China，Magpie `0.1.5085`

## 1. 环境探测结论

| 项目 | 实测 |
| --- | --- |
| `magpie --version` | `magpie 0.1.5085` |
| CLI 位置 | `C:\Users\wy\AppData\Local\Programs\magpie\magpie.exe` |
| 用户配置 | `C:\Users\wy\.config\magpie\` |
| 插件包根 | `C:\Users\wy\.config\magpie\plugins\` |
| 内置 Bun | `%USERPROFILE%\.cache\magpie\bun\1.4.5\magpie-bun.exe`（另存 1.4.4） |
| Edge | `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe` · `158.0.4370.45` |
| Chrome | `C:\Program Files\Google\Chrome\Application\chrome.exe` · `158.0.8127.89` |
| PATH bun | 无 |
| 真实页面插件样例 | `@magpie-community/page-fingerprint@0.2.3` |
| `magpie providers` | 表格：名称 / 类型 / id / host / 状态 / 脱敏 Key / models |
| `magpie provider add` | `<preset> <key>` 或 `<name> k=v…`；k 含 `url, anthropic, responses, gemini, key, models, id, name, header.X-Foo, …` |

CLI 原始输出已脱敏保存在 `tests/fixtures/`。

### 页面启动与主题

- 启动页 `await window.magpie.ready`，读取 `window.magpie.service`，把
  `theme=dark|light`、`lang`、`uiOrigin` 写入 Service URL；
- `page/index.html` 必须加载 `_magpie/bridge.js` + 外部 `page/boot.js`；
  **内联脚本会被 Magpie CSP 拦截**；
- 独立浏览器访问时以 `prefers-color-scheme` 兜底；
- `magpie.permissions` 是页面读取宿主数据的白名单，本插件固定 `[]`。

### Bun 动态寻址

1. `MAGPIE_BUN`；
2. `%USERPROFILE%\.cache\magpie\bun\<version>\magpie-bun.exe`，版本号按
   `[version]` 数值降序；
3. `%LOCALAPPDATA%\Programs\magpie` 递归找 `bun.exe` / `magpie-bun.exe`；
4. PATH `bun`；
5. 全失败 → 写 `checkin-task.log`，退出码 2。

## 2. v2 交付内容（阶段一：后端与安全底座）

```
src/shared/types.ts              v2 模型：mgmt/apiKey、4 种签到、Catalog
src/shared/vault.ts              DPAPI v2 + v1 一次性迁移 + vault.v1.bak
src/shared/settings.ts           签到/CLI 超时、浏览器路径、远端中转；移除探活限流
src/shared/paths.ts              catalog.json、vault.v1.bak、browser-profile
src/shared/validate.ts           4 种签到模式、manual_only -> manual_link
src/service/catalog.ts           被动模型目录 + 远端资格；替代 probe.ts
src/service/checkin.ts           4 模式、mgmt/apiKey 双凭据、按需取单 Key
src/service/balance.ts           mgmt 优先的余额与今日变动
src/service/store.ts             v2 凭据 CRUD、迁移清理、模板导入
src/service/discover.ts          被动 /api/status 站点识别 + SSRF 校验
src/service/curl.ts              bash/cmd/fetch 凭据解析（静态警告）
src/service/browser_login.ts           Edge/Chrome 独立 Profile + Profile Cookie 解密
src/service/app.ts               v2 路由、CORS、鉴权、迁移/污染警告
src/cli/checkin.ts               v1 只读退出、http_auto only、mgmt/apiKey
page/*                           阶段二重写：两步添加 / 凭据 / 令牌 / 日志 / 双主题
dist/plugin.js                   v2 后端 + 新页面已构建
```

**已彻底移除探活**：`probe.ts`、`tests/probe.test.ts`、`probeSite`、
`buildProbeRequest`、`enforceRateLimit`、`POST /api/sites/:id/probe`、任何
chat/completion 请求。目录只读 `/models`、`/v1/models`、Gemini `/v1beta/models`。

### v1 → v2 凭据迁移

- `vault.bin` 结构升级为 `{ version: 2, sites: { [id]: { mgmt?, apiKey? } } }`；
- Service 首次读取时在文件锁内重读并迁移，原始密文复制到 `vault.v1.bak`
  （已存在则不覆盖）；
- `sk-` 前缀归 `apiKey`，其余归 `mgmt.accessToken`；
- 只有 mgmt 凭据、又配置了远端部署的站点会写警告，且远端同步一律拒绝；
- 独立 CLI 以 `migrate: false` 打开 vault：遇 v1 只读退出，码 3，不写 vault、
  不建备份。

### 四种签到

| 模式 | 入口 | 状态 | 网络 |
| --- | --- | --- | --- |
| `http_auto` | `/checkin` dryRun=false | `ok` | POST 签到接口 |
| `browser_assist` | `/checkin/assist` + `/confirm` | `manual` | 只读 `/api/user/self` |
| `manual_link` | `/manual-checkin` | `manual` | 无 |
| `none` | — | — | — |

`http_auto` 创建被拒；必须先用 `manual_link` 完成同日 dryRun 再 PATCH 切换。
`ok`/`manual` 都累计 streak；同日重复幂等；签到与余额、Magpie、远端同步解耦。

### 浏览器与 cURL 登录

- 只使用系统 Edge/Chrome 的独立 Profile，**不启用任何调试端口**；
- 捕获在窗口关闭后读取 `<profile>/Default/Network/Cookies`：复制 SQLite →
  `Local State` 的 DPAPI 密钥 → AES-256-GCM 解密 `v10` → 去掉
  `SHA-256(host_key)` 前缀 → 按站点 host 过滤；
- Profile 仍被占锁时给 3 秒宽限（每 300ms 重试），仍占用返回
  `409 browser_still_open`；页面显示「结束登录浏览器」（只结束插件进程树）；
- 失败分类无重叠且绝不覆盖已有 `mgmt`：`cookie_db_unreadable` /
  `dpapi_failed` / `no_matching_host` / `v20_app_bound_encryption` /
  `session_cookie_not_persisted` / `no_credential_captured`；
- 登录参数含 `--disable-background-mode`；临时目录始终整体删除；
- 关闭用 `taskkill /PID`（不带 `/F`），等待 5 秒落盘再 kill；
- Profile 被占用返回 409，提示关闭专用窗口；
- 外链只允许 https 公网，后端 `explorer.exe` 打开；
- cURL 支持 bash、Windows cmd `^` 续行与 `fetch(...)`，警告文本不含输入内容。

**为什么去掉调试端口**：实测（Edge/Chrome 158，2026-11-30）只要带
`--remote-debugging-port` 或 `--remote-debugging-pipe`，页面
`navigator.webdriver` 就是 `true`；不带调试端点时为 `false`。Cloudflare
Turnstile 据此判定自动化并显示「验证失败」，所以登录窗口必须是普通窗口。

## 3. 自动化验收

命令：

```powershell
& "$env:USERPROFILE\.cache\magpie\bun\1.4.5\magpie-bun.exe" run test
```

`run test` 即 `bun test --timeout=20000`：默认 5s 单测超时在 19 个文件并行时会
误杀偶发变慢的 DPAPI / 网络用例（曾一次出现 5～7 个假失败，单独重跑全部通过）。
提高单测预算后结果稳定。

真实输出（2026-12-01，v3.6.0，`bun run check`）：

```
201 pass
0 fail
951 expect() calls
Ran 201 tests across 19 files. [162.44s]
$ bun scripts/build.ts
built dist/plugin.js (1 output)
```

v3.5.0 时为 182 pass / 824 expect（18 个文件）；新增的 19 个用例在
`tests/extension.test.ts`。

| v2 验收项 | 覆盖位置 |
| --- | --- |
| v1→v2 迁移一次、`vault.v1.bak` 为原密文、`sk-` 拆分 | `tests/vault.test.ts` |
| `migrate:false` 遇 v1 抛错且零写入 | `tests/vault.test.ts`、`tests/cli.test.ts` |
| CLI 遇 v1 退出码 3、不迁移、不泄密 | `tests/cli.test.ts` |
| mgmt/apiKey 分离；余额使用 Cookie/New-Api-User | `tests/balance-tokens.test.ts` |
| 模型目录只 GET `/models`，从不发 chat | `tests/catalog.test.ts` |
| `probes.json` → `catalog.json` 一次性迁移 | `tests/catalog.test.ts` |
| 远端资格：API Key + 非空目录 + 余额 > 0 | `tests/catalog.test.ts` |
| `http_auto` 门禁与 dryRun | `tests/checkin.test.ts` |
| `manual_link` 拒绝 HTTP 签到，人工打卡记 `manual` | `tests/checkin.test.ts` |
| `browser_assist` 确认只读 `/api/user/self` | `tests/checkin.test.ts` |
| 401 标记 `needs_relogin`，更新凭据后清除 | `tests/checkin.test.ts` |
| 按需单 Key、列表脱敏、日志无明文 | `tests/balance-tokens.test.ts` |
| cURL 三种格式解析、警告不含输入 | `tests/curl.test.ts` |
| 被动站点识别、私网/纯 http 拒绝、零凭据 | `tests/discover.test.ts` |
| 发现前 DNS 解析、任一私网答案拒绝、IPv4-mapped IPv6 / `localhost.` 拒绝 | `tests/discover.test.ts` |
| cURL origin 与站点不一致时 400，且不写入任何凭据 | `tests/balance-tokens.test.ts` |
| 登录窗口不带调试端点；`webdriver` 实测 false（Edge/Chrome 158） | 手工探针 + `tests/browser-login.test.ts` |
| 关闭后的 Profile 解密 v10 Cookie（DPAPI 密钥 + AES-GCM + host 哈希前缀） | `tests/browser-login.test.ts` |
| 窗口未关 / 无 Cookie 库时返回 409，不伪造凭据 | `tests/browser-login.test.ts` |
| 人工打卡/浏览器确认不解锁 http_auto；同日 dryRun 成功后 `dryOk` 才解锁 | `tests/checkin.test.ts` |
| Host 传入端口 0 时回退固定 4391 | `tests/unit.test.ts` |
| 浏览器路径探测、Profile 锁探测、`BROWSER_LOGIN_STUB` | `tests/browser-login.test.ts` |
| 真实占用 `lockfile` 返回 409「请先关闭插件浏览器窗口」 | `tests/browser-login.test.ts` |
| `BROWSER_LOGIN_STUB` 不启动真实浏览器、不开放调试端口 | `tests/browser-login.test.ts` |
| `browser_assist` 自动确认记 `ok`，无法确认记 `manual` | `tests/checkin.test.ts` |
| `unauthenticated` / `needs_relogin` / `apikey_invalid` 分流 | `src/service/store.ts` + 测试 |
| `/api/auth/parse-curl` 写入 mgmt/apiKey、响应不含明文 | `tests/balance-tokens.test.ts` |
| 远端同步按 API Key、非 https/私网/无目录拒绝 | `tests/remote.test.ts` |
| 只有 mgmt 的站点绝不推送远端 | `tests/remote.test.ts` |
| 迁移报告列出潜在远端污染站点 | `tests/vault.test.ts` |
| `/api/sites/:id/probe` 返回 404 | `tests/http-security.test.ts` |
| 模板导入 `manual_only`→`manual_link`、不覆盖 | `tests/sync-magpie.test.ts` |
| nonce/session、Host/Origin、CORS、无 Cookie | `tests/http-security.test.ts` |
| 页面 shell 注入一次性 nonce、CSP、外部 JS/CSS | `tests/http-security.test.ts` |
| 浅青白 / 青曜深色双色板、无 CDN | `tests/http-security.test.ts` |
| 页面只用相对路径握手；外链只经 Service `/open`，无 `window.open` | `tests/http-security.test.ts` |
| 页面无 `innerHTML`、无探活接口、无 localStorage/Cookie | `tests/http-security.test.ts` + 人工 grep |
| UTC+8 幂等、断签归 1、并发锁只签一次 | `tests/checkin.test.ts`、`tests/unit.test.ts` |

测试只使用本机随机端口 Mock 上游/远端，**没有访问任何真实公益站**。

阶段二重写了页面，`tests/http-security.test.ts` 的 shell 断言随之更新：
色板改为浅青白 `#e9f6f5` / 青曜 `#04171a` 等实际变量；外链不再由页面
`window.open`，而是 `POST /api/sites/:id/open` 交给服务端打开，因此断言改为
“页面不含 `window.open` / `target="_blank"`，且确实调用 `/open`”。

## 4. 共享 host vs 独立进程

保持**共享 Bun host**：`server()` 在 Magpie 的 Bun 进程里 `Bun.serve`，所有
I/O 异步且有超时；签到脱离 host 的场景由 `src/cli/checkin.ts` + 计划任务覆盖。

若改为独立进程，需要自己处理 Job Object 生命周期、端口占用、host 与 Service
的 token/健康握手；当前不采用。

## 5. 挂载验收状态

**2026-11-29 已执行（用户确认后）**：

- `magpie plugin add "C:\Users\wy\Desktop\scripts\mgpie-TokenHub"` 成功；
- Magpie host 自动拉起 Service，监听 `127.0.0.1:4391`；
- 启动页改为官方结构，页面与 API 使用相对路径，适配 `magpie web` 代理；
- 桌面与 `magpie web` 均显示“已连接”，UTC+8 日期正确，双主题正常；
- 已注册计划任务 `MagpieWelfareHubCheckin`（每天 08:05），手动触发
  `LastTaskResult=0`。

当前台账为 0 个站点，**没有对任何真实公益站执行签到**。因此本机潜在远端
污染站点清单为空；真实数据目录已存在一次性 `vault.v1.bak`（迁移备份），
未发现 `sites.json`。

### 阶段二页面验收（2026-11-30）

用**独立 Service + 临时数据目录**（`MAGPIE_WELFARE_HUB_DATA_DIR` 指向
`%LOCALAPPDATA%\Temp\wh-smoke-*`，端口 4491）做浏览器实测，结束后已删除临时
目录，**没有使用真实台账、没有访问任何真实公益站**。

| 验收项 | 结果 |
| --- | --- |
| 首页加载、`magpie` 握手、UTC+8 日期 | 正常，“已连接”，2026-11-30 周一 |
| 浅色 / 深色切换 | 两套色板均正常，切换不写任何浏览器存储 |
| 三个标签页（公益站 / 设置 / 日志） | 正常，无内联事件 |
| 设置默认值、环境行（Bun 1.4.5 / 数据目录） | 正常 |
| 两步添加：识别失败回填 Origin、警告、高级参数 | 正常 |
| 草稿创建 → 第二步凭据 / 令牌 / 最终保存 | 正常，落账 1 个站点 |
| 编辑、凭据、令牌对话框 | 正常渲染，无 JS 异常 |
| 手机宽度 390px | 概览、站点卡、对话框单列正常；摘要已换行 |
| 控制台 | 仅预期内的 400/409 资源日志（私网识别被拒、无凭据取令牌），无 JS 错误 |
| 浏览器存储 / Cookie | `localStorage`、`sessionStorage`、`document.cookie` 均为空 |
| 页面脚本 | 只有 `/assets/app.js`，无内联脚本/样式 |

页面把模型目录的“从未拉取”显示为“未拉取”，只有真正失败才显示“异常”。

### 阶段 2A：真实站点只读闭环（2026-11-30，14391 隔离实例）

在隔离实例（端口 14391，数据目录 `wh-e2e-*`，`MAGPIE_WELFARE_HUB_NO_CATCHUP=1`）
上，由**用户本人**在自己浏览器的 DevTools 里复制 cURL 并粘贴进页面，Agent 只做
观察。**没有读取粘贴框明文、没有对任何站点发送真实签到。**

| 步骤 | 结果 |
| --- | --- |
| 识别 | 站点 `xingchiapi`，`/api/status` 404 → `/setup/status` 命中 |
| 建站草稿 → 凭据面板 | 识别为 Bearer 站点，直接提示粘贴 cURL，不再显示读不到 Cookie 的捕获块 |
| 粘贴导入 | 「访问令牌 已识别 / Cookie 未识别 / 适配器 Bearer JWT（/api/v1）」，导入后自动读余额与令牌 |
| 令牌列表 | 脱敏（`sk-76…41f6`），显示剩余 0 · 已用 9.098 |
| 余额 | `$13385.0`（与站点页面自身渲染的美元余额一致，确认 `data.balance` 是 USD） |
| `dryRun` | 200，`message: "dryRun 成功（仅请求 /api/v1/auth/me，未调用签到接口）"` |
| 卡片提示 | 24h 令牌如实标注「有效期较短，不适合 http_auto；建议 browser_assist 或 manual_link」 |

适配器路径不是凭记忆写的：全部由页面自身发出的 XHR 被动观察得到（13 个
`/api/v1/*` GET 均为 200），Agent 未主动向上游发任何请求。脱敏在页内
`evaluate` 中就地完成，只回传方法、路径、状态码、字段名与类型。

### 阶段 2A 续：真实站点签到与 24h 令牌续期（2026-11-30，真实 4391）

用户明确确认后，在真实 `4391` 台账上执行了一次真实签到：

| 步骤 | 结果 |
| --- | --- |
| 站点类型 | 用户本人改为 `xingchiapi`；旧 cURL 凭据本身有效 |
| 模式 | `PATCH` 改为 `http_auto`，`checkinPath` → `/api/v1/user/checkin` |
| 真实签到 | `POST /api/v1/user/checkin` 200，`签到成功`，`streak: 1`，`idempotent: false` |
| 页面 | 「今日签到 已签到 连续 1 天」；`1 今日已签 / 0 今日失败 / 1 HTTP 自动` |
| 自动刷新 | 新增「自动刷新」面板；真实浏览器验证渲染、保存、清空输入、不回显 |

24h 令牌不需要「自动登录」：站点同时下发长效 `refresh_token`，适配器的
`POST /api/v1/auth/refresh` 已实测，`freshCredential()` 在每次余额/令牌/dryRun/
签到前检查 `exp`，剩余 ≤ 120 秒即刷新并写回 vault。此前缺的只是把
`refresh_token` 存进 vault 的入口——现在 Bearer 站点面板有独立输入框，粘贴的
cURL / localStorage 片段里的 `refresh_token` / `refreshToken` / `auth_token`
也会被解析（仅 Bearer 站点落库，响应只回传 `hasRefreshToken`）。

### 阶段 2B：MV3 伴侣扩展（2026-12-01）

**ego 能否加载解压扩展**：不能。ego lite 是 Chromium 内核但未提供
`--load-extension` 入口，Agent 无法在自动化浏览器里安装解压扩展，因此真实点击
链路（弹窗按钮 → `chrome.permissions.request` → 采集）只能由用户在 Edge 里
手工完成；Agent 负责验证后端接收、校验与持久化。

| 步骤 | 结果 |
| --- | --- |
| 扩展 ID | `manifest.json` 公开 `key` 的 SHA-256 → `edihnbmjiejijiaggocockknmgnkhmoo`，与 `id.txt` 一致 |
| 预检 | 扩展 Origin 的 `OPTIONS /api/extension/capture` → 204，`Access-Control-Allow-Origin` / `-Headers` 正确 |
| 配对码 | `POST /api/extension/pair-code`（页面令牌）→ 6 位数字，5 分钟 TTL，内存态 |
| 配对 | 扩展 Origin + 配对码 → 明文令牌（仅此一次），vault 存 SHA-256；`allowedOrigin` 固化 |
| 采集 | 未知站点 `xingchiapi` → 草稿 `deployTarget: local_only`、`checkinMode: manual_link`；外部域 Cookie 剔除；JWT + `refresh_token` + `user_id` 入库 |
| 状态 / 吊销 | `GET /api/extension/status` 显示固定 Origin 与令牌数；吊销后同令牌 401 `unknown` |
| 拒绝路径 | 非扩展 Origin → 403 `origin_not_allowed` 且配对码仍有效；错误 Origin 携带旧令牌 → 401；页面令牌不能调数据路由 |

安全修复：`normalizeV2()` 每次读盘会丢弃 `extensionTokens`（静默解除配对），
已在迁移层保留；配对码改为「先校验 Origin 再消费」，拒绝的 Origin 不能烧掉
用户配对码；错误猜测上限 8 次；`/api/extension/*` 拆成两组鉴权，页面辅助路由
（pair-code/status/revoke/pin）继续要求 `X-Plugin-Token`。

**真机复验（2026-12-01，Edge `158.0.4370.45`，临时配置）**：用
`--load-extension` 拉起一个独立 Edge 配置，确认扩展加载为固定 ID、Service Worker
就绪；在 `chrome-extension://<id>/popup.html` 中 `fetch('/api/health')` 返回 200，
弹窗 → Service Worker → Service 的配对路径返回真实的 `pair_code_expired`（401），
说明扩展代码路径可到达本机 Service。干净配置下未能复现「连不上本地 Service」，
追加了「测试连接」按钮、`127.0.0.1`/`localhost` 回退与首条消息重试（v3.6.1），
让用户自己配置下的失败原因可见。

**用户侧现象**：Edge 扩展卡片已显示 3.6.1，但点开弹窗仍是旧布局（无「测试连接」）。
解压扩展的 popup 由 Edge 缓存，改文件后必须在 `edge://extensions` 点「重新加载」
才会生效；磁盘上的文件本身是新的（同一份 `extension/` 在临时配置里渲染出了新按钮）。
v3.6.2 起弹窗标题栏显示版本号（`Welfare Hub 伴侣 v3.6.2`），可直接判断加载的是
哪一版。另用 `chrome.developerPrivate.getExtensionsInfo` 读取了 Edge 自己的扩展
信息：`state: ENABLED`，`manifestErrors`/`runtimeErrors`/`installWarnings`/
`runtimeWarnings` 全为空，橙色「警告」按钮并不代表加载失败。

**未覆盖**：用户本机 Edge 配置里的真实点击链路（需用户手工执行）；扩展未上架
商店，也不申请 `tabs` 权限，只能采集当前激活标签页。

### 正式挂载更新

1. `& $bun run build`（已生成 `dist/plugin.js`）；
2. `magpie plugin update` 并重启 Magpie；
3. 首次启动观察 `logs.jsonl` 的 `vault.migrate` / `remote.pollution` 警告；
4. 桌面窗口与 `magpie web` 各打开一次页面确认连接。

**若页面显示“127.0.0.1 拒绝连接”**：说明宿主启动时曾附着到另一个
4391 Service，而该进程随后退出。关闭 Magpie 再打开，或结束
`magpie-bun.exe` 插件宿主进程让 Magpie 重新拉起即可；新版 `server()` 在宿主
传入 `port: 0` 时会回退到固定 4391，并重新监听。

## 6. 已知限制与风险

1. **前端已重写，但未对真实站点做端到端验证**：浏览器登录、cURL 导入、
   真实签到均在 Mock / 页面级验证，未连接任何真实公益站。首次接入真实站点时
   请先用 `manual_link` + dryRun 观察 `logs.jsonl`。
2. **`provider add` 的 Key 只能走 argv**：Magpie 0.1.5085 不支持 stdin；日志
   只记录脱敏命令。
3. **浏览器登录窗口是普通窗口**：不带任何调试端点（否则 Turnstile 判定
   自动化）。代价是 Cookie 只能在窗口关闭后从 Profile 落盘文件读取，且
   登录会话 Cookie（无过期时间）不会落盘；此类站点需改用 cURL 粘贴。
   Profile 独立，不读取用户日常浏览器数据。
4. **DNS rebinding 残余窗口**：发现流程现在会先解析主机，任一答案命中
   回环/私网/链路本地即拒绝，并拒绝 IPv4-mapped/compatible IPv6 字面量；
   重定向不跟随。但 Bun `fetch` 无法把连接固定到已校验的 IP，校验与请求之间
   仍存在极小的 rebinding 窗口；远端同步仍只做字面校验。
5. **未引入 `tsc`**：零第三方依赖，`bun run test`（`--timeout=20000`）+ `bun run build` 作为门禁；
   Bun 转译不做类型检查。
6. **真实站点签到**：`new-api` 默认 `/api/user/sign_in`，`xingchiapi` 为
   `/api/v1/user/checkin`，可按站点覆盖；遇到 JS 挑战必须改用 `browser_assist`
   或 `manual_link`。`xingchiapi` 已在真实站点签到成功（2026-11-30）。
7. **24h 令牌依赖 `refresh_token`**：只有把站点 `localStorage` 里的
   `refresh_token` 存进 vault 才会自动续期；不存则令牌过期后仍需重新粘贴 cURL。
8. **伴侣扩展只采集当前标签页**：不申请 `tabs` 权限、不读取其他标签页，站点域名
   需用户逐次授权；未知站点永远只生成草稿，必须回到插件页手动选择 `deployTarget`。
   扩展未上架商店，需以「加载解压缩的扩展」方式安装。

## 7. 常用命令

```powershell
$bun = "$env:USERPROFILE\.cache\magpie\bun\1.4.5\magpie-bun.exe"

& $bun run test   # 包了一层 --timeout=20000，避免并行时 5s 默认超时误报
& $bun run build
& $bun src/service/standalone.ts
& $bun src/cli/checkin.ts --dry-run

powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\register-checkin-task.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\register-checkin-task.ps1 -Unregister

magpie plugin add "C:\Users\wy\Desktop\scripts\mgpie-TokenHub"
magpie plugin list
magpie plugin update
magpie plugin rm magpie-welfare-hub
```

## 8. 降级与回滚步骤

升级前先完整复制数据目录：

```powershell
Copy-Item "$env:APPDATA\magpie-welfare-hub" "$env:APPDATA\magpie-welfare-hub.backup-v2" -Recurse
```

回滚到 v1（`9ce1784`）：

1. 关闭 Magpie 或停用插件：`magpie plugin off magpie-welfare-hub`；
2. 确认没有 Service 进程占用 `4391`；
3. 恢复代码：`git checkout 9ce1784 -- .`，然后 `& $bun run build`；
4. 恢复 v1 凭据（仅当 `vault.v1.bak` 存在且需要旧版可读）：
   `Copy-Item "$env:APPDATA\magpie-welfare-hub\vault.v1.bak" "$env:APPDATA\magpie-welfare-hub\vault.bin" -Force`；
   若没有 `vault.v1.bak`，不要伪造，保留 v2 数据并直接用数据目录备份恢复；
5. 恢复升级前的 `sites.json` / `checkins.json`（v1 不认识 `manual_link`，
   需要一并回滚台账，不能只回滚 vault）；
6. `magpie plugin update` 后重启 Magpie；
7. 可选删除 `catalog.json` 与 `browser-profile/`，它们不影响 v1 启动。

**不要**在回滚期间运行计划任务；先确认插件已停用。回滚后旧版会重新出现
“测活”按钮，但不会自动访问站点。
