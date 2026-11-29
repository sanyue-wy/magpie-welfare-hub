# magpie-welfare-hub

Magpie 本地页面插件：公益站签到、余额与额度查询、API/模型测活、本地 Magpie
一键添删、以及一键同步健康渠道到远端常驻中转站 `transfer-station`。

- **Bun + TypeScript，零第三方 npm 依赖**
- 页面兼容 Magpie 桌面窗口与 `magpie web`
- 凭据用 Windows DPAPI(CurrentUser) 存入 `vault.bin`
- 签到可独立于 Magpie host 运行（CLI + 动态寻址 PowerShell 包装器）

---

## 快速开始

本机已实测 Magpie `0.1.5085`，其内置 Bun 在：

```
%USERPROFILE%\.cache\magpie\bun\<version>\magpie-bun.exe
```

本仓库用该 Bun 开发与测试。若 PATH 里没有 `bun`，先取出路径：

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
& $bun test
```

测试只访问本机随机端口 Mock 上游与 Mock 远端，**不访问任何真实公益站**。
DPAPI 加解密使用真实 PowerShell 跑往返。当前结果：**63 pass / 0 fail**。

### 构建发布入口

```powershell
& $bun run build   # 生成 dist/plugin.js（package.json 的 main）
```

## 挂载到本机 Magpie

> 已在用户确认后执行本机挂载与计划任务注册（2026-11-29）。`magpie plugin list`
> 显示本目录为 `Welfare Hub` 页面插件；Service 由 Magpie host 在
> `127.0.0.1:4391` 启动，页面握手与双主题已实测通过。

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

1. **新增公益站**：填写 `id`、origin、类型、协议，显式选择 `deployTarget`
   （默认不替你选 `both`）。选 `both` 会二次确认多 IP 封号风险。
2. **先 dryRun**：`manual_only` 下点“dryRun（只读）”，只请求
   `/api/user/self`，不碰签到接口。
3. **切 http_auto**：当天 dryRun 成功后才允许切换，否则 Service 返回 `409`。
4. **执行签到**：显式点“执行签到”才 POST 签到接口；遇到 3xx / 401 / 403 /
   JS 挑战会给出诊断并要求切回 `manual_only`，不会自动改配置。
5. **人工打卡**：不联网，按 UTC+8 同日幂等；断签一天以上连续天数归 `1`，可备注。
6. **余额**：`/api/user/self` 按 `quotaPerUsd`（默认 500000）换算，显示剩余/已用/
   今日变动；Token 列表只显示前缀与后 4 位。
7. **测活**：模型列表不耗额度；最小 Token 探活必须手动确认，每站每小时最多 3 次，
   第 4 次返回 `429`。“健康” = 24h 内成功且未标记归零。
8. **本地/远端**：只有 `deployTarget ∈ {remote_only, both}` 且 24h 健康的站点才能
   推送到远端。Magpie 侧的 Key 更新优先走 stdin（`provider keys … add -`）。

## 独立补签与计划任务

Bun host 只在有调用或页面加载时存活，页面闲置 10 分钟会释放 frame，因此提供
独立入口：

```powershell
# 手动跑一次（真实签到）
& $bun src/cli/checkin.ts

# 只做只读 dryRun（验收用）
& $bun src/cli/checkin.ts --dry-run
```

注册每天 08:05 的 Windows 计划任务：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\register-checkin-task.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\register-checkin-task.ps1 -Time 08:15
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\register-checkin-task.ps1 -Unregister
```

计划任务只调用 `scripts/run-checkin.ps1`；包装脚本在**运行时**动态探测最新的
`magpie-bun.exe`（或 PATH 中的 `bun`），因此 Magpie 升级换了版本目录也不会失效。
找不到 Bun 时会把明确错误写进
`%APPDATA%\magpie-welfare-hub\checkin-task.log` 并以退出码 `2` 结束。

host 内启动补签与 CLI 补签共用 `checkin.lock`：拿不到锁就跳过；超过 10 分钟视为
过期可接管。每站每天最多记录一次失败，当天失败过的站点不会自动重试，只允许用户
手动重试。

## 远端 transfer-station

设置页填写：

