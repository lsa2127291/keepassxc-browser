# M4 独立本机更新程序

适用于 Node 24、macOS 与 Windows 的 **C-007 隔离演练**。Linux 隔离浏览器也走同一更新程序。正式合并和分发保持关闭。设备上的安装与复验分别记录，GitHub 公开状态不会触发安装。

## 启动前

- 使用独立且受当前用户控制的本机目录、测试 Chrome 用户数据目录、独立代理和测试库。请勿把密码库或 Chrome 用户数据放进设备根目录。不要复制个人配置、凭据、密钥或浏览记录来做演练。
- 遵守 Chrome 策略，核实允许加载已解压扩展、开发者模式可用。仅在隔离配置中测试，避免两版同时处理表单。开发者模式被禁用时停止演练。
- 先将可信的程序及同版本校验依赖放在可由本机消息进程读取的固定位置，保留项目内相对路径。Mac 上 Chrome 的子进程可能无法读取受保护的「文稿」目录。可把经核对的测试副本放进独立临时目录，无需给浏览器额外授权。
- 准备新的绝对设备路径，或使用项目外的空目录。将所有共享稳定目录的 Chrome 用户数据目录分别预先创建并登记。登记的是 `--user-data-dir` 所指目录，不要填它下面的 `Default`。设备目录与各用户数据目录必须相互独立。目录身份改变或无法确认占用时不会切换。
- 从独立可信渠道取得每个演练序号的锚文件和预先核对的 SHA-256。测试源只提供 `proof.json`、`proof.sig`、`extension.zip`。不要用下载页随附的锚、指纹或摘要建立信任。

## macOS 重启后的目录核对

macOS 重启后可能为原卷分配不同的设备号。初始化时，[目录核对模块](engine/mac-volume.cjs)为设备根目录和每个已登记的 Chrome 用户数据目录保存规范路径、卷 UUID、目录编号及创建时间的组合摘要。启动 `watch` 时，只有所有目录的所有者、编号与绑定均匹配，才在同一事务中刷新设备号。检查依赖系统的 `stat`、`diskutil` 和 `plutil`。任一目录缺失、被替换或无法确认卷身份都会中止启动，不提交部分更改。

旧状态没有上述摘要时，首次启动新版 `watch` 仍要求所有原设备号和目录编号都匹配。已不匹配的旧状态不能自动迁移。保留原状态和可用版本，独立核对目录来源，不要删除绑定来绕过检查。日常扫描、`tick` 和 `status` 不会重新登记目录。

## 进程观察器的运行条件

- **macOS**　运行副本必须含 [mac.c](engine/mac.c)。独立设备首次 `init` 使用 Xcode 或 Command Line Tools 提供的 `/usr/bin/clang`，在项目外的设备根目录编译 `mac-observe`。它以普通用户身份读取进程亲缘与精确的参数边界。若可信运行副本已单独编译好同版本观察器，可直接使用副本内的 `m4/engine/mac-observe`。M3 门禁在每个隔离副本中先验证源码，再按下列命令编译，保持原沙箱限制。不要将二进制放入仓库或发布包。
- **Windows**　`init` 使用 .NET Framework 4 的 `csc.exe` 编译 `maintenance.exe` 与独立的 `win-observe.exe`。须允许本机只读 WMI 进程查询。观察器通过 Windows 的 `CommandLineToArgvW` 分离参数，只将相关启动开关及进程亲缘交给 Node。带空格的目录应使用 Windows 标准引号和反斜杠转义。登记目录根部 `lockfile` 存在或无法确认其不存在时，继续等待退出。更新程序不创建、写入或删除锁文件。浏览器已核实的活动状态仍参与健康计时。
- **Linux**　需能读取自身所在进程命名空间的 `/proc`。观察失败、旧格式或缺少原生观察器时，`status` 会在采样后标为 `unknown`，不会根据拼接的命令行文本判断退出。

仅在已核对的独立 macOS 运行副本中预编译时使用以下命令。一般隔离演练由 `init` 自动完成编译即可。

```sh
/usr/bin/clang -std=c11 -Wall -Wextra -Werror -O2 m4/engine/mac.c -o m4/engine/mac-observe
```

手动加载时，即使没有 `--load-extension`，观察器也会核实已登记用户数据目录内对应配置的定制 ID、启用状态和稳定目录。浏览器占用该用户数据目录即会阻止换包。只有确认具备加载条件才启动 60 秒计时。网址、文件名和 `--` 后的数据均不作为开关。Windows 还识别 `--single-argument` 终止符。重复或歧义的关键开关不会授予切换权。

