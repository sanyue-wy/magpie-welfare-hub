# scripts/e2e — ego-browser 回归脚本

用 `ego-browser` 对**隔离测试实例**做真实浏览器回归：按钮 → 请求 → 状态码 → UI 三态。

## 1. 启动隔离实例（绝不碰真实 4391）

```powershell
$env:MAGPIE_WELFARE_HUB_DATA_DIR = Join-Path $env:TEMP "wh-e2e-$(Get-Date -Format yyyyMMddHHmmss)"
$env:MAGPIE_WELFARE_HUB_PORT = "14391"
$env:MAGPIE_WELFARE_HUB_NO_CATCHUP = "1"
bun run start
```

`MAGPIE_WELFARE_HUB_NO_CATCHUP=1` 会向 `createApp` 传 `startCatchup: false`，
测试实例不会在启动 50ms 后触发补签。测试结束后删除 `$env:MAGPIE_WELFARE_HUB_DATA_DIR`。

## 2. 跑回归

```powershell
ego-browser nodejs -e "await import('file:///C:/Users/wy/Desktop/scripts/mgpie-TokenHub/scripts/e2e/run-e2e.mjs')"
```

脚本自己创建 TaskSpace、跑完全部用例、打印 JSON 报告，最后 `finish()` 关闭空间。

用例 16（Service 重启自愈）需要真的杀掉再拉起 14391，单独跑：

```powershell
echo $env:MAGPIE_WELFARE_HUB_DATA_DIR > "$env:TEMP\wh-e2e-current.txt"
ego-browser nodejs -e "await import('file:///C:/Users/wy/Desktop/scripts/mgpie-TokenHub/scripts/e2e/run-reconnect.mjs')"
```

`run-reconnect.mjs` 自己从 `netstat` 解析 14391 的 PID，校验命令行含 `standalone.ts`
且数据目录名含 `wh-e2e-` 才 `taskkill /F`，然后以同一数据目录重启；全程拒绝 4391。
`ego-browser nodejs` 不继承 shell 环境变量，所以数据目录通过上面的标记文件传递。

## 3. 覆盖的用例

| # | 用例 | 断言 |
| --- | --- | --- |
| 1 | 首屏加载 | `#conn` = 已连接，0 console error / exception |
| 2 | 识别站点 | `POST /api/sites/discover` 200，识别结果渲染，`create-draft` 解禁 |
| 3 | 识别失败（http 非回环） | 前端直接拦截，**不发出** `POST /api/sites` |
| 4 | 创建草稿 | `POST /api/sites` 201，进入第 2 步，凭据面板渲染 |
| 5 | 粘贴 cURL | `POST /api/auth/parse-curl` 200，只显示「是否识别到凭据」 |
| 6 | 令牌面板 | 无凭据 / 无兼容接口 / 读取失败三种文案互不混淆 |
| 7 | 保存站点 | `PATCH /api/sites/:id` 200，弹窗关闭，列表自动刷新 |
| 8 | 刷新余额 | `GET /api/sites/:id/balance` 有明确状态码，失败有 toast |
| 9 | 人工打卡 | `POST /api/sites/:id/manual-checkin` 200，卡片「已打卡」+ 连续天数 |
| 10 | 站点筛选与空结果恢复 | 快捷筛选、搜索无结果状态、清除筛选后恢复卡片 |
| 11 | 次要操作展开 | 更多操作默认收起，展开后可见站点工具 |
| 12 | 模型目录 | 无 API Key → 409 `api_key_missing`，toast 可读 |
| 13 | 编辑 → http_auto | dryRun 失败时保留 manual_link，且**在同一个 toast 里说明原因** |
| 14 | 删除站点 | 页面内 `<dialog>` 确认（不是 `window.confirm`），`DELETE` 200，卡片消失 |
| 15 | 主题切换 | `data-theme` 变化 |
| 16 | 连点保护 | 连点 3 次「刷新」只发出 1 个 `GET /api/overview` |
| 17 | 设置保存 | `PUT /api/settings` 200 |
| 18 | Service 重启自愈 | 由 `run-reconnect.mjs` 完成：杀掉 14391 → `#conn` 变「等待本地 Service 重启…」→ 重启后自动重载回「已连接」且写入 `welfare-recover-at`；`run-e2e.mjs` 里的同名用例只做只读观测，Service 仍在时记为 skipped |

## 4. 安全约束

- 脚本在**页内**就地脱敏：只回传方法、路径、状态码、错误码，以及响应 JSON 的字段名；
  `Authorization` / `Cookie` / `token` / `sk-` / JWT 一律替换为 `<redacted>`。
- 不读取粘贴框 `textarea` 的值，不对令牌页或凭据弹窗截图。
- 只被动观察页面自己发出的请求，不主动 fetch 上游，不点签到 / 生成令牌等写按钮。