- `sshHost`（默认 `LightsailUS`）
- 本地端口 `13431` → 远端 `127.0.0.1:3431`
- 或直接填现有隧道地址（如 `http://127.0.0.1:3431`）复用
- `X-Welfare-Token`（只写，不回显，存 vault）

同步时 `POST /api/channels/sync`，请求体严格按 `contracts/remote.md`；剔除用
`DELETE /api/sites/<remoteId>`。远端 `409`（预设渠道）会提示“仅支持断开或清空
Key”，不会曲解为普通失败。

## 安全

- Service 只监听 `127.0.0.1`，校验 `Host ∈ {127.0.0.1, localhost, ::1}`；
  `Origin` 接受同源、本机回环代理 origin（`magpie web`）或 `null`，其他拒绝。
  页面与 API 全部使用相对路径，因此在 `magpie web` 的
  `/_magpie/plugin/<id>/_magpie/service/` 代理前缀下仍能正确加载；API 路由对
  允许的 origin 返回 CORS 预检头，HTML 壳不返回 CORS。
- 页面壳不下发长期 bearer：`/` 只注入 60 秒一次性 nonce，页面 JS 用它调用
  `POST /api/session` 换 24 小时会话令牌（仅存内存）；长期 master token 只用于
  测试/自动化，且不再支持 `?token=` 查询参数。页面与 API 均不使用 Cookie，
  不返回 `Set-Cookie`。
- 站点 `origin` / `baseUrl` 携带 Key 时必须为 `https`；仅 `127.0.0.1`、
  `localhost`、`::1` 等本机回环地址允许 `http` 调试。远端推送额外要求
  `https` 公网地址。
- 所有响应带 `Referrer-Policy: no-referrer`、`X-Content-Type-Options: nosniff`、
  `Cache-Control: no-store`；页面 CSP 放行 `'self'` 与校验过的本机 origin，
  无外链 CDN、无内联脚本。
- 出站请求 `redirect: "manual"`、15 秒超时、响应体上限 1 MiB；`redact()` 覆盖
  `sk-`、Cookie、`session=`、Authorization、Bearer、`New-Api-User`、
  `X-Welfare-Token`、`X-Plugin-Token`。
- 凭据只在操作作用域内解密一次，结束后释放局部引用；`vault.bin` 原子写并保留
  `vault.bin.bak`；数据目录初始化时 `icacls /inheritance:r` 只授当前用户。

## 数据目录

`%APPDATA%\magpie-welfare-hub\`（测试可用 `MAGPIE_WELFARE_HUB_DATA_DIR` 覆盖）：

| 文件 | 内容 |
| --- | --- |
| `sites.json` | 站点台账（绝不含 Key） |
| `settings.json` | 探活频率、隧道参数 |
| `checkins.json` / `health.json` / `probes.json` / `balances.json` | 状态与历史 |
| `logs.jsonl` / `checkin-task.log` | 脱敏日志 |
| `vault.bin` / `vault.bin.bak` | DPAPI 加密凭据 |

## 目录

```
contracts/      api.md（Magpie 插件契约）与 remote.md（远端契约）
src/shared/     时间、HTTP、脱敏、DPAPI、锁、设置、路径
src/service/    Magpie 入口、HTTP Service、台账、签到、余额、测活、Magpie CLI、远端
src/cli/        独立补签入口
page/           index.html + boot.js 启动页，app.html/app.js/app.css 双模式页面
scripts/        build.ts、run-checkin.ps1、register-checkin-task.ps1
tests/          bun test（Mock 上游/远端 + 真实 DPAPI）
docs/REPORT.md  阶段报告、验收对照、独立进程评估、已知限制
```

## 已知限制

- `magpie provider add` 在实测 0.1.5085 中只接受 argv 传 Key，无法走 stdin；
  日志始终只记录脱敏命令。Key 更新可用 `provider keys <id> add -` 走 stdin。
- 远端契约若与 `contracts/remote.md` 不同，只改契约并同步，不在代码里私加字段。
- 未对任何真实公益站执行签到；所有验收均在 Mock 上游完成。
- 本仓库未保存 `tsc` 依赖；`bun test` 与 `bun run build` 是验收门禁。

## License

MIT，见 `LICENSE`。
