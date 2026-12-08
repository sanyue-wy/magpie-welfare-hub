# magpie-welfare-hub

Magpie 本地页面插件：公益站签到、余额与令牌查询、被动模型目录、本机 Magpie
Provider 管理，以及把**有 API Key 的**健康站点同步到远端常驻中转站
`transfer-station`。

- **Bun + TypeScript，零第三方 npm 依赖**
- 页面兼容 Magpie 桌面窗口与 `magpie web`
- 凭据用 Windows DPAPI(CurrentUser) 存入 `vault.bin`，管理凭据与 API Key 分开
- 四档签到：HTTP 自动 / 浏览器辅助 / 手动链接 / 不签到
- 站点适配器：已实测 `new-api` 与 `xingchiapi`（Bearer JWT），其余类型只留注册空位
- **没有模型探活**：只读 `/models`，不发送任何 chat/completion 请求
- 签到可独立于 Magpie host 运行（CLI + 动态寻址 PowerShell 包装器）
- 可选 MV3 伴侣扩展 `extension/`：一键把当前站点登录态交给本机 Service

当前版本 **v3.7.0**；各版本做了什么见 [docs/VERSION.md](docs/VERSION.md)。

---

## 快速开始

本机实测 Magpie `0.1.5085`，内置 Bun 在：

```
%USERPROFILE%\.cache\magpie\bun\<version>\magpie-bun.exe
```

若 PATH 里没有 `bun`，先取出路径：

```powershell
$bun = (Get-ChildItem "$env:USERPROFILE\.cache\magpie\bun" -Directory |
  Where-Object { $_.Name -match '^\d+(\.\d+)*$' } |
  Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1).FullName
$bun = Join-Path $bun 'magpie-bun.exe'
```

### 本地开发（独立 Service）

```powershell
& $bun src/service/standalone.ts
# 浏览器打开 http://127.0.0.1:4391/
```

### 测试

```powershell
& $bun run test   # 包了一层 --timeout=20000，避免并行时 5s 默认超时误报
```

测试只访问本机随机端口 Mock 上游与 Mock 远端，**不访问任何真实公益站**；
DPAPI 使用真实 PowerShell 往返。当前结果：**343 pass / 0 fail**（34 个文件）。

### 构建发布入口

```powershell
& $bun run build   # 生成 dist/plugin.js（package.json 的 main）
```

## 挂载到本机 Magpie

> 已在本机完成过一次挂载与计划任务注册（2026-11-29）。升级 v2 后需重新
> `magpie plugin update`，Service 首次启动时会执行 v1 → v2 凭据迁移。

从本地文件夹安装：

```powershell
magpie plugin add "C:\Users\wy\Desktop\scripts\mgpie-TokenHub"
```

确认/升级/卸载：

```powershell
magpie plugin list
magpie plugin update
magpie plugin rm magpie-welfare-hub
```

安装后：

- 桌面窗口：侧边栏 Plugins → **公益站中心**
- `magpie web --gateway`：浏览器里同一入口；Service 由 Magpie 反向代理
- 若 4391 端口被占用或被 Windows 排除，在插件设置里改 `port`

**不会改动任何现有 Provider**：本插件只对台账里存在的 `id` 执行
`magpie provider add|rm`，并在操作前与实时 `magpie providers` 对比。

## 日常使用

1. **识别站点**：在新增页粘贴网址，后端读取公开 `/api/status`，自动判断
   `new-api` / `one-api` / `veloera` / `sub2api`、协议、`quotaPerUsd`、
   登录方式和推荐签到模式；`/api/status` 返回 404 时再补一次只读
   `/setup/status`，识别 `xingchiapi`。已验证的精确主机名
   `us-3.nianhuaapi.com`、`chuan.sylu.cc`、`alilexiwalker.dpdns.org` 和
   `go.toter.me` 也会选用专用适配器。识别只发无凭据 GET。
