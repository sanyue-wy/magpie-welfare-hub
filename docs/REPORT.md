# 交付报告 · magpie-welfare-hub

日期：2026-11-29
宿主：Windows 11 Home China，Magpie `0.1.5085`

## 1. 环境探测结论

| 项目 | 实测 |
| --- | --- |
| `magpie --version` | `magpie 0.1.5085` |
| CLI 位置 | `C:\Users\wy\AppData\Local\Programs\magpie\magpie.exe` |
| 用户配置 | `C:\Users\wy\.config\magpie\`（真实存在；不是 `~/.config/magpie` 的臆测） |
| 插件包根 | `C:\Users\wy\.config\magpie\plugins\` |
| 内置 Bun | `%USERPROFILE%\.cache\magpie\bun\1.4.5\magpie-bun.exe`（另存 1.4.4） |
| PATH bun | 无 |
| 真实页面插件样例 | `@magpie-community/page-fingerprint@0.2.3` |
| `magpie plugin` | `add/rm/update/on/off/options/use/login/...` |
| `magpie providers` | 表格：名称 / 类型 / id / host / 状态 / 脱敏 Key / models |
| `magpie provider add` | `<preset> <key>` 或 `<name> k=v…`；k 含 `url, anthropic, responses, gemini, key, models, id, name, header.X-Foo, …` |
| `magpie provider key` | `magpie provider key|models|test|rm <id>` |

CLI 原始输出已脱敏保存在 `tests/fixtures/`：

- `magpie-providers.txt`（已替换为通用示例，避免提交个人 Provider 清单）
- `magpie-provider-help.txt`
- `magpie-provider-add-help.txt`
- `magpie-plugin-help.txt`
- `magpie-version.txt`

### 页面插件 manifest（取自真实包）

```json
"main": "dist/plugin.js",
"magpie": {
  "page": {
    "title": "Fingerprint",
    "titles": { "zh": "模型指纹" },
    "file": "page/index.html",
    "service": { "port": 3488, "option": "port" }
  },
  "options": { "port": 3488 },
  "permissions": []
}
```

Service 入口为 `export default { id, server }`，`server()` 内用 `Bun.serve`
幂等启动本机服务。`magpie.permissions` 是**页面通过 `magpie.read` 读取宿主数据
的白名单**，不是 OS 能力声明；本插件页面只访问自己的 Service，因此为 `[]`。
禁止臆造字段。

### 主题跟随信号（实测 `page/boot.js`）

不是 `postMessage`，也不是只靠 `prefers-color-scheme`：

1. 启动页 `await window.magpie.ready` 得到 `{ dark, lang }`；
2. 把 `theme=dark|light`、`lang`、`uiOrigin` 写进 Service URL；
3. Service 原样返回 HTML，页面 JS 读 `location.search`。

独立浏览器访问时以 `prefers-color-scheme` 兜底。本插件完整复刻该链路
（`page/index.html` 启动页 + Service 注入一次性 nonce 的 `page/app.html`）。

### Bun 动态寻址规律

1. `MAGPIE_BUN`；
2. `%USERPROFILE%\.cache\magpie\bun\<version>\magpie-bun.exe`，版本号按 `[version]`
   数值降序（`1.4.10` 在 `1.4.5` 之前，不能字符串排序）；
3. `%LOCALAPPDATA%\Programs\magpie` 递归找 `bun.exe` / `magpie-bun.exe`；
4. PATH `bun`；
5. 全失败 → 写 `%APPDATA%\magpie-welfare-hub\checkin-task.log`，退出码 2。

已由测试 `PowerShell wrapper finds Magpie's bundled bun and writes the task log`
实际验证。

## 2. 交付文件

