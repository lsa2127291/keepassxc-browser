# M5 注册补存复验

用 Node 24、项目已有的 Playwright 与完整无头 Chrome for Testing，在新配置中加载指定的定制 ZIP。复用 `m5/session` 的预检、解包、进程和脚本校验、表单、面板及隐私检查，使用 `m1/browser.cjs` 的回环站点和工具栏。只接受 SHA-256 为 `ce87f2486960a92e18ad3128ff0178dcae69e6c1e67f3c573c871d40f21ad8ed` 的包。

## 运行

在仓库根执行。`ZIP` 指向受测包，`SCRATCH` 指向项目外本机已有的私有目录。所有路径用绝对路径。每轮全新配置，两个专用入口 `org.keepassxc.registration_m1` 和 `org.keepassxc.browser_maintenance` 必须全程未注册。同机禁止并行桌面测试。勿开启 Node 预加载、调试、跟踪、录屏或截图。

Mac 默认选用 Playwright 的 Chrome for Testing，也可以通过 `--chrome` 指定完整测试版可执行文件。

```sh
node --no-warnings m5/recovery/run.cjs MacBook "$ZIP" "$SCRATCH"
```

Windows 在 PC 和 HC 分别执行，`CFT` 指向完整测试版的 chrome.exe，`PROOF` 指向项目外本轮专用的预检 JSONL。与 [会话复验](../session/README.md) 相同，要求同机同用户重新生成只读预检，180 秒内完成启动校验。复验命令只核对记录和浏览器版本，不操作注册表，无法从记录发现随后发生的注册或跨机替换。

```powershell
$device = 'PC'  # 在 HC 上填 HC
node --no-warnings m5/windows/run.cjs preflight $device --chrome "$CFT" | Set-Content -Encoding utf8 -Path "$PROOF"
if ($LASTEXITCODE -ne 0) { throw 'preflight blocked' }
node --no-warnings m5/recovery/run.cjs $device "$ZIP" "$SCRATCH" --chrome "$CFT" --preflight "$PROOF"
```

## 证据

仅在本轮工作线程中将凭据端口 `browser.runtime.connectNative` 接到内存模拟端。重连、关联、确认、重查及移除都用真实弹窗和浏览器指针事件。端点按实际收到的 `set-login` 计数，按解密出的请求新增，按原站新查询返回。输入仅在内存中比对。各例使用不同虚构账号，共用本轮模拟库。每次注册均要求一次 POST、303 跳转并关页、恢复前保留一条、首次确认前零写。各例结束再开面板，核对待存数为零、无新写和条目差量不变。

| JSONL 中的场景 | 预期 |
| --- | --- |
| disconnected、locked | A01 断连、锁库分别恢复，单击新增，确认前、核实后和重开差量为 0、1、1。断连组另测关联后拒读不能新增 |
| drop | A07、A15 同位置双击，已写丢回执，真实等待 30 秒。拒读及再核对时保留待核实，恢复读取后查回移除，始终一次写请求 |
| cancel | A07 返回成功却未新增，再核对仍待核实，人工移除，条目差量零 |
| failed | A07 明确失败，排障及未写入复选框均确认后才可重试，两个独立授权只新增一条 |
| hold-read、hold-write | A15 在写前复核响应前放弃，释放响应后零写。已发送再移除，迟到完成后新增一条，待存不复活 |

仅保留脱敏 JSONL。退出码 0 要求七个 `CASE`、`MEMORY_TOTALS`、成功的磁盘检查、`CLEANUP.removed=true` 和 `END.execution=PASS` 完整。1 为实测不符，2 为受阻。缺终态不能按通过记录。磁盘检查只覆盖退出后的扩展本地和同步存储中 UTF-8、UTF-16LE 明文标记。真实原生通信、KeePassXC 及实库落盘重开、双窗口竞争和过期仍需另测。本入口不能关闭 A01、A07、A15 全项或 M5。