2. **登录或粘贴 cURL**：可用系统 Edge/Chrome 的独立 Profile 打开**普通登录
   窗口**（不带任何调试端口，能正常通过 Cloudflare 人机验证）。完成登录后
   **关闭该窗口**，再点读取——服务从 Profile 的 Cookie 库解密 Cookie。
   登录会话 Cookie（无过期时间）不会从这个独立 Profile 离线读取，请改用 cURL
   粘贴或伴侣扩展采集。**不会启动带自动化标记的浏览器，也不会读取日常浏览器 Profile。**
   以 `Authorization: Bearer` JWT 鉴权的站点（目前是 `xingchiapi`）登录态存在
   `localStorage`，Cookie 读取不到，页面会直接提示粘贴 cURL。这类站点还会
   多出一个「自动刷新」输入框：把站点 `localStorage` 里的 `refresh_token`
   粘进去（或在 cURL 里带上 `/auth/refresh` 的 body），令牌到期前会尝试续期；
   `new-api-session` 则使用站点 Cookie 续期。两种续期都要求上游仍接受已保存的凭据，
   不是保存用户名密码自动登录。若上游已撤销或拒绝 refresh，需要重新登录并采集。
3. **显式选择部署目标**：`local_only` / `remote_only` / `both`。`both` 需二次
   确认多 IP 封号风险；没有 API Key 的站点不会出现在远端同步候选里。
4. **先 dryRun**：`manual_link` 建站后执行一次当日 dryRun（只读适配器的 self
   接口：new-api 为 `/api/user/self`，xingchiapi 为 `/api/v1/auth/me`），成功后
   才能在页面里切到 `http_auto`。`xingchiapi` Bearer 站点应同时保存有效的
   `refresh_token`；`new-api-session` 保存站点 Cookie。续期响应轮换的 Cookie 会
   写回加密 vault。上游拒绝续期时，需要重新采集登录凭据。
5. **签到**：
   - `http_auto`：调用 `${origin}${checkinPath}`；
   - `browser_assist`：打开签到页，用户完成后点“确认”，服务只读适配器的签到
     状态接口（new-api 为 `/api/user/self`，xingchiapi 为
     `GET /api/v1/user/checkin`），站内已签到记 `ok`，否则记 `manual`；
   - `manual_link`：打开签到页后点“人工打卡”，离线记录；
   - `none`：不签到。
   签到与余额、Magpie、远端同步完全解耦。
6. **余额与令牌**：优先使用 mgmt 凭据；令牌列表只显示脱敏 Key，用户按需
   查看单把完整 Key，完整 Key 不写日志、不落盘。
7. **模型目录**：只 GET `/models`、`/v1/models` 或 Gemini `/v1beta/models`。
8. **加入 Magpie**：需要该站点的 **API Key**。
9. **远端同步**：需要 API Key + 最近成功的非空模型目录 + 非负余额快照；
   只有管理凭据的站点一律拒绝，避免管理令牌污染远端 Provider。

## 伴侣扩展（可选，`extension/`）

把「打开公益站 → 复制 cURL → 粘进插件」压成一次点击。扩展只负责把**当前
标签页**的 Cookie 与 `localStorage`（`userId`、常见 JWT 字段）发给本机
Service；建站、部署目标、签到模式仍由插件页决定，未知站点只生成待确认草稿。

三步安装（Edge / Chrome 均可）：

1. 打开 `edge://extensions`（Chrome 为 `chrome://extensions`），开启「开发人员
   模式」，点「加载解压缩的扩展」，选择本仓库的 `extension/` 目录。
   `manifest.json` 内置公开 `key`，加载后 ID 固定为
   `edihnbmjiejijiaggocockknmgnkhmoo`，与 Service 的放行白名单一致。
2. 回到插件页「设置 → 伴侣扩展」，点「生成配对码」得到 6 位数字（5 分钟内
   有效），点扩展图标，确认 Service 地址为 `http://127.0.0.1:4391`，先点
   「测试连接」（应显示 `已连接 Service v3.7.0`），填入配对码后点「配对」。
   若提示连不上：确认 Service 正在运行、端口不是 4391 时在地址栏改对；开着
   系统代理时把 `127.0.0.1` 加入直连。
3. 打开要采集的公益站并登录，点扩展图标 →「授权并采集登录态」→ 浏览器弹出该
   站点授权时点允许。已知站点直接更新凭据；未知站点会生成草稿，回到插件页补充
   部署目标并保存即可。

