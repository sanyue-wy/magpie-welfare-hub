# `magpie-welfare-hub` 结合 `ego-browser` 真实闭环诊断与优化提示词（v3.1 · 终版）

> **适用仓库与起点**：`sanyue-wy/magpie-welfare-hub`（`main` 分支，最新提交 `a74e8d6`，v3.3.1），运行在本机 **Windows** 桌面环境（本机已安装 `ego` / `ego-browser`，可真实测试 Edge、DPAPI 与锁库）。
> **当前核心痛点**：
> 1. 至今**从未真实跑通一次**「导入公益站 → 显示真实余额/令牌 → 执行签到」的完整闭环；
> 2. 现有代码偏重 New-API 路径，未适配 Sub2API / 星驰（`me` / `keys` / `checkin` + `Authorization: Bearer` JWT）等站点，且 `extension/` 尚未落地；
> 3. `page/app.js`（2157 行）与 `src/service/app.ts`（1027 行）缺乏真实浏览器 E2E 闭环验证，前后端响应协调差。
>
> **工具边界**：`ego-browser` **仅用于本轮开发调试与真实浏览器验收**，插件运行时绝不依赖 `ego`。

## 一、同机隔离与安全红线（严禁违反）

1. **测试 Service 严格端口、目录与禁补签隔离（绝不碰真实 `4391`）**：
   - 阶段一首要改动：为 `src/service/standalone.ts` 新增环境变量 `MAGPIE_WELFARE_HUB_NO_CATCHUP=1`（向 `createApp` 传入 `startCatchup: false`），杜绝测试进程启动 50ms 后自动触发 `startupCatchup`；
   - 所有 E2E 调试与验证必须通过以下 PowerShell 命令启动独立测试实例：
     ```powershell
     $env:MAGPIE_WELFARE_HUB_DATA_DIR = Join-Path $env:TEMP "wh-e2e-$(Get-Date -Format yyyyMMddHHmmss)"
     $env:MAGPIE_WELFARE_HUB_PORT = "14391"
     $env:MAGPIE_WELFARE_HUB_NO_CATCHUP = "1"
     bun run start
     ```
   - **严禁连接、结束、杀掉或重绑 `127.0.0.1:4391` 上的真实 Service 及其 Magpie 宿主进程**；**严禁运行 `scripts/register-checkin-task.ps1`**（其 `-Force` 会覆盖我真实的 Windows 计划任务）；「自动重连」验证只允许通过杀掉并重启 `14391` 测试进程来模拟；测试结束后删除 `$env:MAGPIE_WELFARE_HUB_DATA_DIR`。
2. **真实 `vault.bin` 严格零触碰**：
   - 同一个 Windows 用户下 DPAPI 可直接解开真实凭据库；**严禁读取、解密、复制或遍历真实 `%APPDATA%\magpie-welfare-hub\` 目录**，所有读写仅限 `$env:MAGPIE_WELFARE_HUB_DATA_DIR`。
3. **页内就地脱敏（防明文进入模型上下文）+ 令牌页禁截图**：
   - `ego` 共享我的真实登录态，**脱敏必须在浏览器页面内的 `evaluate` / `events` 脚本中就地完成**：仅返回 HTTP 方法、路径、状态码、Header 名称、响应 JSON 的**字段名与类型**；任何 `Authorization`、`Cookie`、`token`、`key`、`sk-`、JWT 的值一律在页面脚本内替换为 `<redacted>` 后再返回；
   - **严禁读取粘贴框 `textarea` 的值**，**严禁对令牌页、凭据弹窗或可能含明文 Key 的页面执行截图（`captureScreenshot`）**；本条在阶段 2A 观察真实 `4391` 页面时同样严格生效。
4. **只读探测边界 + 严禁聊天探活**：
   - 用 `ego-browser` 观察公益站时，**只被动读取控制台页面自己发出的 XHR/Fetch 请求**；严禁 Agent 主动用 `page.fetch` 调任何上游接口（包括 `/v1/models`），严禁点击签到、生成令牌、重置等任何写按钮；
   - 严禁发送任何聊天/最小 Token 探活请求；对真实公益站执行签到或推送远端前必须先经我确认。

## 二、分阶段闭环执行计划

### 阶段一：加 `NO_CATCHUP` + 用 `ego-browser` 对 `14391` 做 E2E 体检并修好前后端协调（立即执行）

1. **隔离准备与环境核对**：为 `standalone.ts` 补齐 `MAGPIE_WELFARE_HUB_NO_CATCHUP=1`；确认 `ego-browser` skill 可用，按第一节 PowerShell 命令启动 `14391` 隔离测试实例。
2. **真实浏览器体检插件页面（`http://127.0.0.1:14391/`）**：
   - 用 `ego-browser` 打开测试页面，记录 Console 报错、CSP 拦截、未捕获 Promise 拒绝与 Network 异常；
   - **核验 Windows Edge 锁库 2 步分支**：用 1 个可正常打开的测试页打开临时 Profile 让数据库生成——① 开窗不关立刻点读取，断言返回 `409 browser_still_open`；② 关窗再点读取，返回 `422 no_matching_host` 或 `422 cookie_db_unreadable` **均属正确（严禁为了凑断言去修改后端错误码判定逻辑）**；
   - 逐项点击并记录「**按钮 → 请求 → 状态码 → UI 三态**」修复前基线表：首页加载 → 添加站点弹窗 → 发现识别 → 粘贴 cURL 导入（用测试假 cURL）→ 站点卡片刷新 → 查余额 → 查令牌 → 手动/自动签到按钮 → 切换主题 → 杀掉并重启 `14391` 测试进程验证自动重连；
   - 定位并修复前后端响应割裂（`openSession` / `X-Plugin-Token` 重连、按钮 loading 与防连点、后端错误码映射到卡片与状态栏、表单提交后列表自动刷新、关闭弹窗清脏状态）。
