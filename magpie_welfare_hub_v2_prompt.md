# `magpie-welfare-hub` 体验重构 Agent 群执行提示词（v3.2 · 终版）

> **适用仓库与精确起点**：`sanyue-wy/magpie-welfare-hub`（`main` 分支，最新提交 `9ce1784`）
> - 现有资产：Bun + TypeScript 零第三方依赖插件，已在 Magpie `0.1.5085` 桌面端与 `magpie web` 跑通（端口 `4391`），包含 DPAPI `vault.bin`、`welfare-nonce` → `/api/session` → `X-Plugin-Token` 鉴权、严格 CSP、Magpie CLI 联动与 `bun test`。
> - **本次精准重构目标（保留安全底座，增量演进）**：
>   1. **拆分凭据模型并安全迁移（`version: 2` + `vault.v1.bak`）**：将原先混用的单把 `siteKeys[id]` 拆为 `mgmt`（管理凭据：余额/令牌列表/签到）与 `apiKey`（调用密钥：模型目录/Magpie/远端同步）；
>   2. **彻底移除模型探活**：删除全部聊天/最小 Token 探活请求与 UI，避免触发公益站风控封号；
>   3. **极简登录 + 自动识别**：输入网址自动识别站点类型与换算率 → 系统 Edge/Chrome 独立 Profile 登录（温和 `Browser.close` 落盘 Cookie、不调 `Runtime.enable`）或粘贴 `cURL`/`fetch`（支持 `bash`/`cmd`/`fetch`）→ 自动拉取余额与脱敏令牌并按需取选中 Key；
>   4. **4 级分级签到，不搞一刀切**：`http_auto` / `browser_assist` / `manual_link` / `none`，与余额、Magpie/远端同步彻底解耦。
>
> **使用方式**：在 `magpie-welfare-hub` 仓库根目录交给编程 Agent，**严格按「阶段一 → 人工确认 → 阶段二」执行，总计 ≤ 4 个 Agent**。

## 一、Agent 群协作编排（总计 ≤ 4 个 Agent，高并行分工）

严格采用 **1 主控 + 3 子 Agent（共 4 个）**。**阶段一执行节奏：主控更新 `contracts/api.md` → 子 Agent B 先行快速交付 `types.ts` 与 `vault` v2 迁移 → 随即子 Agent A 与子 Agent B 的剩余模块真正并行推进 → A/B 完成后子 Agent C 跑全量 `bun test`**：

| 角色 | 独占文件与职责 | 参与阶段 |
| :--- | :--- | :--- |
| **主控 Agent（Orchestrator）** | 通读现有核心文件；探测本机 Windows Edge/Chrome 路径；更新 `contracts/api.md`（写死 `VaultData` v2 模型、单把完整 Key 拉取契约与 4 级签到规则）；把控阶段门禁与最终验收 | 阶段一、阶段二 |
| **子 Agent B · 凭据底座、去探活与分级签到工程师** | **第 1 步（优先交付）**：升级 `src/shared/types.ts` 与 `vault`（`version: 2` + 一次性 `vault.v1.bak` 备份迁移 + 文件锁内重读迁移 + CLI 遇 v1 只读退出 + 远端潜在污染站点提示）。**第 2 步（与 A 并行）**：多格式 `cURL`（`bash` + Windows `cmd` `^` 转义）/ `fetch` 解析器；彻底删除 `probeSite`/`buildProbeRequest`/`enforceRateLimit` 与 `/api/sites/:id/probe`；迁移 `probes.json` → `catalog.json` 并写死新 `isRemoteEligible`；升级 4 种 `CheckinMode`（`manual_only → manual_link`）与 3 种鉴权状态及后端 `explorer.exe` 外链接口 | 阶段一 |
| **子 Agent A · 站点识别与 CDP 登录助手工程师** | **在 B 交付 `types.ts` 与 `vault` v2 后与 B 并行**：新增 `src/service/discover.ts`（`/api/status` 指纹识别、集中式站点签到路径表、识别失败优雅降级 `custom`）、`src/service/browser_login.ts`（锁定单个浏览器、独立 Profile `lockfile` 独占检测、`--remote-debugging-port=0` + `DevToolsActivePort`、登录完才连 CDP、无 `Runtime.enable`/`--enable-automation`、浏览器级 `Storage.getCookies` + 页级 `Runtime.evaluate` 读 `localStorage.user`、默认不调 `GET /api/user/token`、按需单把取完整 Key、温和 `Browser.close` 5 秒超时兜底强杀、`browser_assist` 不开调试端口） | 阶段一 |
| **子 Agent C · 前端交互与测试工程师** | 阶段一在临时目录基于随机端口 Mock 站与 Mock CDP 跑通全量 `bun test`（严禁访问真实公益站）；阶段二改造 `page/app.html`、`page/app.js`、`page/app.css`（两步极简添加引导 + 去掉探活按钮 + 4 种签到差异化交互 + 3 种鉴权状态提示），完成 `bun run check` 与本机 Magpie 挂载验收 | 阶段一（A/B 后）、阶段二 |

