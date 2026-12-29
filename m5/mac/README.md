# Mac 隔离安装与撤回演练

本入口覆盖 M5 的 Mac 安装、配对、可选的桌面同版重启、桌面与扩展升级、回退和恢复官方版。使用全新测试配置、虚构输入和临时独立库。不会安装到日用 Chrome，也不证明通知实际展示、锁屏、休眠或其他设备通过。

## 输入和运行

从仓库根运行。需要 Intel Mac、Node 24、项目 Playwright 对应的 Chrome for Testing、Xcode 命令行工具、系统 Python 3、已解锁的图形会话和已有辅助功能权限。使用项目外的五个绝对路径，依次为以下内容。

1. `BUILD` 为独立构建目录，含 `keepassxc-browser_1.10.5.1_chromium.zip`。
2. `FIXTURES` 为 [M4 验收](../../docs/M4-验收.md) 的 r2 夹具目录，含清单、签名前版、候选和故障版。固定清单与锚，逐项比对构建文件内容和模式，安装使用签名 ZIP 原件。
3. `CRX` 为原始 Web Store 1.10.5.1 的 CRX3 文件。检查固定摘要、商店和扩展签名、官方 ID。解压副本只排除商店校验元数据并向清单补入签名公钥，保留脚本和原生宿主名。
4. `FORMER` 和 `CURRENT` 分别指向官方 2.7.12 和 2.8.0 的 KeePassXC.app。校验签名、开发者和版本，只更换本次私有副本。

```sh
umask 077
node --no-warnings --test m5/mac/tests/*.test.cjs
node --no-warnings m5/mac/run.cjs --offline-check "$BUILD" "$FIXTURES" "$CRX" "$FORMER" "$CURRENT"
node --no-warnings m5/mac/run.cjs --preflight "$BUILD" "$FIXTURES" "$CRX" "$FORMER" "$CURRENT"
```

离线检查不启动任何浏览器或桌面。预检仅启动无扩展的隔离 Chrome，检查策略、加载控件、会话、辅助功能及独占条件。已管理的相关策略或无法判定的状态会阻断演练。预检命令成功仍须核对 `exclusiveNow`。实机运行时须独占 KeePassXC，另有桌面、代理、CLI、遗留端点或互斥标记时会停止。脚本不会关闭、恢复日用应用或执行锁屏和休眠操作。仅在主控明确安排的实机时段选择以下一个入口。

**原演练**在 2.7.12 完全退出后直接升级至 2.8.0，继续验证扩展升级、重载、Chrome 完全退出与重开、故障回退、恢复官方版和隐私清理。此命令不覆盖 KeePassXC 同版重启。

```sh
node --no-warnings m5/mac/run.cjs --run-isolated-macos "$BUILD" "$FIXTURES" "$CRX" "$FORMER" "$CURRENT"
```

**A10 同版重启演练**包含上述全部步骤。首次定制版改密后，正常退出隔离 Chrome 和 KeePassXC，重开同一份 2.7.12 私有副本和同一测试库。复验通过并再次正常退出后，才升级至 2.8.0。每次调用均从全新配置开始，无需先跑原演练。

```sh
node --no-warnings m5/mac/run.cjs --run-isolated-macos-with-desktop-restart "$BUILD" "$FIXTURES" "$CRX" "$FORMER" "$CURRENT"
```

## 证据与异常

管理页检查开发者模式和加载权限，通过私有调试管道执行 Chrome 的 Load Unpacked，未操控原生选目录对话框。先验证官方连接、初写和单次填充，再在管理页重新加载一次并停用保留。该次重载防止 Chrome 159 在下次启动时移除直接停用的临时安装。定制版走单独的原生入口，核对两次独立配对、图标、通知权限、实开无痕窗口、忽略表单和真实改密。

采用 M2 的进程和面板驱动，固定其 JS 与 Swift 源摘要。[KeePassXC 2.7.12 的端点选择](https://github.com/keepassxreboot/keepassxc/blob/2.7.12/src/browser/BrowserShared.cpp)取决于 Qt 临时目录。本机 2.7.12 使用本次专用临时目录，2.8.0 使用已独占的 Darwin 用户临时目录。只接受对应位置，另一位置必须为空。逐次核验进程、锁、内核对端与套接字文件身份，退出只点击确认归属于本次测试进程的 Qt 菜单。若导出时 Qt 原子替换了数据库，丢弃该次导出并重新认证，最多读取四次，绝不为此重发写入。

同版重启须在**同一次运行**中核对以下顺序。单测、原演练或另一次运行的成功记录均不能补足这些证据。

1. `DESKTOP_RESTART_BEGIN` 后出现 `BROWSER_EXIT`、`QT_MENU_EXIT`、`DESKTOP_EXIT`（正常、无信号、退出码 0）和 `CLI_READBACK`。
2. 新进程的 `ISOLATED_DESKTOP` 仍为 2.7.12，内核对端通过。检查 `RUNNING_SEED`、`CUSTOM_ASSOCIATION.newPairings=0`、`CLI_READBACK.uuidMatch=true`、`EXACT_FILL_SEED` 新读且两字段各填一次、`ACTUAL_LOAD_VERIFIED`。
3. 经新代理再读原 UUID 和字段，第二次正常退出并重开库核对后，才记录 `DESKTOP_SAME_VERSION_RESTART`。版本须为 2.7.12，`normalExit`、`newProcess`、`originalBinding`、`originalUuid`、`freshFill` 均为真，`proxyEntries=1`、`newPairings=0`、`writes=0`。随后须有 2.8.0 的 `DESKTOP_UPGRADE` 和下述完整演练结果。

`BEFORE_RELOAD` 和 `BEFORE_EXIT` 均要先有普通与无痕各一条，再检查清空。回退后 `FILES_RESTORED` 仍为待恢复。若原后台未启动，会单列 `AUTOMATIC_RESTART_MISSING_WORKER`，按本机指引从管理页重载后再验证实际脚本、健康、原配对和新页填充。恢复官方版前须停更新器及定制版。检查 `OFFICIAL_RESTORED` 配对与写入均为零、`FINAL_DATABASE_REOPEN`、`CLEANUP.clean=true`、`RESULT_MAC_M5_INSTALLATION.passed=true` 和退出码 0。

只留状态、计数、版本、阶段及相对时间。禁用截图、跟踪和调试日志。错误中的 `module` 1–8 依次对应 run、desktop、browser、credentials、update、materials、proxy-guard 和 M2 desktop。发现 `recoveryRequired=true` 时保留现场，停止重复启动。互斥记录 `$(getconf DARWIN_USER_TEMP_DIR)/kpxc-m2-desktop.active/run` 只含临时目录名。由主控核对本次应用、锁、代理及目录的归属，禁止根据旧 PID 强退、手删未知锁或套接字。