## 运行 CLI

在项目根运行 `node m4/updater.cjs <命令> <设备根目录> [参数...]`。以下参数示例中的路径均需替换为独立环境的绝对路径。Windows 使用本机路径。配置文件放在设备目录外。

```json
{
  "profiles": ["/absolute/lab/chrome-a", "/absolute/lab/chrome-b"],
  "repository": "owner/public-fork",
  "branch": "master",
  "source": "http://127.0.0.1:8080/lab/"
}
```

仅 `profiles` 必填。省略 `repository` 可关闭公开工作流观察，省略 `source` 可关闭下载。GitHub 受保护演练还需在初始化时指定独立核对的 `repositoryId`，并预置相应版本的锚及指纹。使用 CLI 独立复验时，初始化时还需指定下文的 `witnessKey`。

| 命令 | 根目录后的参数 | 行为 |
| --- | --- | --- |
| `init` | 配置 JSON 文件 | 建立本机私有状态、启动器和清单，输出稳定目录与清单路径。不会注册宿主、写入 Chrome 配置或加载扩展 |
| `trust` | 独立锚路径、64 位小写十六进制指纹 | 预置一个版本的 C-007 信任。相同序号不能改绑另一枚锚 |
| `stage` | 本地测试源的 `bundle` 目录 | 仅复制三件套至私有目录并验包。源文件删改不会影响已经接收的副本 |
| `download` | 十进制发布序号 | 从预置源下载该序号的三件套，再执行相同的验包流程 |
| `approve` | 本人审核过的 `reviewKey` | 人工复核具体敏感改动后解除该版本的等待。不得用脚本自动回填这个值 |
| `tick` | 无 | 独立采样一次进程、健康和恢复条件。首次安装种子也必须先完成验包 |
| `watch` | 无 | 前台常驻。启动、恢复联网、定期调用公开观察器，独立等待退出、切换、计时和回退。可用 Ctrl+C 停止 |
| `github-cli` | 公开仓库的十进制数字 ID，或 `off` | 为这台设备的状态查询启用本机 GitHub CLI 登录，或切回匿名查询。只修改观察器设置 |
| `observe` | 无 | 单次运行观察器，遵守下次检查时间及退避 |
| `status` | 无 | 只读本机最近状态。不会授权、清除错误、触发安装或验证 |
| `challenge` | 无 | 给独立复验端取一次短期挑战。要求已预置见证公钥、当前浏览器真正启动并上报后台就绪与桌面通信正常 |
| `attest` | 本次复验端出具的 JSON 文件 | 核对签名、有效期、实际浏览器实例和当前发布实物，再确认恢复或验证 |

### 可选的 GitHub 登录

默认匿名查询。对已经登记公开仓库的设备，可以在运行更新器的同一用户会话中运行 `gh auth status --active --hostname github.com` 确认登录。核对过仓库数字 ID 后，用 `node m4/updater.cjs github-cli "$DEVICE" "$REPO_ID"` 启用。关闭时将数字 ID 换成 `off`。变更会在下一次观察时生效，遇到正在进行的查询须等它结束。

更新器从标准安装位置直接调用 `gh api`。只向 GitHub.com 读取指定仓库的元数据、工作流、发布记录及 PR 检查。先核实仓库 ID、全名和公开属性，再处理各项结果。登录由本机 CLI 管理，扩展和更新器都不保存令牌，不读取浏览器 Cookie。这个 ID 与签发者校验、下载来源和安装批准相互独立。

启动查询时若 CLI 未安装、需要登录或收到 401，允许回退到匿名查询。认证查询与匿名查询分别保留限流截止时间。遇到 403、429 时遵守服务器要求暂停，不会立刻换身份重试。Windows 的登录任务使用当前用户的交互式会话，远程命令行里的登录状态可能不同。

### 本地演练

单次运行的 `tick` 便于验收，日常演练的自动切换由单独启动的 `watch` 进程负责。

```sh
node m4/updater.cjs init "$DEVICE" "$CONFIG"
node m4/updater.cjs trust "$DEVICE" "$ANCHOR" "$PINNED_SHA256"
node m4/updater.cjs stage "$DEVICE" "$BUNDLE"
node m4/updater.cjs status "$DEVICE"
node m4/updater.cjs tick "$DEVICE"
node m4/updater.cjs watch "$DEVICE"
```