## 二、核心技术与产品规格（写入 `contracts/api.md`）

### 1. 凭据模型拆分、`vault.v1.bak` 不可覆盖备份与 3 种状态

- **`VaultData` v2 结构**：
  - 增加 `version: 2`（迁移严格以版本号判定，保证幂等，不靠是否存在 `siteKeys` 判断）；
  - 每站凭据拆分为：
    - `mgmt?: { accessToken?: string; cookie?: string; userId?: string }`：**仅用于** `/api/user/self` 查余额、`/api/token/` 查令牌列表与签到；
    - `apiKey?: string`：用户勾选的 `sk-` 调用密钥，**仅用于**拉取模型目录、本地 Magpie 添删与远端同步。
- **防覆盖迁移备份与并发迁移防护**：
  - 现有 `vault.ts` 第 80 行每次写入都会覆盖 `vault.bin.bak`，因此首次从 v1 迁移前，**必须先一次性复制为独立的 `vault.v1.bak`（若已存在绝不覆盖）**；原 `siteKeys[id]` 中以 `sk-` 开头的迁入 `apiKey`，其余迁入 `mgmt.accessToken`；
  - host 侧迁移在文件锁内重读 `version` 后执行；**`src/cli/checkin.ts` 遇到 v1 格式 `vault.bin` 时保持只读不自动迁移，打印「请先打开 Magpie 插件完成凭据 v2 迁移」后安全退出**，避免计划任务与插件并发迁移。
- **迁移污染提示**：迁移报告须列出「原凭据非 `sk-` 且 `deployTarget` 含远端」的站点，提示用户去远端核对并清除可能已被旧版推上去的管理令牌。
- **严格区分 3 种鉴权状态**：
  1. `unauthenticated`（未登录）：无 `mgmt`（例如迁移后只有 `sk-` 的站）；
  2. `needs_relogin`：`mgmt` 请求返回 `401`（自动补签跳过该站，卡片显示「重新登录」；**`capture` 或 `parse-curl` 成功后自动清除 `needs_relogin`**）；
  3. `apikey_invalid`（`apiKey` 失效）：拉取模型目录返回 `401`，仅影响远端同步资格，**不触发 `needs_relogin`**。

### 2. 彻底禁止模型探活 + 明确同步资格

- **彻底删除探活**：移除 `src/service/probe.ts` 中的 `probeSite`、`buildProbeRequest`、`enforceRateLimit`、所有聊天探活逻辑、`POST /api/sites/:id/probe`、`settings.probeLimitPerHour` 及前端所有「探活/测活」按钮。
- **仅保留被动模型目录拉取**：保留 `POST /api/sites/:id/models`（按协议免费拉取 OpenAI `/v1/models`、Anthropic `/v1/models`、Gemini `/v1beta/models` 或站内 `/api/user/models`），仅手动或添加时触发，禁止后台定时轮询。
- **写死 `isRemoteEligible`（去掉 24 小时时间窗）**：`存在 apiKey` **且** `未标记 apikey_invalid` **且** `最近一次模型列表拉取成功（models.length > 0）` **且** `（未拿到余额，或余额 > 0）` **且** `未被标记失效`。历史 `probes.json` 兼容迁移为 `catalog.json`。

