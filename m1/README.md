# M1 构建与复测

> 本页保留 M1 阶段的历史说明。当前分支的 M2 范围、隔离构建和复测入口见[项目首页](../README.md)。M1 的实测记录仅适用于当时的代码。

仅在一次性 Chrome 配置和独立空库里使用。不要让测试扩展接触日常浏览、真实账号、个人数据库或同步目录。M1 关闭了旧的按标签取回提交内容和无授权直写。正常填充沿用上游。登录、修改、重置、右键与非标准表单的完整保存以及指定更新属于 M2，当前不应依赖这些路径。

## 本地构建

使用 Node 24、npm 和 macOS 自带的 tar、unzip。Linux 构建还需 zip。保留上游 GPL-3.0 许可。项目根目录运行以下命令，测试和构建分开执行。标准 Playwright 安装会下载浏览器。

```sh
npm ci
npx playwright install chromium firefox
npm run lint
npm run tests -- --workers=3
npm run test:m1
npm run build -- --skip-translations
M1_HEADLESS=1 npm run test:chrome
M1_HEADLESS=1 npm run test:privacy
```

- `test:m1` 包括两次独立构建、解包逐文件比对、时钟和授权竞态、浏览器脚本及原生协议测试。构建始终使用仓库中的翻译，不改源码清单，只输出 Chromium 包。
- `test:chrome` 和 `test:privacy` 使用解包产物、随机本机端口、虚构输入及内存代理。需支持 Unix 套接字的本机环境，实测环境为 macOS。前者在独立配置内开启无痕访问。设定 M1_HEADLESS=1 运行完整 Chrome 的无界面模式，去掉这个变量可在可聚焦的桌面运行。会话配额、临时设置和测试库均与日常配置隔离。后者使用完整 Chrome 的无界面模式执行补充检查。运行中不与测试窗口争抢焦点。失败时查看用例阶段与断言，不开启带表单的跟踪、截图、录像或网络正文记录。
- 可用 `M1_HEADLESS=1 M1_UPSTREAM_ZIP=/absolute/path/to/official-chromium.zip npm run test:upstream-control` 对照。只传自行从已核实的上游提交构建的 1.10.5.1 包。对照脚本在临时浏览器配置内启用官方源码及模拟代理，绝不写入日用 Chrome 的宿主目录。
- `M1_OUTPUT` 可指定构建和测试的包目录。保持默认 30 轮执行正式回归，`M1_ROUNDS` 只用于开发探测。测试不设臆定延迟放行线。产物不含 m1、开发依赖、测试站点或配对资料。

## 手动验证真实链路

1. 使用独立的系统测试账号或确认同一用户下的日常 KeePassXC 已正常退出且无需处理未保存修改。macOS 下 KeePassXC 2.8.0 的浏览器套接字按系统用户共享，仅指定 TMPDIR、不同配置文件或不同 Chrome 目录均不能隔离它。请勿同时启动两个实例。无法核实独占时只运行模拟测试。
2. 在独立 Chrome 配置的策略页与扩展页核实允许本机消息、开发者模式和加载解压扩展。若策略禁止，保留原版并停止安装。该配置只能有一个版本处理表单。已安装官方版时保留并停用它。创建专用 KeePassXC 配置与独立空库，仅打开此库，启用浏览器集成，不改官方宿主、不把自有 ID 加到官方清单。
3. 用 `node m1/identity.cjs /Applications/KeePassXC.app/Contents/MacOS/keepassxc-proxy` 生成独立清单到标准输出。只在空测试配置的 NativeMessagingHosts 目录新建 `org.keepassxc.registration_m1.json`。已有同名文件时停止并核对。允许来源必须只有 `chrome-extension://ppdnjgmjfblhhifehdghapikbiegcnoc/`。解开 Chromium ZIP，在 chrome://extensions 加载含 manifest.json 的目录。核对 ID、版本和仅本扩展启用，打开工具栏并在桌面为测试库单独配对。重新启动这两个测试应用，核实仍能关联。
4. 可用以下本地夹具在终端输出临时测试页地址。打开后点 Start，输入虚构账号与两次相同的虚构新密码。提交会在本站跳转、关闭注册标签。终端不记录请求正文。

```sh
node -e "require('./m1/browser.cjs').site().then(s => console.log(s.origin + '/home'))"
```

5. 分别在锁库和桌面端已退出时注册。面板只显示待存数量、剩余时间与恢复指引。从原模式工具栏点击「解锁」，让桌面弹窗保持超过 5 秒再解锁。断连组重新启动测试应用后点「重连」。若 Chrome 因切换应用收起弹窗，可从原窗口重开。核对来源含端口、账号、关联名称和标识。网站结果默认为待确认。关闭再打开不应新增。核实该注册确实成功且单库无重复后，勾选并点击「确认新增」一次。
6. 如果桌面要求授权，核对请求来源。KeePassXC 2.8.0 的条目响应没有精确 URL、逐条所属库或引用标记。若提示核查，请在桌面查看实际条目，确认原站、所在库、账号、密码相符且无引用，再在面板点「核实并移除」。这一步只重查。账号已存在但密码不符时不直接新增或更新。若显示「写入待核实」，先检查桌面弹窗，禁止重发。放弃暂存不能撤销已交付的写请求。
7. 分别核实确认前、写入后、重新打开后的条目数为 0、1、1，待保存为 0。另用全新空库复测另一种故障。关闭夹具后退出测试浏览器和测试 KeePassXC，移除专用配置、清单、测试库及临时目录。若在专用配置保留了原版，先停定制版，再恢复原版。重新打开日常 KeePassXC，确认原连接可用。切勿删除日常库或原宿主清单。

## 代码边界

C-001 由 `identity.cjs` 与两份 Chromium 清单定义。C-002 在 `submissionContext.js` 校验来自具体文档或真实弹窗的请求。注册页先建立到受信 offscreen 文档的端口，独立 Worker 仅规整浏览器提供的来源，提交时转交一次，内容脚本只收处理结果。没有预建通道的表单会直接发消息，极早提交、权限撤销和浏览器进程异常仍可能无法交接。C-003 由 `pendingState.js` 与 `pendingSession.js` 串行维护两种模式的会话记录。C-004 从 `pendingHost.js` 复用官方协议查证，C-005 由 `saveDecision.js` 与 `pendingController.js` 绑定一次授权、写前意图与读回。工具栏仅取得对应模式的投影，密码不进面板。原始需求和规划文档保留原样。
