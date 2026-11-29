# contracts/api.md — Magpie 插件契约与本机探测结论

本文件是 `magpie-welfare-hub` 的唯一接口契约。所有模块只依赖本文件与
`contracts/remote.md`，不得自行扩展 manifest 或 API 形态。

## 1. 本机环境探测（2026-11-29）

| 项目 | 实测值 |
| --- | --- |
| Magpie | `magpie 0.1.5085` |
| Magpie CLI | `C:\Users\wy\AppData\Local\Programs\magpie\magpie.exe` |
| 用户配置目录 | `C:\Users\wy\.config\magpie\`（不是 `~/.config` 以外的假设路径） |
| 插件包目录 | `C:\Users\wy\.config\magpie\plugins\`（`package.json` + `node_modules` + `dist/*.tgz`） |
| 插件数据 | 每个插件自己决定；本插件用 `%APPDATA%\magpie-welfare-hub\` |
| Magpie 内置 Bun | `%USERPROFILE%\.cache\magpie\bun\<version>\magpie-bun.exe`；实测 `1.4.5`、`1.4.4` 共存 |
| PATH 中的 bun | 无（`where bun` 失败） |
| 真实页面插件样例 | `@magpie-community/page-fingerprint@0.2.3`（已安装） |
| 插件安装命令 | `magpie plugin add <name | npm | git | path>` |

### Bun 探测规律（写入 `scripts/run-checkin.ps1`）

1. `$env:MAGPIE_BUN` 显式指定时优先；
2. `$env:USERPROFILE\.cache\magpie\bun\*` 下按版本号数值降序取第一个
   `magpie-bun.exe`（例如 `1.4.5` 先于 `1.4.4`，不能按字符串排序）；
3. `%LOCALAPPDATA%\Programs\magpie` 下递归找 `bun.exe` / `magpie-bun.exe`；
4. PATH 中的 `bun.exe`；
5. 全部失败：把带时间戳的明确错误追加到
   `%APPDATA%\magpie-welfare-hub\checkin-task.log`，退出码 2，绝不静默。

## 2. 页面插件 manifest（以真实包为准）

`page-fingerprint@0.2.3` 的 `package.json` 实测结构：

```json
{
  "type": "module",
  "main": "dist/plugin.js",
  "magpie": {
    "page": {
      "title": "Fingerprint",
      "titles": { "zh": "模型指纹" },
      "file": "page/index.html",
      "service": { "port": 3488, "option": "port" }
    },
    "actions": [],
    "options": { "port": 3488 },
    "permissions": []
  }
}
```

结论：

- `magpie.page.file` 是 Magpie 窗口内加载的启动页；它是沙箱 frame，负责导航到
  Service。
- `magpie.page.service` 声明本机 Service；`option` 指向 `magpie.options` 中的
  端口开关，用户可在插件设置里改端口。
- `magpie.permissions` 是**页面通过 `magpie.read` 读取宿主数据的白名单**，不是
  OS 能力声明。本插件页面只访问自己的 Service，不需要任何宿主读取权限，因此
  固定为 `[]`（与真实页面插件一致）。禁止臆造 `fs` / `net` 等权限名。
- 页面插件没有 `contributes`、`activationEvents` 等字段。

### Service 入口契约

真实包 `dist/plugin.js` 的导出：

```js
export default {
  id: "magpie-fingerprint",
  server: async (input, options = {}) => {
    // 幂等启动 Bun.serve，返回 {}
    return {};
  },
};
```

本插件遵循同一形态：`src/service/index.ts` 默认导出
`{ id: "magpie-welfare-hub", server }`。`server()` 必须幂等：Magpie 可能多次
调用；失败后可重试。Service 使用 `Bun.serve`，只监听 `127.0.0.1`。

### 端口与主题信号（实测 boot.js）

`page-fingerprint` 的 `page/boot.js` 在 `magpie web` 中读取
`window.magpie.service`（Magpie 提供的带 token 反向代理地址）；桌面窗口没有该
值，于是把 frame 导航到 `http://127.0.0.1:<port>/`。随后：

```js
const theme = await window.magpie?.ready; // { dark: boolean, lang: string }
url.searchParams.set("theme", theme.dark ? "dark" : "light");
if (theme.lang) url.searchParams.set("lang", theme.lang);
location.replace(url.href);
```

**主题信号结论**：不是 `postMessage`，也不是只靠 `prefers-color-scheme`。宿主在
启动页把 `theme=dark|light` 与 `lang` 写进 Service URL；Service 原样服务 HTML，
页面 JS 读取 `location.search`。`prefers-color-scheme` 仅作为独立浏览器访问时的
兜底。语言同样来自 `lang`。

`uiOrigin` 参数由启动页写入，Service 把它加入 CSP 的 `connect-src` / 各 fetch
指令（与 `page-fingerprint` 一致），用于 `magpie web` 的不透明 frame。

## 3. Service HTTP 契约

### 页面分层

- `page/index.html` 是 Magpie 加载的**启动页**（`magpie.page.file`），先加载
  `_magpie/bridge.js`，再由外部 `page/boot.js` 做主题/端口解析与
  `location.replace(serviceUrl)`。**不得使用内联脚本**：Magpie 的 CSP 会拦截，
  页面会一直停在“正在连接…”。
- Service 在 `/` 与 `/index.html` 返回 `page/app.html`，把
  `__PLUGIN_NONCE__` 替换成一次性页面 nonce（60 秒有效，用后即焚）；
  `/assets/app.js`、`/assets/app.css` 由 Service 从 `page/` 读取。
- `page/app.html` 的 CSS/JS 与页面内的 API 调用全部使用**相对路径**。`magpie web`
  会把 Service 代理到 `/_magpie/plugin/<id>/_magpie/service/`，根路径
  `/assets`、`/api` 会绕过代理；相对路径在桌面根路径与 web 代理前缀下都成立。
- 页面 JS 读取 nonce 后调用 `POST /api/session` 换取 24 小时会话令牌，只存在
  内存中；长期 master token 绝不写入 HTML。这样未鉴权的页面壳不会泄露 bearer。
- `main` 指向 `dist/plugin.js`（由 `bun run build` 生成）；开发时也可直接用
  `src/service/index.ts`。

### 监听与主机

- 仅绑定 `127.0.0.1`，端口来自 `options.port` → `MAGPIE_WELFARE_HUB_PORT` → `4391`。
- 所有请求校验 `Host`（去端口、去方括号后）必须是 `127.0.0.1`、
  `localhost` 或 `::1`，否则 `403 host_not_allowed`。
- 不读取、不设置 `Cookie`；不返回 `Set-Cookie`。

### 鉴权

- 每个 Service 启动时从 vault 取/生成 master token（32 字节随机，base64url），
  只在该次进程闭包内保存；**master token 永不写入页面 HTML**。
- 页面壳 `/` 由 Service 注入一次性 nonce（60 秒、单次使用）。页面 JS 用
  `POST /api/session {nonce}` 换取 24 小时会话令牌，令牌只保存在页面内存。
  会话令牌随进程重启失效。
- `/api/*` 需要令牌，只接受请求头 `X-Plugin-Token: <token>`。令牌可以是
  master token（测试/自动化）或有效会话令牌；**不再支持 `?token=`**。
- 比较 master token 使用恒定时间比较；缺失/错误返回 `401 unauthorized`。
- `/api/session` 不需要令牌，但要求 nonce 未过期且未被使用；失败返回
  `401 invalid_nonce`。它只回 session token，不回 master token。
- `/api/health` 不需要令牌，仅返回 `{ok, app, version, protocol}`。
- `Origin` 校验：缺省、`null`、与自身 origin 相同，或任意本机回环 origin
  （`magpie web` 代理，如 `http://127.0.0.1:45200`）放行；其他 `403
  origin_not_allowed`。Host 校验仍只允许回环，因此不会因放宽 Origin 而接受
  公网来源。
- `magpie web` 的 iframe 是 opaque origin（`Origin: null`），带
  `X-Plugin-Token` 和 JSON 的请求会触发 CORS 预检。`/api/*` 对所有允许的
  origin 返回 `Access-Control-Allow-Origin`、方法、`Content-Type`、
  `X-Plugin-Token` 与 `OPTIONS 204`；**HTML 壳与静态资源不返回 CORS**，避免
  沙箱页面读取 nonce。

### 响应头

所有响应：

```
Referrer-Policy: no-referrer
X-Content-Type-Options: nosniff
Cache-Control: no-store
```

HTML 额外：

```
Content-Security-Policy: default-src 'self' http://127.0.0.1:<port> [uiOrigin];
  script-src 'self' http://127.0.0.1:<port> [uiOrigin];
  style-src 'self' http://127.0.0.1:<port> [uiOrigin];
  img-src 'self' data:;
  connect-src 'self' http://127.0.0.1:<port> [uiOrigin];
  form-action 'none'; base-uri 'none'; object-src 'none'
```

`uiOrigin` 必须是 `http:`/`https:` origin，无凭据、路径、查询，否则忽略。
无外链 CDN、无内联脚本。

### API 一览

所有请求/响应 `application/json; charset=utf-8`。错误体：
`{ "error": { "code": string, "message": string, "detail"?: unknown } }`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 无鉴权健康检查 |
| POST | `/api/session` | 无鉴权；一次性 nonce 换 24h 会话令牌 |
| GET | `/api/overview` | 站点数、余额汇总、健康数、最近日志 |
| GET | `/api/sites` | 台账（不含 key，含 `hasKey`、余额/健康摘要） |
| POST | `/api/sites` | 新增站点；`apiKey` 只写 vault |
| PATCH | `/api/sites/:id` | 修改站点；`apiKey` 只写 vault |
| DELETE | `/api/sites/:id` | 删除站点及本地密钥 |
| POST | `/api/sites/:id/checkin` | `{dryRun?: boolean, note?: string}`，**默认 dryRun=true** |
| POST | `/api/sites/:id/manual-checkin` | 人工打卡 `{note?: string}`（UTC+8 幂等） |
| GET | `/api/sites/:id/balance` | `/api/user/self` 换算 |
| GET | `/api/sites/:id/tokens` | `/api/token/` 脱敏列表 |
| POST | `/api/sites/:id/models` | 按协议拉模型列表（不耗额度） |
| POST | `/api/sites/:id/probe` | 最小 Token 探活；body 必须 `{confirm:true, model?}` |
| POST | `/api/import/template` | `{template: object}` 或 `{path: string}`；路径仅限数据目录内 |
| GET | `/api/settings` | 非敏感设置 + `hasRemoteToken` |
| PUT | `/api/settings` | 修改设置；`remoteToken` 只写 vault，`clearRemoteToken:true` 清除 |
| GET | `/api/magpie/providers` | 实时 `magpie providers`（脱敏） |
| POST | `/api/magpie/sites/:id/add` | 只把台账内站点加入本机 Magpie |
| DELETE | `/api/magpie/sites/:id` | 只移除台账内站点 |
| POST | `/api/remote/sync/:id` | 推送单个站点到 transfer-station |
| DELETE | `/api/remote/sites/:id` | 从远端移除 |
| GET | `/api/logs` | 最近日志（已脱敏） |
| GET | `/api/env` | bun 探测结果、目录、版本（无凭据） |

### 站点字段

```ts
interface Site {
  id: string;            // ^[a-z0-9][a-z0-9_-]{1,31}$
  remoteId: string;      // 同正则，默认 id
  name: string;
  origin: string;        // http(s)，携带 Key 的站点必须 https（仅本机回环可用 http）
  baseUrl: string;       // 与 origin 相同或显式覆盖；同样 https-only；远端推送须 https 公网
  siteType: "new-api" | "one-api" | "veloera" | "sub2api" | "custom";
  proto: "openai" | "anthropic" | "gemini";
  checkinMode: "manual_only" | "http_auto" | "none"; // 默认 manual_only
  deployTarget: "local_only" | "remote_only" | "both"; // 创建时必须显式给出
  quotaPerUsd: number;   // 默认 500000
  checkinPath?: string;  // 默认 /api/user/sign_in
  userId?: string;       // 仅用于 New-Api-User 请求头（非密钥）
}
```

`apiKey` 绝不写入 `sites.json`；vault 内以 `siteKeys[id]` 保存。

## 4. 数据文件（`%APPDATA%\magpie-welfare-hub\`）

| 文件 | 内容 |
| --- | --- |
| `sites.json` | 站点台账（无密钥） |
| `settings.json` | 探测频率、远端隧道参数 |
| `checkins.json` | 每日签到/打卡记录、连续天数 |
| `health.json` | 模型列表、最近成功时间、归零标记 |
| `probes.json` | 每小时探活时间戳 |
| `balances.json` | 每日余额快照（用于“今日变动”） |
| `logs.jsonl` | 脱敏日志 |
| `vault.bin` | DPAPI(CurrentUser) 加密的 JSON 凭据 |
| `vault.bin.bak` | 上一次 vault |
| `checkin.lock` | 补签文件锁 |

初始化时用数组参数调用：

```
icacls <dataDir> /inheritance:r /grant:r <domain\user>:F
```

## 5. 凭据与 DPAPI

`vault.bin` 是 PowerShell DPAPI 加密后的二进制；明文 JSON 结构：

```ts
{
  siteKeys: Record<string, string>, // 站点 API Key
  remoteToken?: string,             // X-Welfare-Token
  uiToken?: string                  // 页面/Service 令牌
}
```

PowerShell 固定脚本（不把明文放进命令行参数）：

```powershell
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security
$in=[Console]::In.ReadToEnd().Trim()
$plain=[Convert]::FromBase64String($in)
$cipher=[System.Security.Cryptography.ProtectedData]::Protect($plain,$null,'CurrentUser')
[Console]::Out.Write([Convert]::ToBase64String($cipher))
```

解密用 `Unprotect`。明文与密文只走 stdin/stdout；原子写（tmp → rename）并保留
`vault.bin.bak`。

## 6. 共享 Bun 进程约束

- 网络 `AbortSignal.timeout(15000)`；CLI `Bun.spawn` 30 秒超时并 `kill()`。
- 所有定时器、请求、后台补签都 `try/catch`，不产生未捕获拒绝。
- 只用异步 `fs/promises`、`Bun.spawn`；禁止 `readFileSync` 循环、`spawnSync`。
- `vault.bin` 以操作作用域解密：一次批量操作/请求周期内 `withVault()` 一次，
  结束即释放，不缓存到模块级。
- 独立进程方案评估见 `docs/REPORT.md`。
