# 本地 Magpie 公益站签到与管理插件 Agent 群执行提示词（v3.1 · 最终可执行版）

> **目标**：在本地 Windows PC 开发 [yetone/magpie](https://github.com/yetone/magpie) 本地插件 `magpie-welfare-hub`，集中负责公益站签到、余额与额度查询、API/模型测活、本地 Magpie 一键添加/剔除，以及一键同步健康渠道到远端常驻中转站 `transfer-station`。
> **技术栈（已锁定）**：**Bun + TypeScript，零第三方 npm 依赖**，不套 Python 子进程。
> **使用方式**：在插件仓库根目录交给编程 Agent，严格按「阶段一 → 人工确认 → 阶段二」执行，总计不超过 4 个 Agent（若工具并发不稳可降为 1 主控 + 2 子 Agent）。

## 一、Agent 编排（1 主控 + 3 子 Agent，按目录互斥）

主控在派发任何子 Agent 前，必须先写好 `contracts/api.md`，并将远端 `transfer-station` 定稿的 `contracts/api.md` 复制到本仓库 `contracts/remote.md`（若远端尚未定稿则先按本文第三、6 节写入 `contracts/remote.md` 待阶段一后对账）。所有子 Agent 只认 `contracts/` 为唯一接口契约，发现不足时向主控提问，不得自行扩展。

- **主控 Agent（Orchestrator，阶段一、二）**
  - 探测并记录：`magpie --version`、`magpie plugin --help`、`magpie providers`、`magpie provider`（无参数，查看自定义字段）、`magpie provider --help`（两种都执行，哪条有输出就存哪条）。
  - 探测 Windows 上 Magpie 的真实配置目录与插件目录（不假设 `~/.config/magpie/`）。
  - 探测 Magpie 自带 `bun.exe` 的安装目录规律与 PATH 里是否另有 `bun`；把探测逻辑写入 `contracts/api.md`。
  - 阅读本机版本对应的 `docs/subsystems/plugin-runtime.md`（以及 `docs/plugins`）和官方插件 `@magpie-community/page-chat`，确认 `package.json` 中 `magpie.page {title, file, icon}`、`magpie.page.service {port, option}`、`magpie.permissions` 的真实写法、当前版本 sandbox 策略，以及 **`@magpie-community/page-chat` 跟随 Magpie 主题切换的信号来源（URL 参数 / `postMessage` / `prefers-color-scheme`）**，写入 `contracts/api.md`。禁止凭空猜测 manifest 字段。
  - 编写 `contracts/api.md` 与 `contracts/remote.md`；把控阶段门禁与最终验收。
- **子 Agent A · 签到与测活引擎（独占 `src/service/`、`src/cli/` 与 `scripts/`，阶段一）**
  - 站点台账 CRUD 与 `checkin.template.json` 导入。
  - 余额拉取与 `/api/token/` 脱敏。
  - UTC+8 启动即补签、手动纯 HTTP 签到、人工打卡。
  - 按协议区分且带频率上限的模型测活。
  - `%APPDATA%` + `icacls` + DPAPI 凭据库。
  - 独立补签入口 `src/cli/checkin.ts`，动态寻址包装脚本 `scripts/run-checkin.ps1`，以及可选注册脚本 `scripts/register-checkin-task.ps1`。
- **子 Agent B · Magpie 与远端同步（独占 `src/sync/`，阶段一）**
  - 封装本机 Magpie CLI，子命令以主控实测为准（参考：`magpie providers`、`magpie provider add <name> k=v...`、`magpie provider key|models|test|rm <id>`）。
  - 支持 `MAGPIE_CLI_STUB=1` 桩模式，桩的参数校验以主控保存的真实 help 输出夹具为准。
  - 实现 SSH 隧道管理和远端 `transfer-station` 同步客户端（严格对齐 `contracts/remote.md`）。
- **子 Agent C · 页面与测试（独占 `page/` 与 `tests/`，阶段一在 A/B 完成后开始，另参与阶段二）**
  - 阶段一：编写并运行 `bun test` + 本地随机端口 Mock 上游的全链路自检，严禁访问真实公益站。
  - 阶段二：开发兼容桌面端与 `magpie web` 双模式的静态 `page/`，并完成本机 Magpie 安装验收。

## 二、Magpie 插件架构硬性规范（以本机源码/文档为准）

1. **双模式页面（照抄 `@magpie-community/page-chat`）**：在 `package.json` 声明 `magpie.page.service`。`magpie web`（浏览器访问）会拿到代理地址 `window.magpie.service`，桌面窗口拿不到。页面逻辑：有 `window.magpie.service` 就用它，并以相对地址请求 `api/...`；没有就按 `page-chat` 的做法，把 frame 导航到本机 `http://127.0.0.1:<port>`。另保留独立浏览器访问兜底（带本地 token）。
2. **鉴权不用 Cookie 与防 Referer 泄露**：经代理时 Magpie 会去掉 `Cookie`、丢弃 `Set-Cookie`，且只接受 `Origin: null` 或不带 `Origin`。本地 Service 只用请求头 `X-Plugin-Token` 或路径 token 鉴权；Service 响应头必须包含 **`Referrer-Policy: no-referrer`**（防路径 token 经 Referer 泄露）且 CSP 放行 `'self'`。Service 只监听 `127.0.0.1`，并校验 `Host` 头为 `127.0.0.1` 或 `localhost`。
3. **共享 Bun 进程加固**：Magpie 把所有插件加载到同一个 Bun host 进程里：
   - 所有网络、文件和子进程调用都用异步方式，并设超时（网络 15 秒、CLI 30 秒）；
   - 所有定时任务和请求处理都包在顶层 `try/catch` 里，禁止未捕获的 Promise 拒绝；
   - 禁止同步阻塞调用（`readFileSync` 循环、`spawnSync`）；
   - **凭据按操作作用域解密**：每次批量操作或单次 API 请求周期内只解密 `vault.bin` 一次，操作结束即释放局部引用，不长期驻留模块级全局变量（兼顾安全与 PowerShell DPAPI 调用开销）；
   - 主控在阶段一汇报中说明：如果改为独立 `bun` 进程跑 Service、插件只负责页面，是否可行，代价是什么。
4. **补签不依赖 host 存活（且抗 Magpie 升级路径变动）**：Bun host 只在有调用或页面加载时启动，页面闲置 10 分钟会释放 frame。因此：
   - **启动即补签**：host 每次启动立即检查当日（UTC+8，按 `+08:00` 偏移计算，不依赖系统时区）未签、且已开启 `http_auto` 的站点并执行补签；
   - **独立入口 `src/cli/checkin.ts` + 动态寻址包装脚本 `scripts/run-checkin.ps1`**：为避免 Magpie 升级后带版本号目录中的 `bun.exe` 路径失效，`scripts/register-checkin-task.ps1` 注册的 Windows 计划任务统一调用 `scripts/run-checkin.ps1`，由包装脚本在**运行时动态探测** Magpie 最新 `bun.exe`（或 PATH 中的 `bun`）；若找不到 `bun` 必须将明确错误写入 `%APPDATA%\magpie-welfare-hub\checkin-task.log`，绝不静默失败。`register-checkin-task.ps1` 同时支持 `-Unregister` 卸载；
   - host 内补签与 CLI 补签共用文件锁 `%APPDATA%\magpie-welfare-hub\checkin.lock`（拿不到锁即跳过，超过 10 分钟视为过期可接管）；
   - 每站每天（UTC+8）最多记录一次失败尝试：当天已失败过的站点，自动补签不再重试，只允许用户手动重试。

## 三、核心功能与安全规范

1. **站点台账与防多 IP 封号**：
   - 字段：`id`（`^[a-z0-9][a-z0-9_-]{1,31}$`）、`remoteId`（同正则）、`name`、`origin`、`siteType`（`new-api` / `one-api` / `veloera` / `sub2api` / `custom`）、`proto`（`openai` / `anthropic` / `gemini`）、`checkinMode`（`manual_only` / `http_auto` / `none`，**默认 `manual_only`**）、`deployTarget`（`local_only` / `remote_only` / `both`）、`quotaPerUsd`（默认 `500000`）。
   - `deployTarget` 必须由用户选择，禁止默认 `both`。选 `both` 时前端弹出二次确认：「本地 IP 与美国远端 IP 同时使用同一公益站 Key，可能触发多 IP 滥用封号」。
   - 切换到 `http_auto` 前必须先有一次当日 `dryRun` 成功，否则返回 `409` 并提示先测试。
   - 导入 `transfer-station` 的 `welfare/checkin.template.json` 时：真实站点原样导入；将 `no_daily_checkin` 伪条目展开为各站点（`checkinMode=none`）；`remoteId` 默认等于 `id` 并内置映射 `codex-relay → codexrelay`；忽略未定义字段并在导入报告列出；不覆盖已有站点，只新增。
2. **余额看板与脱敏**：
   - 调用 `/api/user/self`（按 `quotaPerUsd` 换算）与 `/api/token/` 展示剩余/已用额度、今日变动与低余额高亮。
   - `/api/token/` 可能返回完整明文 Key：入台账展示前只保留前缀和后 4 位，完整 Key 只进凭据库。
3. **纯 HTTP 签到与人工打卡**：
   - `POST /api/sites/:id/checkin` 默认 `dryRun=true`（仅请求 `/api/user/self`），仅显式 `dryRun=false` 才打签到接口；URL 仅取已保存配置（防 SSRF）。
   - 所有出站请求显式设置 `redirect: "manual"`；遇 `3xx`、`401`、`403` 或 JS 挑战（`var arg1=`、`CF_APP_WAF`、`Just a moment`）返回明确诊断并建议切回 `manual_only`，绝不自动修改配置。
   - 人工打卡按 UTC+8 计算：同日重复打卡幂等，断签一天以上连续天数归 `1`，支持备注；页面内「打开官网/加油站」外链统一加 `rel="noopener noreferrer"`。
4. **按协议区分、防烧额度的测活与 24 小时健康时间窗**：
   - 模型列表探测与远端采用同一套协议规则（不消耗额度，可自由拉取）：
     - `openai`：`GET <baseUrl>/models`（或 `/v1/models`）+ `Authorization: Bearer <key>`；
     - `anthropic`：`GET <baseUrl>/models`（或 `/v1/models`）+ `x-api-key: <key>` + `anthropic-version: 2023-06-01`；
     - `gemini`：`GET <baseUrl>/v1beta/models` + `x-goog-api-key: <key>`。
   - 最小 Token 探活必须单站手动触发，每站每小时最多 3 次（可配），超出返回 `429`。
   - **「最近测活健康」明确定义**：最近 **24 小时内**最后一次模型列表拉取或探活成功且未标记归零，才视为健康允许推送至远端。
5. **本地 Magpie 一键添删**：
   - 全部 CLI 调用使用数组参数（`Bun.spawn`），禁止 shell 拼接；Key 优先通过 stdin 传入（不支持则在汇报注明，且日志只记录脱敏命令）。
   - 实时对比 `magpie providers` 状态，只操作本插件台账里的 `id`，不碰其他 Provider。
6. **远端同步（严格对齐 `contracts/remote.md`）**：
   - 隧道：本地默认端口 `13431`（可配，避免与手动 `3431` 冲突）。同步时以数组参数拉起 `ssh -N -L 13431:127.0.0.1:3431 -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 LightsailUS`，端口就绪后发请求，完成后关闭 `ssh` 进程；若已配现有隧道地址（如 `http://127.0.0.1:3431`）则直接复用。
   - 鉴权：只用请求头 `X-Welfare-Token`，不用 `?t=`；`ui.token` 存凭据库。
   - 推送：`POST /api/channels/sync`，请求体 `{"id": remoteId, "name": string, "baseUrl": string, "apiKey": string, "proto": "openai"|"anthropic"|"gemini", "models": string[], "connect": boolean}`。只推送 `deployTarget` 为 `remote_only` 或 `both` 且满足「24 小时内最近测活健康」的站点；`baseUrl` 必须为 `https://` 且非回环/私网/链路本地地址。
   - 剔除：`DELETE /api/sites/<remoteId>`（对远端预设站点返回 `409` 时清晰提示用户仅支持断开或清 Key）。
   - 远端响应不含 `apiKey`，客户端日志不记录请求体。
7. **Windows 权限与 DPAPI**：
   - 数据目录 `%APPDATA%\magpie-welfare-hub\`，初始化时数组参数调用 `icacls` 去掉继承权限、仅授当前用户完全控制。
   - 所有敏感凭据合并 JSON 后整体用 DPAPI（`CurrentUser`）加密成 `vault.bin`（通过 `powershell.exe -NoProfile -NonInteractive -Command` 调用 `System.Security.Cryptography.ProtectedData`，明文与密文只走 stdin/stdout，绝不进命令行参数）；原子写并保留 `vault.bin.bak`。
   - 共享 `redact()` 覆盖 `sk-`、`Cookie`、`session=`、`Authorization`、`Bearer`、`New-Api-User`、`X-Welfare-Token`。
8. **配色**：`page/index.html` 完整沿用浅青白（`#eef8f7` / `#ffffff` / `#0f9e99` / `#18b7b0`）与青曜深色（`#05171a` / `#0a2428` / `#2fe3d0` / `#22c3bd`）双主题，无外链 CDN，按阶段一探测到的 `@magpie-community/page-chat` 主题信号自动跟随切换。

## 四、分阶段执行清单

### 阶段一：环境摸底 + Service 核心 + Mock 自检（完成后必须停下等待确认）

1. 主控完成全部探测（含主题跟随信号与 `bun.exe` 探测规律），保存 CLI help 夹具到 `tests/fixtures/`，输出 `contracts/api.md` 与 `contracts/remote.md`；初始化 `package.json`、`src/`、`page/`、`tests/`、`scripts/`、`.gitignore`（排除 `vault.bin*`、`*.lock`、日志及本地数据）。
2. 并行派发 A 与 B。
3. A/B 完成后派发 C：在系统临时目录起随机端口 Mock 上游与 Mock 远端网关（严禁访问真实公益站与真实远端），用环境变量指向临时数据目录（不碰真实 `%APPDATA%`），DPAPI 用真实 PowerShell 跑一次加解密往返，断言全绿后清理临时目录：
   - 余额换算、`/api/token/` 脱敏、所有日志与列表无明文凭据；
   - `dryRun` 缺省/`true` 从未打签到路径；`302` 不跟随且不泄 Cookie；`401`/JS 挑战诊断准确且不改配置；
   - 无 `dryRun` 成功记录切 `http_auto` 返回 `409`；
   - 启动即补签与 `src/cli/checkin.ts` 独立运行生效，并发文件锁只签一次，当天失败过不再自动重试；
   - UTC+8 同日幂等打卡与断签归 `1`（可注入时钟测跨日）；按协议区分 `openai`/`anthropic`/`gemini` 模型探测；模型测活第 4 次返回 `429`；24 小时健康时间窗判定准确；
   - `deployTarget` 校验、`checkin.template.json` 导入（展开伪条目与 `codex-relay → codexrelay`）；
   - 本地 Magpie 桩添删；远端 Mock 契约同步与剔除（含 `409` 处理及非 `https`/私网拒绝）；
   - 无 Cookie、带 `Origin: null` 请求可正常读写，缺 token 返回 `401`，响应包含 `Referrer-Policy: no-referrer`。
4. **阶段一门禁**：汇报 Magpie 版本/插件规范/主题信号/`bun` 探测规律、目录结构、`bun test` 真实输出、共享与独立进程对比、待实测核对项后**立即停下等待确认**。

### 阶段二：双模式页面 + 本机 Magpie 挂载验收（需阶段一确认后执行）

1. 子 Agent C 实现 `page/`（概览看板 / 公益站与余额 / 签到与日志 / 模型测活 / 本地与远端同步设置），按 `page-chat` 模式兼容 `magpie web` 与桌面端，按实测主题信号切换浅青白/青曜深色，请求头/路径 token 鉴权、CSP 放行 `'self'`、外链均带 `rel="noopener noreferrer"`、无外链 CDN；重跑阶段一测试并新增页面与主题变量断言。
2. 主控 + B/C 从本地文件夹挂载插件到本机 Magpie（不改动现有 Provider）；分别在桌面端和 `magpie web` 验证无白屏、可读取本机渠道状态并交互；重启 Magpie 验证启动即补签（仅限 `dryRun`，不对真实站点签到）。
3. **最终交付汇报**：文件清单、`bun test` 与本机挂载结果、安装/升级/卸载与计划任务启停命令、日常使用步骤。

## 红线（任何阶段不得违反）
- 不访问真实公益站执行签到；不改动现有 Magpie Provider；不提交任何凭据；不在日志、汇报或命令行参数中出现明文 Key / Cookie / Token；同一问题循环超过两次即停下汇报并请求指示。