3. **固化可回归 E2E 脚本**：
   - 将本次 `ego-browser` 回归流程保存为 `scripts/e2e/` 下的可复用脚本；
   - 修完后重跑 `scripts/e2e/` 与 `bun run check`，确认 **Console 0 Error、Network 无意外异常、所有操作三态反馈清晰**。
4. **阶段一门禁**：交付「按钮 → 请求 → 状态码 → UI 三态」**修复前后对照表**、`bun run check` 结果与 `scripts/e2e/` 实测输出后**立即停下**，等我给出第一个在 `ego` 中已登录的真实公益站网址。

### 阶段 2A：被动观察真实站点接口 → 多体系适配器 + Bearer JWT + 跑通首次真实闭环

> 我在阶段一审核后给出已在 `ego` 登录的真实公益站网址（如 `https://xingchiapi.com`）。

1. **被动只读观察（页内脱敏）**：
   - 在 `ego-browser` 隔离 Space 打开该站控制台，**只被动记录页面自己发出的请求**（在页内脚本就地脱敏，只回传方法、路径、状态码、Header 名与响应 JSON 字段名/类型），确认鉴权头（如 `Authorization: Bearer` vs `Cookie` + `New-Api-User`）、用户信息/余额接口、令牌列表接口、签到状态接口，以及是否存在 `refresh` 刷新令牌接口；
   - 将脱敏后的响应结构保存为对应适配器的测试 fixture。
2. **可扩展适配器、JWT 过期管理与 Bearer 友好提示（`src/service/adapters/`）**：
   - 仅内置**已实测验证**的适配器：`new-api` + 本次 `ego` 实测的站点类型（每个适配器必须附脱敏 fixture）；未验证的类型（如 `veloera`）**只留注册空位，严禁凭记忆编造路径**；
   - 扩展 `mgmt` 凭据支持 `bearerToken`（来自 `localStorage` JWT），解析 JWT payload 中的 `exp` 在卡片显示到期时间：
     - 若观察到 `refresh` 接口则做适配；
     - 若无 `refresh` 接口且 JWT 本身有效期短于下次计划签到时间（例如仅 1–2 小时），卡片直接提示「**该站令牌有效期较短、不适合 `http_auto`，建议改为 `browser_assist` 或 `manual_link`**」（避免导入即标红）；
     - 已过期或长效令牌剩余不足 24 小时时标记 `needs_relogin`，遇 `401` 不自动重试；
   - 增强 `cURL` / `fetch` 解析器支持提取 `Authorization: Bearer` 与对应站点适配器自动匹配；
   - 对已识别为 `Authorization: Bearer` 鉴权的站点，登录浮层直接提示「**该站使用 Bearer 令牌登录，请粘贴 cURL（或使用伴侣扩展）**」，不再误导去离线读 Cookie 报 `session_cookie_not_persisted`。
3. **分实例闭环验收（不重复签到，真实留存到 `4391`）**：
   - 跑通 `bun run check` 后，列出该站脱敏接口结构与拟执行的签到请求等我确认；
   - **`14391` 测试实例（只读验证）**：由**我亲自在 `14391` 页面粘贴自己 DevTools 复制的 cURL**，Agent 只用 `ego` 观察页面三态、余额展示、脱敏 Key 列表、JWT 到期时间与**签到 `dryRun`**（绝不读取 `textarea` 明文，绝不在 `14391` 发真实签到）；
   - **真实 `4391` 首签闭环（我明确放行后）**：更新加载真实 Magpie 插件由**我手动执行**（若需你代为更新，须先列出精确步骤与回滚方案「切回 `a74e8d6`，`vault.bin` 不动」并等我放行）；随后由**我自己在真实 `4391`（Magpie 插件页）里导入该站并点击真实签到**，Agent 用 `ego` 观察页面状态刷新（同样严格遵守第一节页内脱敏与禁截图），并验证 Magpie 桌面端与 `magpie web` 无白屏且正常读取 `magpie providers`。
4. **阶段 2A 门禁**：汇报真实首签闭环结果、适配器扩展说明与 `bun run check` 输出后**停下**，等我决定是否继续阶段 2B（伴侣扩展）。

### 阶段 2B：MV3 浏览器伴侣扩展 `extension/`（仅在我明确放行后执行）

1. **先确认扩展加载能力**：先验证 `ego` 是否支持「加载已解压的扩展程序」；若不支持，扩展的真实点击 E2E 由我在 Edge 手动点一次，Agent 仅验证后端接收与入库。
2. **落地零依赖 MV3 扩展 `extension/`**：
   - 固定公钥 `key` 锁单一扩展 ID（`.pem` 私钥进 `.gitignore` 绝不提交），后端 CORS 只放行该固定 `chrome-extension://<fixed-id>`；
   - `optional_host_permissions: ["https://*/*", "http://*/*"]`，点击事件内同步触发 `chrome.permissions.request`；`host_permissions` 放行 `http://127.0.0.1/*` 动态端口；
   - 首次配对后签发可吊销长期扩展令牌存 `chrome.storage.local`（绝不存外站 Cookie）；一次性采集当前站点的 **Cookie + `localStorage`（`userId` 与常见 JWT 字段）**；未登记站点仅生成待确认草稿，严禁绕过 `deployTarget` 手选红线。
3. **最终交付**：`bun run check` 全绿、扩展 3 步安装说明与变更文件清单。