安全边界：扩展只申请当前站点的 `optional_host_permissions`，授权按域名逐次
进行；`host_permissions` 仅 `127.0.0.1`/`localhost`。外部站点 Cookie 不写入
`chrome.storage`，配对令牌以 SHA-256 哈希存入 `vault.bin`，可在插件页随时吊销。
`extension/*.pem`、`id.txt`、`key.b64.txt` 不入库，请勿提交。

v3.6 变更文件：新增 `extension/`（manifest、background、popup、icons）、
`src/service/extension.ts`、`tests/extension.test.ts`；修改
`src/service/app.ts`、`src/service/store.ts`、`src/shared/{vault,settings,types}.ts`、
`page/app.{js,html,css}`、`contracts/api.md`、`README.md`、`docs/*`。
v3.6.1 仅改 `extension/{background,popup}.{js,html,css}`（「测试连接」、回环
地址回退、权限模式修正）与版本号，Service 行为与测试用例未变。

## 签到模式对照

| 模式 | 谁发起签到 | 记录状态 | 依赖 |
| --- | --- | --- | --- |
| `http_auto` | 服务/CLI | `ok` | mgmt 或 API Key |
| `browser_assist` | 用户在浏览器 | `manual` | 浏览器登录态 |
| `manual_link` | 用户人工打卡 | `manual` | 无网络 |
| `none` | — | — | — |

`ok` 与 `manual` 都计入连续天数。日期固定 UTC+8。同日重复签到/打卡幂等。
计划任务与 Service 启动补签只处理 `http_auto` 站点；`manual_link`、
`browser_assist` 与 `none` 不会自动请求签到接口。页面自身 24 小时 Service 会话
token 与公益站登录凭据互不相关，前者只保持本地界面可用，不会延长上游登录。

## 安全设计

- `vault.bin` 明文结构 `version: 2`：
  `sites[id].mgmt`（Cookie/accessToken/userId）与 `sites[id].apiKey` 分离。
- v1 → v2 迁移只在 Service 内、文件锁内执行一次；原始密文复制到
  `vault.v1.bak`（不覆盖）。独立 CLI 遇到 v1 只读退出（退出码 3），不写 vault。
- 页面先拿一次性 nonce，再换 24 小时会话 token；master token 不进入 HTML。
- `/api/*` 需要 `X-Plugin-Token`；CORS 只开给 API，HTML/静态资源不开放。
- 浏览器登录使用独立 Profile，**不开放任何调试端口**（带调试端点的 Chromium
  会被 Turnstile 判定自动化）。关闭窗口后用 DPAPI 密钥解密 Profile 内的
  AES-GCM Cookie；只在内存中拼接，不写日志。
- 日志、错误、命令行参数中不出现明文 Key / Cookie / Token。
- 远端推送要求 https 公网地址；私网/回环/链路本地一律拒绝。
- 站点识别先做 DNS 解析，任一答案落在回环/私网/链路本地即拒绝，并拒绝
  IPv4-mapped/compatible IPv6 字面量；识别请求不跟随重定向。

## 数据目录

默认 `%APPDATA%\magpie-welfare-hub\`，可用 `MAGPIE_WELFARE_HUB_DATA_DIR` 覆盖。
首次启动会用 `icacls` 去掉继承 ACL，只授予当前用户完全控制，并写 `.acl-ok`。

关键文件与完整 HTTP 契约见 [contracts/api.md](contracts/api.md)。开发/安全
审查记录见 [docs/REPORT.md](docs/REPORT.md)。

## 计划任务

注册每日 08:05 的签到任务（实际只处理 `http_auto` 站点）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/register-checkin-task.ps1
```

手动触发：

```powershell
schtasks /Run /TN MagpieWelfareHubCheckin
```

CLI 日志写在数据目录 `checkin-task.log`；**CLI 永远不迁移 v1 凭据库**。

## 开发约束

- 只用 Bun 标准库与 `Bun.serve` / `Bun.spawn`，零 npm 依赖。
- 所有网络请求有超时；所有后台任务 `try/catch`，不产生未捕获拒绝。
- 页面无内联脚本、无内联事件处理器；Magpie CSP 会拦截。
- 不访问真实公益站做自动签到测试；测试使用本机 Mock。