```
package.json                     main=dist/plugin.js, magpie.page.service.port=4391
tsconfig.json
.gitignore                       vault.bin*、*.lock、*.log、本地数据
LICENSE
README.md
contracts/api.md                 插件契约 + 本机探测 + 内部 API
contracts/remote.md              transfer-station 契约
docs/REPORT.md                   本文件
src/shared/                       时间(UTC+8)、HTTP、脱敏、DPAPI、锁、JSON、设置、路径
src/service/
  index.ts                       Magpie 入口（幂等）
  app.ts                         Bun.serve + 路由 + 鉴权/CSP + 启动补签
  standalone.ts                  独立进程调试入口
  store.ts                       台账 CRUD + 模板导入 + 校验
  checkin.ts                     dryRun / HTTP 签到 / 人工打卡 / 启动补签 / 文件锁
  balance.ts                     余额换算与今日变动
  probe.ts                       按协议模型列表 + 最小探活 + 每小时限流 + 24h 健康
  magpie.ts                      本机 magpie CLI 封装 + 脱敏 + 桩模式
  remote.ts                      SSH 隧道 + /api/channels/sync + DELETE 409
  env.ts                         Bun 动态探测
src/cli/checkin.ts               独立补签入口（--dry-run 可选）
page/index.html                  启动页（加载 _magpie/bridge.js + boot.js，无内联脚本）
page/boot.js                     启动页逻辑（主题/端口/service 跳转）
page/app.html                    双模式应用壳（nonce meta 由 Service 注入）
page/app.css                     浅青白 / 青曜深色双主题
page/app.js                      全部交互，无外链、无 innerHTML
scripts/build.ts                 Bun.build → dist/plugin.js
scripts/run-checkin.ps1          UTF-8 BOM；运行时动态找 bun
scripts/register-checkin-task.ps1 注册/卸载每日计划任务
tests/                           9 个测试文件，63 项
dist/plugin.js                   已构建的 Magpie 入口
```

## 3. 自动化验收

命令：

```powershell
& "$env:USERPROFILE\.cache\magpie\bun\1.4.5\magpie-bun.exe" test
```

真实输出：

```
 63 pass
 0 fail
 295 expect() calls
Ran 63 tests across 9 files. [55.32s]
```

| 提示词验收项 | 覆盖位置 |
| --- | --- |
| 余额换算、`/api/token/` 脱敏、日志/列表无明文 | `tests/balance-tokens.test.ts`、`tests/unit.test.ts` |
| `dryRun` 缺省/`true` 从不打签到路径 | `tests/checkin.test.ts` 第 1 项 |
| `302` 不跟随且不泄 Cookie | `tests/checkin.test.ts` 第 3 项 |
| `401` / JS 挑战诊断准确且不改配置 | `tests/checkin.test.ts` 第 4 项 |
| 无 dryRun 成功切 `http_auto` → 409 | `tests/checkin.test.ts` 门禁项 |
| 启动补签 + CLI + 并发锁只签一次 | `tests/checkin.test.ts`、`tests/cli.test.ts` |
| 当天失败后自动补签不再重试 | `tests/checkin.test.ts` |
| UTC+8 同日幂等、断签归 1、可注入时钟 | `tests/checkin.test.ts`、`tests/unit.test.ts` |
| 按协议区分 openai/anthropic/gemini 模型探测 | `tests/probe.test.ts` |
| 探活第 4 次 429 | `tests/probe.test.ts` |
| 24 小时健康时间窗 | `tests/probe.test.ts` |
| `deployTarget` 校验、多 IP 二次确认 | `tests/sync-magpie.test.ts` |
| 模板导入：伪条目展开、codex-relay→codexrelay、不覆盖 | `tests/sync-magpie.test.ts` |
| 本地 Magpie 桩添删、只碰台账 id | `tests/sync-magpie.test.ts` |
| 远端契约同步、剔除 409、非 https/私网拒绝 | `tests/remote.test.ts` |
| 无 Cookie、`Origin: null`/本机代理可读写、缺 token 401 | `tests/http-security.test.ts` |
| API CORS 预检可用，HTML 壳不返回 CORS | `tests/http-security.test.ts` |
| 启动页走 `_magpie/bridge.js` + 外部脚本，无内联 JS | `tests/http-security.test.ts` |
| 页面壳只下发一次性 nonce；nonce 换会话令牌、单次使用、master 不落 HTML | `tests/http-security.test.ts` |
| 站点 origin/baseUrl 强制 https（本机回环除外） | `tests/unit.test.ts`、`tests/remote.test.ts` |
| 响应含 `Referrer-Policy: no-referrer`、CSP 放行 `'self'` | `tests/http-security.test.ts` |
| 双主题、无外链 CDN、外链 `rel="noopener noreferrer"` | `tests/http-security.test.ts` |
| DPAPI 真实 PowerShell 往返、磁盘无明文 | `tests/vault.test.ts` |
| 计划任务包装器动态找 Bun | `tests/cli.test.ts` |

测试全程使用本机随机端口 Mock 上游与 Mock 远端，**没有访问任何真实公益站**。

## 4. 共享 host vs 独立进程

当前选择：**共享 Bun host**（与真实页面插件一致）。`server()` 在 Magpie 的
Bun 进程里 `Bun.serve`，所有 I/O 异步、带超时，请求与定时任务全部包在
`try/catch` 中，没有 sync 阻塞循环。