**受控下载。** 在已预置锚后，可将 `stage` 换成 `node m4/updater.cjs download "$DEVICE" "$SERIAL"`。源必须是以斜杠结束的固定 HTTPS 地址，隔离演练还接受 HTTP 回环地址 `127.0.0.1` 或 `[::1]`。例如序号 7 会取 `/lab/7/proof.json`、`/lab/7/proof.sig`、`/lab/7/extension.zip`。禁止凭据、查询串、片段、重定向和透明解压，三次请求共用 20 秒超时。三件套分别限制为 64 KiB、64 字节、32 MiB。只发匿名 GET，不上传设备状态或自动下载锚。失败时保留稳定目录和已确认的问题。

## 接入隔离 Chrome

生成的 `org.keepassxc.browser_maintenance.json` 只允许 [C-001 的固定 ID](../m1/identity.json)。启动器固定 Node、[维护宿主](host.cjs) 和设备根目录，主机名为 `org.keepassxc.browser_maintenance`。不可用它替代密码库代理或复用官方宿主名。清单中的启动器路径、设备根目录和程序位置需要保持稳定。

- macOS 或 Linux 的隔离 Chrome for Testing 使用测试用户数据目录内的 `NativeMessagingHosts`。只复制新清单，拒绝覆盖已有文件。独立配置的密码库代理清单仍然需要保留。
- Windows 生成 `maintenance.exe` 和同名维护清单。在隔离 Windows 测试环境中，Chrome 的注册位置为 `HKCU\Software\Google\Chrome\NativeMessagingHosts\org.keepassxc.browser_maintenance`，默认值应指向生成的 JSON 文件。注册会影响该 Windows 用户，务必先核实测试环境及该键是否已存在。更新程序不读写注册表，不覆盖任何已有键。未授权注册时，可先运行下文的独立宿主测试。
- 手动加载 `DEVICE/stable`，核对固定 ID、实际配对、无痕授权、通知权限和忽略规则。测试期间保持开发者模式可用。已解压版本由 Chrome 的正常启动和加载机制接管，更新器不会退出 Chrome、强制重载、删除浏览器缓存或更改用户设置。

### JavaScript 验收接口

```js
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const u = require('./m4/updater.cjs');

const { stable, manifest } = await u.init(root, { profiles: [profile], repository, branch });
const hosts = path.join(profile, 'NativeMessagingHosts');
fs.mkdirSync(hosts, { recursive: true });
fs.copyFileSync(manifest, path.join(hosts, 'org.keepassxc.browser_maintenance.json'),
    fs.constants.COPYFILE_EXCL); // 仅 Mac / Linux 隔离配置

await u.trust(root, anchorPath, pinnedSha256);
await u.stage(root, bundleDir);
await u.tick(root);
const monitor = spawn(process.execPath, [require.resolve('./m4/updater.cjs'), 'watch', root],
    { stdio: 'ignore' });

// 在此启动独立 Chrome，使用同一个 profile 和 stable。
// 已实际配对，在隔离回环登录页验证自动填充。equal 在浏览器中比较双方虚构值，只返回布尔值。
await u.verifyLoaded(root, context, page, equal);
const result = await u.status(root);
// 下一版重复 trust、stage。等所有使用者自然退出，由 watch 自动切换。
// 结束演练时只停止自己创建的监测进程。
monitor.kill('SIGTERM');
```

上例使用异步函数内的调用片段。完整可运行入口见 [隔离升级演练](integration.cjs)。`verifyLoaded` 专用于该测试配置。它独立匹配浏览器进程、当前 worker 路径、实际解析的脚本、真实宿主回执和关联状态。测试端在回环站点的 `/login` 页面中精确比较两项虚构数据，并以不同内容的对照页面拒绝仅返回真或仅检查非空的结果。无需向更新程序传递字段内容。后台可能在空白页面休眠，复验应使用真实登录页面。

### 本机独立见证接口

非 Playwright 复验需要由操作者独立信任的本机复验端。预置的 `witnessKey` 是该端的 Ed25519 公钥，以 SPKI DER 的标准 Base64 表示。私钥仅由复验端管理。启用公钥后，测试 helper 无权替代见证。未配备独立复验端时，CLI 只能报告已收到就绪或待恢复，不能单凭复制文件或操作员文字确认将版本标为已验证。

