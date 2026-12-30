# 首次手动发布

[发布工作流](../workflows/production.yml)只处理公开 Fork 的首版 Chromium 包 `custom-1.10.5.1-r1`。修复基准是 [PR #7](https://github.com/lsa2127291/keepassxc-browser/pull/7) 的 `b49cd1ac4ca344cd876de564f673d452266c44f1`，扩展子树为 `b65dccd9f9557751abc4369b470ccedf849ccf1e`，归档含 202 个文件。日用候选与修复包同为 1.10.5.1，核对时须同时检查来源、子树和文件清单。没有定时、PR 或推送触发，也不改变三台设备的信任配置。

基准与发布流程分别审核。先将经人工审批的修复提交合入受保护的 `master`，再以该分支为目标单独审核生产工作流。受测基准须为最终提交的祖先。若变基或压缩合并改变了提交，保持发布关闭，重新核对合入源码、测试记录与包内容，更新基准并重新审核。相对基准只允许变动首版工作流、该目录的三份文件、仓库首页和 M5 记录。扩展、依赖、原有回归和更新程序的变更须重新验证。

## 放行检查

1. 先在 [M5 验收记录](../../docs/M5-验收.md) 中逐项复核三机证据。只有 AC-040 的全部适用断言通过后才将汇总表该行标为 `PASS`。系统锁屏、休眠和唤醒及 Windows 系统通知为可选观察。继续核对 MacBook 的通知实显与点击、三机的匿名提醒、面板操作和 KeePassXC 锁库恢复。审批人须核对实机证据原件。
2. 经受保护的 PR 审核工作流、脚本和验收记录，保留 CODEOWNERS 和强制 SHA 固定。GitHub Actions 允许列表须逐个核准 YAML 中锁定的上传、下载及来源证明 Action。不要放宽为任意 Action。仅在受保护的 `master` 允许部署到 `production` 环境，并设置必需人工审核人。
3. 审核人在独立可信检出中核对最终提交。仓库变量 `RELEASE_COMMIT` 是完整合并提交，`RELEASE_WORKFLOW_SHA256` 和 `RELEASE_ACCEPTANCE_SHA256` 是该提交中工作流与验收文档的原始字节摘要。环境变量 `PRODUCTION_APPROVED_COMMIT` 只设置在受保护的 `production` 环境，绑定同一提交。仅由指定维护者从该默认分支手动运行。

```sh
git rev-parse HEAD
git show HEAD:.github/workflows/production.yml | shasum -a 256
git show HEAD:docs/M5-验收.md | shasum -a 256
node --test .github/release/build.test.cjs
```

4. 只读构建从 Git 对象生成独立目录，在隔离容器内测试实包。审批时核对本次通过的 11 组检查、版本、提交、工作流与验收摘要、文件数、扩展 ID 和 ZIP 摘要。审批后，独立作业校验同次运行的产物并签发 [GitHub 来源证明](https://github.com/actions/attest)，不执行仓库脚本。签名与核验均成功、分支仍指向原提交、目标标签不存在时才创建 Release。失败或中断需先检查是否留有草稿或标签，禁止覆盖已有版本。
5. 发布后清除本次提交的放行变量，分别记录远端合并、正式发布、实际安装和各机验证。自动分发保持关闭。

## 独立核验

从受审发布记录独立取得完整提交，设为 `COMMIT`。在各机下载目录用 [GitHub CLI](https://cli.github.com/manual/gh_attestation_verify) 分别验证两个文件。下面的命令适用于 Bash。

```sh
set -eu
repo=lsa2127291/keepassxc-browser
zip=keepassxc-browser_1.10.5.1_chromium.zip
for file in "$zip" release.json; do
  gh attestation verify "$file" --repo "$repo" --bundle provenance.jsonl \
    --source-ref refs/heads/master --source-digest "${COMMIT:?}" --signer-digest "$COMMIT" \
    --signer-workflow "$repo/.github/workflows/production.yml" --deny-self-hosted-runners
done
```

再核对 `release.json` 的来源、正式版本、提交、审批摘要及包摘要，确认序号高于本机独立保留的下限。M3 演练签名及 M4 测试更新源不能替代上述证明，禁止直接覆盖正在运行的扩展。
