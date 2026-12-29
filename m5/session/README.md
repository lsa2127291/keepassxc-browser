# M5 隔离会话复验

覆盖 AC-026、AC-040 中的会话部分，对应 A04、A10、A19、A23。使用 Node 24、项目现有 Playwright、完整无头 Chrome for Testing、回环站点和全新测试配置。只接受 SHA-256 为 `ce87f2486960a92e18ad3128ff0178dcae69e6c1e67f3c573c871d40f21ad8ed` 的定制 ZIP。配置根须是项目外已有的私有目录，路径均用本机绝对路径。不要启用跟踪、截图、录屏、预加载模块或调试日志。

## 运行

在仓库根执行。Mac 默认使用 Playwright 的 Chrome for Testing，指定其他测试版本可加 `--chrome`。以下变量分别指向候选包与临时根目录。

```sh
node --test m5/session/tests/session.test.cjs
node m5/session/run.cjs quick MacBook "$ZIP" "$SCRATCH"
node m5/session/run.cjs realtime MacBook "$ZIP" "$SCRATCH"
node m5/session/run.cjs offline MacBook "$ZIP" "$SCRATCH"
```

Windows 在 PC、HC 本机分别执行。先让独立的 Windows 控制器执行只读预检，确认策略和两个自定义消息入口均无冲突。预检必须来自同机同用户，运行期间保持这两个入口无人注册。会话入口只校验预检记录，无法从记录判断机器是否被替换或有其他进程随后注册。以下 PowerShell 示例使用已设置的绝对路径变量，预检文件放在项目外。每轮重新预检，180 秒内完成启动阶段的配置复核。

```powershell
$device = 'PC'  # HC 上改为 HC
node m5/windows/run.cjs preflight $device --chrome "$CFT" | Set-Content -Encoding utf8 -Path "$PROOF"
if ($LASTEXITCODE -ne 0) { throw 'preflight blocked' }
node m5/session/run.cjs realtime $device "$ZIP" "$SCRATCH" --chrome "$CFT" --preflight "$PROOF"
```

- `quick` 用真实提交和面板检查跨模式操作、延期后的绝对截止时间、重载与退出清理。立即关窗重开，不验证第 8、10、20 分钟。可在 Mac 加 `--portable` 验证 Windows 使用的内存模拟端。
- `realtime` 先做重载与退出测试。以第一条无痕记录实际创建时刻为零点，30 秒内提交无痕三条、普通一条。第 2 分钟关闭最后一个无痕窗口，第 8 分钟核对每模式一次匿名 API 调用，第 9 分钟重开，在弹窗双击第二条延期，再从普通弹窗清空普通项。保持弹窗关闭，分别观察另外两条和延期项在第 10、20 分钟到期，计时从各自首次暂存开始。
- `offline` 全程断连，四条都不处理，观察至各自第 10 分钟到期。无延期结论。

Mac 在恢复时才在临时配置中登记 M1 模拟宿主。路径过长或 Node 路径含空白时改用内存模拟端。Windows 在断连检查后仅替换临时工作线程的 `connectNative` 测试端口，处理模拟关联与空库读取，不操作注册表。两种方式均核对模拟端写请求为零。测试代码不直接写入会话存储，不改 ZIP、解包文件或时钟。提交、延期和清空均通过真实表单和弹窗触发。

## 证据范围

标准输出为脱敏 JSONL。退出码 0 表示所选脚本通过，1 表示实测不符，2 表示受阻。检查 `CLEANUP` 和 `END`，中断或缺少终态不得按通过记录。浏览器策略、无痕授权、图标固定、忽略规则和调试开关均针对本次测试配置。检查真实弹窗 DOM、可访问树、图标 API 像素、扩展存储、控制台及退出后的扩展存储文件。磁盘仅检索 UTF-8 和 UTF-16LE 明文标记。观察器失效即停止采信。

`NOTIFICATION_API` 区分调用、接受与拒绝，`MERGED` 记录相对首条暂存的时刻。系统实际展示和点击、锁屏、睡眠、锁库后面板收起、桌面端写库、日常忽略项及真实工具栏目视核对均未由本入口验证。它们不计入脚本通过项，也不据此判定 M5 通过。