1. 在待验证的测试配置实际启动、后台和桌面通信正常后调用 `challenge`。仅允许一份可明确归属的活动加载实例。挑战含 `format`、`extensionId`、`serial`、`version`、`archiveSha256`、`launch`、`nonce`。
2. 复验端独立核实该实例的真实关联、读取与填充。仅当隔离测试站点的两项内容都与独立预期相等时，才按挑战原顺序追加 `paired: true` 和 `filled: true`，对 `JSON.stringify` 结果加一个换行后的 UTF-8 字节签名。输出仅含 `nonce` 和标准 Base64 的 `signature`，不输出凭据、字段摘要或页面地址。
3. 在 120 秒内调用 `attest`。换包、重启、挑战刷新、桌面状态失效或已经使用的证明均不能重用。更新器不提供自行签名或跳过复验的入口。

## 安全切换与故障恢复

- 每台设备复用 [M3 验证器](../m3/verify.cjs)、[归档校验](../m3/release/archive.cjs) 和独立的固定身份、仓库、分支与工作流。发布提交、上游、已测树、摘要和序号与预置信任相符后才进入本机预检。版本不能倒退，发布序号必须递增。清单版本相同的演练可以拥有不同签名序号。
- 权限、主机、内容脚本、外部连接、CSP、身份、原生宿主、构建与信任文件等变动由本机重新分类。审批绑定当前包、新包、序号、锚与敏感差异。浏览器会缓存后台代码。固定入口只绑定一份脚本摘要，跨版本和回退后仍有效。脚本改变时须在签名前生成[规范的唯一入口](../m3/release/worker.cjs)。更新程序不重写签名包。实际执行的入口与当前清单不一致时扩展不会上报就绪。
- `exchange(root, report)` 只返回 `{checkedAt, issues}`。许可与健康分开，许可值不持久化，不授予在线切换权。后台、接收、待存或写入的明细不会进入此通道。独立进程扫描已登记目录的全部使用者，也阻止仍通过显式加载参数占用稳定目录的其他配置。任何未知状态都阻止换包。停用、锁库、未关联和桌面断连有不同处理，桌面异常只给修复提示。
- 本机使用 SQLite 写事务串行化，先持久化切换目标，核对私有副本及待切换目录每个文件，再重新检查占用。重启 `watch` 或执行 `tick` 可恢复重命名中断。不要手动移动或编辑设备目录下的数据库、锚、缓存、临时目录和稳定目录。
- 计时从浏览器实际活动且满足加载条件开始。明确启动失败或连续 60 秒未收到匹配回执时隔离故障版。运行中只登记回退，所有使用者自然退出后，自动恢复最近的已验证版本。保留最近两版已验证可用包。已隔离的相同包或仅重新打包的相同内容不能通过换序号自动重装。
- `status` 的 `phase` 依次区分 `empty`、`awaiting-load`、`awaiting-verification` 和 `verified`。`rollback-pending` 表示已触发但仍在等待安全退出，`recovery` 表示停用、需要人工恢复或文件已退仍待复验。查看 `current`、`pending`、`verified`、`quarantined`、`switches`、`rollbacks` 和 `view` 复核各阶段。成功安装不会自动写入 `verifiedAt`。
- 发生安装问题或停用时查看本机 `RECOVERY.md`。先处理未完成的保存，正常退出所有共享配置，保持监测程序运行。在原配置重启 Chrome。若仍未就绪，请先确认所有共享配置均已处理完待保存和处理中记录，在原配置的扩展管理页找到定制版，点击「重新加载」。等 KeePassXC 通信及原关联就绪，再新开活动标签页访问隔离测试登录站点。通过真实关联和填充复验后才解除待恢复。不会另发维护通知。若首版即失败且没有已验证版本，不自动降级到外部来源。

## 核查命令

```sh
node --test m4/tests/updater.test.cjs
node --test --test-name-pattern="CLI creates" m4/tests/updater.test.cjs
npm run test:m4
npm run test:m4:integration
```

独立宿主测试无需在用户环境注册。边界测试的临时时钟和模拟进程只用于精确故障注入。实际浏览器演练使用测试代理和隔离测试站点，不能代替真实 KeePassXC 和每台设备的验收。完整的签名演练还可用 `node m4/integration.cjs --verified <bundle> <独立锚> <预置指纹> <先前序号>` 复核已验明的 M3 发布实物。