### 3. 自动识别 + 反检测 CDP 登录 + 多格式 cURL 解析

- **自动指纹识别（`POST /api/sites/discover`）**：校验 `https://` + 防 SSRF + `redirect: "manual"`，请求 `/api/status` 提取 `siteType`、`name`、`quotaPerUsd`（缺省 `500000`）、登录方式与推荐签到模式；识别不到（如 `sub2api`）时优雅降级为 `custom` 并展开高级表单，不报错；各类型站点默认路径统一维护在一张集中表中并标注来源。
- **本机浏览器登录助手（零 npm 依赖，防检测、防丢 Cookie、防抢 Profile）**：
  - **浏览器锁定**：首次探测选定 Edge 或 Chrome 后写入 `settings` 持久化，不再每次重探切换；
  - **独立 Profile `lockfile` 精确检测**：启动浏览器登录或辅助签到前，通过尝试独占打开或重命名 `%APPDATA%\magpie-welfare-hub\browser-profile\lockfile` 来检测占用（禁止靠扫进程列表判断）；若报 `EBUSY` 或 `EPERM`，直接返回提示「请先关闭插件浏览器窗口」；
  - **启动参数**：登录模式以数组参数启动独立 Profile + `--remote-debugging-port=0`（防抢端口），**不加 `--enable-automation`**，**登录期间不连接 CDP**；
  - **精准读取**：用户点「我已登录，自动读取」（`POST /api/auth/browser/capture`）后，读 Profile 下 `DevToolsActivePort` 拿实际端口：
    - Cookie：连浏览器级 target（`/json/version` 的 `webSocketDebuggerUrl`）调 `Storage.getCookies` 并按目标域名过滤；
    - `userId`：连目标页的 page target，**在不调用 `Runtime.enable` 的前提下直接调用 `Runtime.evaluate`** 读取 `localStorage.user`；
    - **默认仅保存 Cookie**，不自动调 `GET /api/user/token`（严禁调 `POST /api/user/token`）；仅用户显式勾选「同时生成系统访问令牌（将重置旧令牌，其他工具需重填）」才调 `GET /api/user/token`；
    - 拉取 `/api/user/self` 与 `/api/token/`（脱敏展示）；仅在用户勾选某把令牌后，按需单独请求该把令牌的完整 Key 写入 `apiKey`，绝不批量拉明文；
  - **温和关闭**：读取完毕通过 CDP 发送 **`Browser.close`** 让 Cookie 正常落盘（超时 5 秒后再强制结束进程），避免直接 `kill` 导致下次丢登录态。
- **多格式 `cURL` / `fetch` 解析（`POST /api/auth/parse-curl`）**：同时支持 **bash `cURL`、Windows `cmd` `cURL`（含 `^` 转义）、`fetch(...)`** 三种格式，提取凭据入 `mgmt` 并清除 `needs_relogin`，严禁打印原文日志。

### 4. 分级签到（4 种策略，不搞一刀切）

```ts
export type CheckinMode = "http_auto" | "browser_assist" | "manual_link" | "none";
```
- 旧 `"manual_only"` 启动加载时无损迁移为 `"manual_link"`。
- **`http_auto`**：纯 HTTP 自动签到，跳过 `needs_relogin` 站点；遇 `3xx`/JS 挑战仅建议切 `browser_assist` 或 `manual_link`，不自动改配置。
- **`browser_assist`**：使用锁定浏览器独立 Profile 打开签到页，**严禁加 `--remote-debugging-port`**（避免长时间停留暴露全部 Cookie）；用户点「签完刷新」后，**优先按余额变化或站内签到状态接口确认，确认成功记 `ok`，无法自动确认时记 `manual`**，按 UTC+8 幂等更新连续天数。
- **`manual_link` & 打开外链**：所有官网/加油站外链由后端校验 `https://` 后用数组参数 `explorer.exe <url>` 在默认浏览器打开；**不得将 `explorer.exe` 的非 0 退出码（常返回 `1`）判为失败**，仅以 `Bun.spawn` 启动本身是否报错为准。
- **`none`**：无每日签到，不提醒待签，余额、Key 管理与同步完全解耦可用。