若改成“独立 `bun` 进程跑 Service、插件只负责页面”：

- 可行：`server()` 只需 `Bun.spawn` 拉起 `bun src/service/standalone.ts`，页面
  仍按 `127.0.0.1:<port>` 访问。
- 代价：
  1. 需要自己处理进程生命周期（Magpie 退出/插件关闭/崩溃重启/orphan），
     Windows 上最好用 Job Object 保证随宿主回收；
  2. 端口冲突与“已有实例”探测逻辑要自己写；
  3. 启动延迟与内存增加（每个插件一个 Bun 进程，约几十 MB）；
  4. host 与 Service 之间需要额外的 token/健康握手，否则页面可能连到旧进程；
  5. 好处只有一个：插件 Service 崩溃不会拖垮宿主进程。

结论：**保持共享 host**；真正需要脱离 host 的补签场景已经由
`src/cli/checkin.ts` + 计划任务覆盖，风险面更小。

## 5. 挂载验收状态

**已执行**（2026-11-29，用户确认后）：

- `magpie plugin add "C:\Users\wy\Desktop\scripts\mgpie-TokenHub"` 成功，
  `magpie plugin list` 显示该目录为 `Welfare Hub` 页面插件；
- Magpie host 自动拉起 Service，监听 `127.0.0.1:4391`；
- 启动页改为官方结构：加载 `_magpie/bridge.js` + 外部 `page/boot.js`，不再使用
  内联脚本（Magpie CSP 会拦截内联脚本，导致卡在“正在连接…”）；
- 页面与 API 使用相对路径，API 路由对允许的 loopback/`null` origin 返回 CORS
  预检头，适配 `magpie web` 的 `/_magpie/plugin/<id>/_magpie/service/` 代理；
- 实测 `GET /`、`/assets/app.css`、`/assets/app.js`、`/api/health` 均为 200；
  桌面与 `magpie web` 均显示“已连接”，UTC+8 日期正确；
- 浅色/深色主题切换均正常，浏览器控制台无错误；
- 已注册计划任务 `MagpieWelfareHubCheckin`（每天 08:05），手动触发一次
  `LastTaskResult=0`，日志显示“自动补签完成：检查 0，成功 0，失败 0”。

当前台账为 0 个站点，因此**没有对任何真实公益站执行签到**。

后续使用建议：

1. 桌面窗口侧边栏 Plugins → **公益站中心**，或浏览器打开
   `http://127.0.0.1:4391/`；
2. 新增一个测试站点，只点 dryRun（不要对真实站点点“执行签到”）；
3. 重启 Magpie，观察 `logs.jsonl` 中启动补签只处理 `http_auto` 站点，且不会
   重试当天已失败站点。

## 6. 已知限制与风险

1. **`provider add` 的 Key 只能走 argv**：实测 0.1.5085 不支持 stdin。日志只记录
   脱敏命令；Key 更新路径优先使用 `provider keys <id> add -`（stdin）。
2. **远端契约以本仓库 `contracts/remote.md` 为准**：远端若给出不同定义，只改契约
   并同步两侧。
3. **Host 校验依赖 Magpie 代理重写**：`magpie web` 反向代理到 Service 时应把
   `Host` 设为 `127.0.0.1:<port>`；若实测不是，需要把代理 origin 加入白名单
   （契约已注明）。
4. **DNS rebinding**：远端 baseUrl 做了字面私网/回环校验，未做 DNS 解析后再校验。
   对公益站这种用户显式填写的地址风险可接受；如需更强可加 DNS 解析校验。
5. **未做 `tsc` 类型检查**：项目零第三方依赖，不引入 TypeScript 包；`bun test`
   与 `bun run build` 作为门禁。Bun 转译不做类型检查。
6. **未对真实站点签到**：签名接口路径默认 `/api/user/sign_in`，可按站点覆盖
   `checkinPath`；遇到 JS 挑战必须切回 `manual_only`。

## 7. 常用命令

```powershell
$bun = "$env:USERPROFILE\.cache\magpie\bun\1.4.5\magpie-bun.exe"

& $bun test                 # 62 项
& $bun run build            # dist/plugin.js
& $bun src/service/standalone.ts   # http://127.0.0.1:4391/
& $bun src/cli/checkin.ts --dry-run

powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\register-checkin-task.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\register-checkin-task.ps1 -Unregister

magpie plugin add "C:\Users\wy\Desktop\scripts\mgpie-TokenHub"
magpie plugin list
magpie plugin rm magpie-welfare-hub
```
