# KeePassXC-Browser · 凭据补存与升级保护

这是基于官方 1.10.5.1 的非官方 Chromium 定制版。[三机发布前验收](docs/M5-验收.md)已经通过。首版标识为 `custom-1.10.5.1-r1`，修复包有 202 个文件，与 12 月 29 日日用候选的扩展版本号相同。请在[本 Fork 的正式发布页](https://github.com/lsa2127291/keepassxc-browser/releases)核对标签和受保护提交，再按[独立核验说明](.github/release/README.md#独立核验)验证包与来源证明。三台日用设备仍保留原候选。下方保留上游的下载和开发说明。

[首版手动发布流程](.github/release/README.md)默认关闭。启动前须核对三机验收记录并单独审批受保护提交。合并源码不会自动发布或更新设备。

## 三机首次连接

三台电脑均保留并停用了官方版。每台需单独打开并解锁 KeePassXC，点击 Chrome 工具栏上的 **KeePassXC-Browser · 凭据补存 M2**，选择「连接」或「前往关联」，在 KeePassXC 中确认新关联。建议为每台起不同的名称。原网站设置已在各机本地迁移，原版的配对密钥不随设置迁移。

请保持开发者模式开启，不要移动或删除稳定目录。若要切回官方版，先处理普通及无痕窗口中的待保存记录，在 `chrome://extensions` 停用定制版，停止并禁用本机更新任务，再启用保留的官方版。不要同时启用两个版本。任务名称、目录和实测状态见 [M5 验收记录](docs/M5-验收.md)。

三机的本地更新器已启用 [GitHub CLI 认证查询](m4/README.md#可选的-github-登录)。GitHub 登录用于读取公开更新状态，与 KeePassXC 配对相互独立。未启用正式自动分发。

## M5 三机隔离验收

下列演练仅使用独立临时配置、虚构账号和专用测试库。三台日用设备已有定制宿主，不能直接在这些入口上运行需要独占的隔离演练。

1. 先核对[签名演练材料及信任锚](m3/GATE.md)，分别在 [MacBook](m5/mac/) 和 [Windows PC、HC](m5/windows/) 做本机预检。遇到策略限制、已有定制宿主或无法识别的进程时停止相应操作。
2. 在两个定制宿主都未注册时，分别运行[注册补存与丢回执检查](m5/recovery/)和[浏览器会话检查](m5/session/)。会话检查用 `realtime` 验证延期，用 `offline` 另测不处理时的到期。按 2026-12-29 确认的验收范围，操作系统锁屏、休眠和唤醒以及 Windows 系统通知均为可选检查。12 月 30 日另免除 PC 和 HC 的 A20 工具栏实屏检查。MacBook 的通知展示与点击、三机的提醒逻辑与面板操作仍须实测。KeePassXC 锁库、取消解锁以及浏览器后台停止后的恢复仍须验证。
3. 在独占的隔离环境演练官方版和定制版切换。Mac 选含同版重启的入口，Windows 同时提供 `--official` 和 `--upgrade`。先配对并保留官方版，再停用它并安装定制版。桌面重启、升级和扩展回退后都要复验配对及填充。最后停用定制版和更新程序，撤销测试入口，验证原官方连接并核对清理结果。

在仓库根目录用 Node 24 运行 `node --no-warnings --test m5/*/tests/*.test.cjs` 可检查验收工具本身。实机记录另列，不以脚本单项通过判定三机交付。

## M4 本机升级演练

沿用 M2 的扩展名称、清单版本和固定 ID。[独立更新器](m4/README.md)先按 C-007 校验每版独立预置的信任锚、签名、来源和序号，等待使用稳定目录的浏览器自然退出。新版本启动后由独立维护宿主接收就绪回执。仅恢复文件时仍显示待恢复，需在原隔离配置实际重新加载并复验通信、配对和填充。维护状态只进图标和面板。正式自动合并和分发保持关闭，设备验收另见 [M4 验收记录](docs/M4-验收.md)。

- `npm run test:m4` 运行契约、边界和故障测试。`npm run test:m4:integration` 在 macOS 或 Linux 的独立测试副本中使用 Chrome for Testing、真实维护宿主、独立监测进程、模拟凭据宿主和回环站点。未设置 `M1_OUTPUT` 时在临时目录构建，也可传入本次构建的 Chromium ZIP 绝对路径。该流程会真实等待 60 秒启动超时，保留同一个临时浏览器配置直至回退复验结束。
- 在独立信任渠道取得演练锚、指纹和已有序号后，用 `npm run test:m4:integration -- --verified "$BUNDLE" "$ANCHOR" "$PIN" "$FLOOR"` 直接测试经 M3 签名的候选。用 `npm run m4:fixtures -- --verified "$BUNDLE" "$ANCHOR" "$PIN" "$FLOOR" "$OUT"` 生成可供独立设备演练的三版目录。所有路径均为绝对路径，`OUT` 是项目外已有的空目录。不要从下载目录或生成的摘要反推信任指纹。
- [门禁及测试包说明](m3/GATE.md)区分签名前自动回归、已签名候选的独立复验和三机真实桌面验收。准备后续脚本更新时，先按说明生成版本化后台入口，再重新构建和回归。

## M3 仓库侧演练

M3 增加[稳定版跟踪](m3/SYNC.md)、[只读合并检查](m3/GATE.md)和[签名演练与独立验包](docs/M3-验收.md)。工作流默认关闭。只读同步检查与演练发布现在都要求本次候选的 M4 契约和实包浏览器回归通过。

使用 Node.js 24、Git、归档工具和隔离的 Playwright Chromium、Firefox。依赖准备和信任锚交接见[M3 复验说明](docs/M3-验收.md)。`npm run test:m3` 运行快速正反例。`npm run m3:rehearse -- "$OUT"` 在项目外空目录保留演练包、签名证明、独立公钥和状态记录。验包者须从独立渠道取得可信指纹，再运行 `npm run m3:verify`。不要把整份输出目录当作可信下载源。

## M2 试用范围

- 覆盖可识别的注册、登录、改密、重置、分步账号和右键主动保存。分步账号最多保留 2 分钟，不计入待保存条数。聚焦密码框只检查状态。本人提交时若仍锁库，同一模式、同一实际来源 5 分钟内最多自动请求一次解锁。
- 锁库、断连或原提示无法完成时，打开提交时所用模式的工具栏面板。核对来源、账号、目标库及条目后，再确认新增或指定更新。网站结果未知时请自行核实。写入待核实时先检查桌面端，不能据此重复发送。
- 普通与无痕分开计数，黄色数字超过 9 显示 `9+`。每条保留 10 分钟，可手动延长一次至第 20 分钟。关闭最后一个无痕窗口后，只要同一浏览器会话仍在，记录仍按原期限保留。完全退出浏览器、禁用、重载或更新扩展会清空暂存。
- `alarms` 用于到期清理、第 8 分钟匿名提醒，以及有有效待存且断连时约每 30 秒检查一次。通知可能被系统拒绝，仍可点击图标。M2 历史测试用受控输入验证维护点，M4 另通过独立维护宿主联调。

注册或登录后，若只有一个已解锁的目标库，经重新核对没有同名账号且可安全首次新增，原页可显示保存横幅。改密、重置、同名冲突、多库或仍需核查时，请从同一窗口类型的工具栏面板核对并亲自确认。下方隔离测试使用模拟宿主，无须打开个人密码库。

网站结果的自动判定目前只覆盖受控测试站点的单次事务回执。其他网站的跳转、页面提示或 HTTP 状态码不足以证明操作成功。无法核实网址、引用或目标库时，请在 KeePassXC 中按原站和条目标识复查。当前库读回匹配也无法证明文件已保存到磁盘或已完成跨设备同步。

## 在隔离环境复测

使用 Node.js 24、npm、Playwright Chromium 和本机的归档工具。Linux 构建需要 `zip`，macOS 使用 `tar`，解包使用 `unzip`。整包测试使用本机 Unix 套接字和临时配置。以下命令从仓库根目录执行，`M1_OUTPUT`、`M1_HEADLESS` 沿用原有测试变量名。

```sh
npm ci
npx playwright install chromium
export M1_OUTPUT="$(mktemp -d)"
export M1_HEADLESS=1
npm run lint
npm run test:m1
npm run test:m2
npm run build -- --skip-translations
npm run test:chrome
npm run test:privacy
npm run test:m2:forms
npm run test:m2:integration
```

`test:chrome` 保留冷热各 30 轮注册回归、无痕隔离、断连和配额测试。`test:privacy` 分别关闭和开启调试，检查双模式、内容脚本、会话与持久区、锁库界面和日志，并拦截诊断复制、设置导出和提醒，以免写入系统剪贴板、下载文件或发出真实通知。`test:m2` 运行 M2 的 Node 契约测试，另两个整包入口分别覆盖表单和集成流程。请勿打开含表单内容的跟踪、截图、录像或请求正文日志。

`test:privacy` 在隔离的 Chrome for Testing 中实际重载、禁用再启用、完全退出再以同一配置启动，并在临时解包目录中提高版本号后重载。每次先核实普通与无痕各有待存，再检查两边的候选和临时标记均已清除。版本切换仅验证同一路径、同一扩展身份的解包更新，不覆盖商店或签名包分发。

按真实时间运行长测时，沿用上面的临时构建和环境变量，分别选择以下场景。脚本不会主动休眠、锁屏或修改时钟。通知 API 的返回值无法证明系统横幅可见或已被点击。

- `npm run test:m2:lifecycle -- normal` 检查关窗、匿名提醒、重开和到期。
- `M1_HEADLESS=1 npm run test:m2:lifecycle -- extend` 约需 20 分钟。无痕提交两条，关闭最后一个无痕窗口，第 8 分钟合并提醒，第 9 分钟重开并在工具栏弹窗中只延长一条。检查普通面板无泄漏、两条分别在首次提交后第 10 和第 20 分钟清除、无重复提醒且零写入。模拟宿主在解锁请求后仍保持锁定，真实桌面取消解锁须另测。
- 可选的系统休眠观察使用 `sleep9` 或 `sleep11` 替换 `normal`，等 `SLEEP_READY` 后由测试人员操作，并对照系统睡眠与唤醒记录。

两份 Chromium 清单沿用原有扩展身份和独立本机消息入口。版本号和包名也保持不变，请先在独立输出目录重新构建，避免误加载以前的包。详见[M1 构建与恢复历史说明](m1/README.md)。执行基线 `docs/requirements/KeePassXC-Browser · 执行基线.md` 和 M1 实测记录 `docs/M1-验收.md` 仅保留在本地私有工作目录。M1 的结论不能直接作为 M2 的通过证据。

---

# KeePassXC-Browser

Browser extension for [KeePassXC](https://keepassxc.org/) with [native messaging](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Native_messaging).

## Download and use

This browser extension was first supported in KeePassXC 2.3.0 (release end of 2017). In general it is advised to only use the latest available release.

Get the extension for [Firefox](https://addons.mozilla.org/en-US/firefox/addon/keepassxc-browser/) or [Chrome/Chromium](https://chromewebstore.google.com/detail/keepassxc-browser/oboonakemofpalcgghocfoadofidjkkk) or [Microsoft Edge](https://microsoftedge.microsoft.com/addons/detail/pdffhmdngciaglkoonimfcmckehcpafo).

Please see this [document](https://keepassxc.org/docs/KeePassXC_GettingStarted.html#_browser_integration) for instructions how to configure KeePassXC in order to connect the database correctly.

## How it works

KeePassXC-Browser communicates with KeePassXC through _keepassxc-proxy_. The proxy handles listening to STDIN/STDOUT
and transfers these messages through Unix domain sockets / named pipes to KeePassXC. This means KeePassXC can be used and started normally without interference from
Native Messaging API. KeePassXC-Browser starts only the proxy application and there's no risk of shutting down KeePassXC or losing any unsaved changes. You don't need to install keepassxc-proxy separately. It is included in the KeePassXC application package. Alternatively you can use
[keepassxc-proxy-rust](https://github.com/varjolintu/keepassxc-proxy-rust) as a proxy if you prefer a non-Qt solution.

## Requested permissions

KeePassXC-Browser extension requests the following permissions:

| Name  | Reason |
| ----- | ----- |
| `activeTab`               | To get URL of the current tab |
| `contextMenus`            | To show context menu items |
| `cookies`                 | To access browser's internal Public Suffix List |
| `clipboardWrite`          | Allows password to be copied from password generator to clipboard |
| `nativeMessaging`         | Allows communication with KeePassXC application |
| `notifications`           | To show browser notifications |
| `offscreen`               | For accessing system theme when setting icon colors (Chrome only) |
| `privacy`                 | For setting the extension as default password manager |
| `storage`                 | For storing extension settings (always stored locally in the browser, they are never synced) |
| `tabs`                    | To request tab URL's and other info |
| `webNavigation`           | To show browser notifications on install or update |
| `webRequest`              | For handling HTTP Basic Auth |
| `webRequestAuthProvider`  | For handling HTTP Basic Auth for Chromium based browsers |
| `webRequestBlocking`      | For handling HTTP Basic Auth |
| `http://*/*`              | To allow using KeePassXC-Browser on all websites |
| `https://*/*`             | To allow using KeePassXC-Browser on all websites |
| `https://api.github.com/` | For checking the latest KeePassXC version from GitHub |

## Protocol

Check [keepassxc-protocol](keepassxc-protocol.md) for the details about the messaging protocol used between the browser extension and KeePassXC.

## Translations

Translations are managed on [Transifex](https://explore.transifex.com/keepassxc/keepassxc-browser/) which offers a web interface. Please join an existing language team or request a new one if there is none.

## Contributing

You may directly contribute your own code by submitting a pull request. Please read the [CONTRIBUTING](.github/CONTRIBUTING.md) document for further information.

## Development and testing

See [wiki](https://github.com/keepassxreboot/keepassxc-browser/wiki/Loading-the-extension-manually).

## Help!

See our [Troubleshooting Guide](https://github.com/keepassxreboot/keepassxc-browser/wiki/Troubleshooting-guide) for solving problems if previously listed issues and solutions are not working.
