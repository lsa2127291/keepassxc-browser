# M3 官方稳定版跟踪

对应 §4.2 第 2、3 项、T-016、SPEC-029/030 和 AC-031/032 的来源核验部分。默认关闭。启用后仅在指定的公开 GitHub.com Fork 建同步 PR。没有合并、批准、发布、设备安装或自动修复入口。试合并、敏感审核和回归由[独立只读门禁](GATE.md)负责。M4 契约和实包升级保护是同步必需检查，任一缺失都阻断。演练包签名工作流也会在运行项目代码前核对相同的三条 CODEOWNERS 规则。

## 启用前

1. **另行准备可公开的直接 Fork。** 上游固定为 [keepassxreboot/keepassxc-browser](https://github.com/keepassxreboot/keepassxc-browser)，仓库 ID 为 `115543662`。核对 Fork 的 `parent`、`source`、完整仓库名和数字 ID，禁止把个人配置、浏览历史、凭据、密钥、密码库或本地测试输出带入公开历史。
2. **保留真实祖先。** 最初的本地工程以独立根提交导入，缺少 [1.10.5.1](https://github.com/keepassxreboot/keepassxc-browser/releases/tag/1.10.5.1) 的官方提交 `5edba08b02333664b4282f2230d01b7a5316f23b`。部署时在另行准备的 Fork 从该提交开始重放已审定的定制差异，复核最终树并重跑回归。默认分支和未来候选都必须继承该提交。可用 `git merge-base --is-ancestor 5edba08b02333664b4282f2230d01b7a5316f23b HEAD` 复核。仅复制文件、添加远端或改版本号无法建立祖先关系。脚本不会改写历史或合并无关历史。
3. **设置保护。** 在默认分支启用 [分支规则集](https://docs.github.com/en/rest/repos/rules#get-rules-for-a-branch)，禁止删除和强推，要求 PR、代码所有者批准及新提交撤销旧批准。默认分支的 `.github/CODEOWNERS` 最后三条有效规则须分别覆盖 `/.github/`、`/m3/` 和 `/m4/`，每行列出有写权限的可信用户或团队，如 `/.github/ @org/reviewers`。核验人不能由候选自行指定。脚本检查生效的规则、CODEOWNERS 内容和 GitHub 报错，不接受只有经典分支保护或评估模式的规则。对 `m3/upstream-*` 启用禁止更新、禁止删除规则，允许首次创建。禁止给非可信主体任何绕过权限。
4. **单独准备状态。** 在同一 Fork 的独立孤立分支 `m3/sync-state` 仅放根文件 `m3-sync.json`，预先禁止删除和强推，允许同步流程快进更新。下例须换成实际值，`id` 是数字。文件缺失、分支不受保护、身份不符或格式异常都会停止，不自动清空或重建。

```json
{
  "schema": 1,
  "repository": "example/fork",
  "id": 123,
  "branch": "main",
  "entries": [],
  "pause": null
}
```

5. **限制写入主体。** 仅向可信维护者授予 Fork 写权限，审核所有可用写令牌的代码和工作流，禁止其他流程写入同步状态或候选分支。公开可读的规则无法证明所有绕过授权或管理员行为，状态分支及管理员是部署的信任边界。任何人都可以伪造 PR 标题，多个工作流也可共用同一个机器人身份。
6. **打开 Actions 并显式启用。** 在 Fork [启用工作流](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/disable-and-enable-workflows)，保持默认令牌只读，单独允许 [GitHub Actions 创建 PR](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository#preventing-github-actions-from-creating-or-approving-pull-requests)。此平台开关也涉及批准权限，脚本从不调用批准 API。配置下表的仓库变量，最后才打开总开关。组织策略如禁止此操作，保留关闭状态。

| 仓库变量 | 值 |
| --- | --- |
| `M3_SYNC_REPOSITORY` | 精确的 `owner/name`，以 GitHub 返回的大小写为准 |
| `M3_SYNC_REPOSITORY_ID` | 同一 Fork 的十进制仓库 ID |
| `M3_SYNC_BRANCH` | 受保护默认分支短名，如 `main`，不能为 `m3/` 下的分支 |
| `M3_SYNC_ENABLED` | 字符串 `true`，关闭时置为 `false` 或删除 |

## 运行与隔离

**CODEOWNERS 核验。** Contents API 按受保护基底的精确提交读取文件。在本项目公开 Fork 实测，GitHub.com API `2026-03-10` 的 [CODEOWNERS 错误查询](https://docs.github.com/en/rest/repos/repos#list-codeowners-errors) 使用提交号、短分支名或省略 `ref` 时均返回 404，传入完整分支引用 `?ref=refs%2Fheads%2Fmaster` 才能读取诊断。脚本按实际默认分支名编码完整引用，在查询前后复核其保护状态和提交。若出现 `github-codeowners-failed`、诊断异常或基底变化，停止本次检查，不跳过核验。

[同步工作流](../.github/workflows/m3-sync.yml) 每天 UTC 00:17、06:17、12:17、18:17 计划运行，支持从受保护默认分支手动检查。手动检查具有相同的建单能力，不能替代一次真实的计划执行。启动时核验 GitHub.com 上的实际运行 ID、尝试次数、事件、工作流路径与状态、当前默认分支提交和工作流文件 SHA-256。修改 YAML 时须独立审查内容，随后同步更新 [github.cjs](sync/github.cjs) 中的 `WORKFLOW_DIGEST` 并复测。更新正式来源和历史锚点也须通过受保护审查。

工作流顶层权限为空。单一作业只申请 `actions: read`、`contents: write` 和 `pull-requests: write`。后两项用于写状态、创建候选分支及建 PR。GitHub 的这两项权限范围较宽，代码进一步限制写 API 为上述三处。固定完整 SHA 的官方 Actions 只取当前受保护提交中的同步代码和历史数据，关闭凭据持久化、子模块及包管理器缓存。作业不安装项目依赖、不运行上游或 PR 代码。如果官方提交树包含 `.github/workflows/` 下的文件或树返回不完整，停止自动导入并人工复核，以免同仓库分支附带可执行工作流。

2026-12-23 通过只读 Git API 从正式标签逐层核对[官方提交](https://api.github.com/repos/keepassxreboot/keepassxc-browser/git/commits/5edba08b02333664b4282f2230d01b7a5316f23b)和[递归树 `0872623593a82300c35774feabbd6e0c301bb433`](https://api.github.com/repos/keepassxreboot/keepassxc-browser/git/trees/0872623593a82300c35774feabbd6e0c301bb433?recursive=1)。树未截断，共 227 个文件，`.github/` 下只有 `CONTRIBUTING.md`、`FUNDING.yml`、`ISSUE_TEMPLATE/bug_report.yml`、`ISSUE_TEMPLATE/feature_request.yml` 和 `PULL_REQUEST_TEMPLATE.md`，工作流为 0。离线夹具保留这 5 个文件的目录结构。每个新候选仍须单独检查整棵树。若出现工作流或截断，维护者应在隔离环境只读核对完整 Git 树，审查事件、权限、令牌及执行路径，经受保护的变更流程重新评估导入方案。不得将工作流推入候选分支后再审，或关闭检查重试。

[GitHub 的触发规则](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow#triggering-a-workflow-from-a-workflow) 限制 `GITHUB_TOKEN` 产生的事件。建单、重新打开或同步 PR 可能产生待批准的运行，不能依赖它自动执行门禁。由 [独立只读门禁](../.github/workflows/m3-gate.yml) 在默认分支手动指定 PR 编号或按其独立计划重检。未启动、跳过、待批或失败均不算通过。M3 不开生产自动合并和分发。

[计划任务可能延迟、丢失或因公开仓库长期无活动而停用](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)。[M4 本机观察器](../m4/observer.cjs)独立检查公开的 `schedule` 运行、实际执行的发现作业和结果。仅有 `active`、手动运行、作业被跳过或发布页可访问都不能证明计划已执行。

## 数据与故障处理

- [历史清单](sync/history.json) 固定截至 2026-12-23 的 100 个官方正式标签。按 Releases API 分页筛选已发布、非草稿、非预发布的版本，并把 Tags API 的提交与官方 `git ls-remote --tags` 的逐标签解引用结果交叉核对。基线附注标签对象是 `1fbd9e83a4056f004c6e951675bcd4ffef587558`，其实际提交是上文的 `5edba08b…`。
- 每轮先对照全部历史和新增记录，再做版本过滤。已跳过、已关闭、已合并或已从发布页撤下的标签也要核对。新标签及参与核验的开放 PR 还会读取准确 Git ref，递归解引用至提交，拒绝循环、非提交对象和超过八层的标签。忽略 Release 的 `target_commitish`。版本可以有一个小写 `v` 前缀，比较 2 至 4 段十进制整数，每段 0 至 65535，禁止多余前导零，缺段补零。别名指向不同提交会暂停。
- 一轮只为最高的新正式版本提出 PR，另记其余新观察到的标签。已建单、已纳入基底或属于固定历史的提交不再提案。每条动态记录包含原始 `tag`、去除前缀后的 `version`、实际 `commit` 与处理状态。只创建 `m3/upstream-<version>`，其头提交必须精确等于官方提交，基底必须是本 Fork 的受保护默认分支。不会覆盖、强推或删除任何分支。
- `reserved` 和 `skipped` 保留标签绑定，不能证明提交已经建单。若新最高版与尚未建单的旧预留指向同一提交，先查旧分支的全部 PR，确认无单后由新版本接续。旧记录仍参与改指检查。遇到 `posting` 须先查清原请求结果，已有开放、关闭或合并的 PR 均不重复建单。
- 发现记录过的标签改指或消失时，向状态分支写入 `pause`，列出标签、原提交、观察到的提交或 `null`、运行 ID，随后失败退出。恢复原标签也不自动解除暂停。维护者应先关闭开关，核实上游公告、正式版本、标签、PR 和状态分支历史，保留证据，审查并修正受影响的记录或历史清单，确认无误后才清除 `pause`。GitHub 故障或并发冲突可能阻止保存新证据，原有提交绑定仍然有效。
- Actions 层串行运行，状态文件另用 [Contents API 的旧 blob SHA](https://docs.github.com/en/rest/repos/contents#create-or-update-file-contents) 拒绝竞争写入。正常顺序为 `reserved → posting → open → closed/merged`。被拒的并发运行应重新读取状态。已预留且只建好分支的操作可续办，未登记的同名分支或 PR 一律停查，关闭后不重建。POST 明确被拒可稍后重试。
- 如果建单响应丢失，下一轮按同仓库 head 查询所有状态，重新核实唯一 PR、机器人 ID、绑定原运行的正文、分支和提交。无法证明有无 PR 时保留 `posting` 并停止。关闭开关并等现有运行结束，人工核对全部开放、关闭、合并及改基底的 PR 和原运行。只有确定从未建单，才能在保留同一标签和提交的情况下回到 `reserved` 并移除 `origin`。禁止删除状态文件重置进度。原运行证据不可用、API 限流、权限缺失或发现异常均不会获得放行。
- PR 返回的 `base.sha` 可能落后于受保护默认分支。仓库及 `base.ref` 必须精确匹配。若快照与实时尖端不同，须通过 Fork 的 [Compare API](https://docs.github.com/en/rest/commits/commits#compare-two-commits) 验明快照等于或继承自原建单运行的基底，且它是当前尖端的祖先。每段非相等关系均要求比较起点和共同祖先等于预期起点、方向为 `ahead`、领先数为正整数且落后数为零。无法证明即停止。核验结果只返回当前受保护尖端，原建单记录不变。核验期间尖端或状态分支变化也会停止。
- 读取 GitHub 元数据无法锁住未来的上游标签和基底。门禁在试合并前后都必须重取来源并比较完整结果。来源变化后重新试合并、重跑检查，旧结果失效。

## 只读接口与离线验证

从受信的默认分支代码调用 [sync.cjs](sync.cjs) 导出的 `await resolvePull({ repository, number, token, fetchImpl })`。`repository` 必须来自已校验的本项目运行上下文，`number` 是正整数或十进制字符串，`fetchImpl` 默认使用 Node 24 的全局 fetch。令牌只需 `actions: read`、`contents: read`、`pull-requests: read`。函数仅发 GET，异常抛错。返回值包括 `repository, number, branch, base, head, version, tag, upstream, botId, headRef`。其中 `branch` 和 `headRef` 是短名，`base` 是当前基底完整提交，`head` 与 `upstream` 是相同的 40 位小写提交，`botId` 固定为 [github-actions[bot] 的数字 ID 41898282](https://api.github.com/users/github-actions%5Bbot%5D)。来源核验本身不授予合并资格。

在已按项目锁文件安装开发依赖的 Node 24 环境，运行 `node --test m3/tests/sync*.test.cjs`。YAML 测试使用锁文件已有的 `js-yaml`。其余测试只用 Node 内建模块和内存 API 夹具，真实并发用例仅监听临时回环端口。无需令牌、真实 Fork 或浏览器。离线结果不证明 GitHub 定时器、远端保护规则与令牌授权已经生效。