## 三、分阶段执行清单

### 阶段一：契约更新 + 凭据 v2 迁移 + 去探活 + 自动识别/CDP/cURL + 全量 Mock 自检（完成后必须停下等待确认）

1. **主控摸底与更新契约**：通读代码，探测本机 Edge/Chrome 路径与版本，更新 `contracts/api.md`。
2. **高并行执行**：
   - **子 Agent B 第 1 步**：先交付 `src/shared/types.ts` 与 `vault` v2 迁移（`version: 2` + `vault.v1.bak` + CLI 遇 v1 只读退出 + 污染提示）。
   - **子 Agent A 与 B 第 2 步并行**：A 实现 `discover.ts` 与 `browser_login.ts`（含 `BROWSER_LOGIN_STUB=1` 与 `lockfile` 检测）；B 完成多格式 `cURL`/`fetch` 解析、删聊天探活与 `/api/sites/:id/probe`、迁 `catalog.json` 与 `isRemoteEligible`、升级 4 级签到与 3 种鉴权状态、`explorer.exe` 外链接口。
3. **子 Agent C（`bun test` 全量 Mock 自检）**：临时目录随机端口 Mock 站与 Mock CDP（严禁访问真实公益站），断言全绿后清理：
   - **v1 → v2 迁移幂等与备份保护**：迁移后连续写入两次，`vault.v1.bak` 仍可解密出旧 v1 格式；CLI 遇 v1 只读退出；`sk-` 进 `apiKey`、非 `sk-` 进 `mgmt.accessToken`；远端同步不推管理令牌；迁移报告列出潜在污染站点；
   - `/api/sites/:id/probe` 返回 `404`；`isRemoteEligible` 严格按 4 条件判定；
   - `discover` 正确识别并拦截 SSRF，未知站优雅降级 `custom`；
   - Mock CDP 验证不调 `Runtime.enable`、浏览器级 `Storage.getCookies` 过滤 + 页级 `Runtime.evaluate` 读 `localStorage.user`、温和 `Browser.close`、`browser_assist` 不带调试端口、`lockfile` 占用返回提示、默认不调 `GET /api/user/token`、按需单把取完整 Key、日志无明文；
   - `parse-curl` 通过 `bash`、`cmd ^`、`fetch` 三样例且不记原文日志；
   - 3 种鉴权状态独立触发与 `capture`/`parse-curl` 自动清除 `needs_relogin`；`browser_assist` 无法确认时记 `manual`；`explorer.exe` 退出码 `1` 不报错、非 `https://` 返回 `400`；旧 `manual_only` 无损迁移为 `manual_link`。
4. **阶段一门禁**：汇报变更清单、探测到的浏览器路径与版本、潜在污染站点清单与 `bun test` 真实输出后**立即停下**，等待人工审核确认。

### 阶段二：极简前端交互重构 + 构建与本机 Magpie 实测验收（需阶段一确认后执行）

1. **子 Agent C（前端改版 `page/`）**：两步极简添加引导（① 网址自动识别 → ② 浏览器登录或粘贴 cURL/fetch → 勾选脱敏令牌按需取完整 Key → 选 `deployTarget` 保存，识别失败自动展开高级配置）；删全部探活 UI；区分展示 3 种鉴权状态与 4 种签到模式差异化操作；外链全走后端打开接口；保持严格 CSP 与浅青白/青曜深色配色。
2. **主控 + 子 Agent C（构建与本机验收）**：执行 `bun run check`（`bun test && bun run build`）全绿；在本机 Magpie 桌面端与 `magpie web` 重新加载验证无白屏、引导流畅、4 种签到模式切换正常（不对真实站点执行签到）。
3. **最终交付汇报**：输出文件变更表、`bun run check` 实测结果、凭据迁移与潜在远端污染核对清单、新登录与分级签到使用指南，以及**降级回滚步骤**（先停插件 → 用 `vault.v1.bak` 覆盖 `vault.bin` → 切回提交 `9ce1784`）。