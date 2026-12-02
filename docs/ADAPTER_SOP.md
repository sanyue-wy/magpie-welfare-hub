# ADAPTER SOP — 新增 / 移除适配器

本文件是 `src/service/adapters/**` 的唯一操作手册。适配器 id 是**开放字符串**
（`AdapterId = string`），旧六值 `new-api / xingchiapi / one-api / veloera /
sub2api / custom` 仍是内建值。所有内置/插件都在 `registry.ts` 的**显式 import
清单**中登记，**不扫目录**。

## 1. 目录两层

```
src/service/adapters/
  registry.ts                      # 显式注册表 + adapterFor/isBearerSite/isAdapterMissing
  sentinel.ts                      # fail-closed 哨兵（未注册 id）
  types.ts                         # SiteAdapter / DiscoverySnapshot / CaptureHints
  util.ts                          # 共享解析小工具
  families/<family>/index.ts       # 共享线协议的 family（如 new-api、sub2api）
  plugins/<id>/{index.ts,fixture.json,adapter.test.ts}   # 单个后端插件
```

- **family**：多个站点共用一套 wire contract（new-api 系）。`families/new-api` 导出
  `newApiAdapter` 与 `deriveFamily(id, extra)`；占位 id 由 `deriveFamily` 派生。
- **plugin**：单一后端，自带脱敏 `fixture.json` 与 `adapter.test.ts`。

### 为什么 `new-api-session` 是独立 family

`families/new-api-session`（New-API 的 Cookie 会话 fork）展开 `newApiAdapter` 后覆盖鉴权链，
**不要**把它合并回 `new-api` 或改成 `new-api` 上的开关：三处差异各自会改变请求行为——刷新触发
条件不同（Cookie、无 refresh token，且首次可能还没有 Bearer）、`checkinPath` 默认值不同
（`/api/user/checkin` vs `/api/user/sign_in`）、签到状态端点不同（`GET /api/user/checkin?month=`）。
若让经典 New-API 站也去 `POST /api/user/auth/refresh`，会得到 404。两者仅共享余额/令牌等线协议。

## 2. 注册与解析

- 注册：`registry.ts` 里具名 import + 加入 `BUILTINS`（或生成式插件加入
  `PLUGIN_ADAPTERS`）。`registryAdapters()` 的顺序即 **discover 探测顺序**。
- `adapterFor(id)`：
  - 已注册 id → 该适配器；
  - `undefined` / `"custom"` → 通用 New-API 兼容适配器（**可解析**）；
  - 其他未注册 id → `missingAdapter` 哨兵（**fail-closed**）。
- `isAdapterMissing(id)` 供 `SiteView.adapterMissing` 使用（前端据此渲染降级卡）。

### fail-closed 语义（S3-D1）
未注册 id **绝不**回落去打 New-API（或任意）路径。哨兵的每个请求/解析方法都抛
`ApiError(409, "adapter_missing", …)`；余额 / 签到 / 目录一律失败且返回清晰错误，
**不**参与 `markAuthFailure` / `needs_relogin`。存储里的 `siteType` **原样保留**，
重新安装插件后站点自动恢复。

## 3. 探测：单快照 + 预算（S3-D6）

`discover.ts` 构造**一份** `DiscoverySnapshot`（`/api/status` 1 次；仅 404 时补
`/setup/status` 1 次，总预算 2），然后：

1. 先看显式自报字段（`site_type` / `siteType` / `system_type` / `backend_type`）——
   命中任一 `SiteAdapter.explicitIds` 即返回其 id；
2. 否则按 `registryAdapters()` 顺序调用 `adapter.match(snapshot)`，首个 `true` 即其 id；
3. 全部未命中 → `custom`。

**适配器不得自己发请求**。新增探测只实现纯函数 `match(snapshot): boolean`。

## 4. 脚手架：`bun run adapter:new <id>`

- 生成 `plugins/<id>/{index.ts,fixture.json,adapter.test.ts}` 三件套并在 `registry.ts`
  标记块内登记（`/* adapter:registry:start */ … /* adapter:registry:end */`）。
- 生成的适配器是 **New-API 兼容占位**（`verified: false`）+ 可通过的单测，故
  `adapter:new` 之后 `bun test` 立即为绿。
- 约束：`<id>` 须匹配 `^[a-z0-9][a-z0-9_-]{1,31}$`；已存在或已登记则**拒绝**（幂等）；
  失败自动**回滚**插件目录。

## 5. 一键拔除：`bun run adapter:remove <id>`

反登记（移除 import 行与数组项）并删除 `plugins/<id>/`。幂等：重复执行干净退出；
若目录已删但登记残留也能修复。**不会**触碰 `families/`。

## 6. `verified` 门槛（S3-D7）

`verified: true` 只给**对真实站点实测过线协议**、且随插件提交了**脱敏 fixture**
的适配器。当前：`new-api`、`xingchiapi` 为 `true`；`new-api-session` 与 `toter` 仅
balance 已实测、checkin 仍 `pending`（签到动作未在真实站点执行过）；其余占位保持
`false`。新增真站
适配器时，先把观测到的请求/响应按脱敏规则（去除 token/key/cookie 原值）落成
`fixture.json`，再在 `adapter.test.ts` 里断言解析形状，最后才置 `verified: true`。

## 7. 校验清单（提交前）

- `bun test` 绿（含新插件自带单测）。
- `adapter:new <id>` / `adapter:remove <id>` 往返后 `bun test` 仍绿、无悬空 import。
- 未注册 id 走 `adapter_missing`，且**未**对任何后端发起鉴权请求。
- 契约同步：`contracts/api.md` 的 `SiteView.adapterId/adapterMissing` 与错误码。
