'use strict';

// First manual Chromium release. Build only the extension that was exercised on
// the three devices. The M3 synthetic merge, key and signature are never inputs.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { ROOT, git, compare } = require('../../m3/gate/tree.cjs');
const { check, hash, assertRuns } = require('../../m3/gate/policy.cjs');
const { runCandidate } = require('../../m3/gate/runner.cjs');
const { inspect, publicOnly } = require('../../m3/release/archive.cjs');
const { inspectSource } = require('../../m3/release/source.cjs');

const base = 'b49cd1ac4ca344cd876de564f673d452266c44f1';
const extensionTree = 'b65dccd9f9557751abc4369b470ccedf849ccf1e';
const repository = 'lsa2127291/keepassxc-browser';
const workflow = '.github/workflows/production.yml';
const record = 'docs/M5-验收.md';
const version = '1.10.5.1';
const archiveName = 'keepassxc-browser_' + version + '_chromium.zip';

function approved(env, acceptance, yaml) {
    const ref = 'refs/heads/master';
    check(env.GITHUB_SERVER_URL === 'https://github.com' && env.GITHUB_ACTIONS === 'true' &&
        env.GITHUB_REPOSITORY === repository && env.GITHUB_REPOSITORY_ID === '1508547376' &&
        env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.GITHUB_ACTOR_ID === '8937941' &&
        env.GITHUB_REF === ref && env.GITHUB_REF_PROTECTED === 'true' && env.GITHUB_RUN_ATTEMPT === '1' &&
        env.GITHUB_WORKFLOW_REF === repository + '/' + workflow + '@' + ref &&
        /^[0-9a-f]{40}$/.test(env.GITHUB_SHA) && env.GITHUB_WORKFLOW_SHA === env.GITHUB_SHA &&
        env.RELEASE_COMMIT === env.GITHUB_SHA && env.RELEASE_WORKFLOW_SHA256 === hash(yaml) &&
        env.RELEASE_ACCEPTANCE_SHA256 === hash(acceptance), 'release not approved for this source');
    const rows = acceptance.toString().split(/\r?\n/).filter(row => row.startsWith('| AC-040 |'));
    check(rows.length === 1 && rows[0].startsWith('| AC-040 | PASS |'), 'M5 acceptance incomplete');
}

function firstRelease(diff) {
    const allowed = new Set([workflow, '.github/release/build.cjs', '.github/release/build.test.cjs',
        '.github/release/README.md', 'README.md', record]);
    check(diff.changes.length && diff.changes.every(f => allowed.has(f.path) && f.next) &&
        diff.sensitive.includes('release') && diff.sensitive.includes('trust'), 'unreviewed change to release baseline');
}

function build(env) {
    const commit = git(ROOT, 'rev-parse', 'HEAD');
    check(commit === env.GITHUB_SHA && !git(ROOT, 'status', '--porcelain', '--untracked-files=no') &&
        git(ROOT, 'merge-base', base, commit) === base &&
        git(ROOT, 'rev-parse', 'HEAD:keepassxc-browser') === extensionTree, 'source drift');
    const diff = compare(ROOT, { base, commit });
    firstRelease(diff);
    const file = name => diff.merged.get(name).data;
    approved(env, file(record), file(workflow));
    const upstream = JSON.parse(file('m3/sync/history.json'))[version];
    check(upstream === '5edba08b02333664b4282f2230d01b7a5316f23b', 'unexpected upstream version');
    const evidence = { repository, branch: 'master', version, tag: 'custom-' + version + '-r1',
        base, head: commit, commit, tree: git(ROOT, 'rev-parse', 'HEAD^{tree}'), upstream,
        sensitive: diff.sensitive, approval: { commit, actor: env.GITHUB_ACTOR_ID,
            workflow, workflowSha256: hash(file(workflow)), acceptanceSha256: hash(file(record)) } };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kpxc-build-'));
    try {
        const result = runCandidate(tmp, diff, evidence, false, row => console.log(JSON.stringify(row)));
        evidence.checks = result.checks;
        assertRuns(evidence);
        const data = fs.readFileSync(result.archive);
        const bundle = inspect(data, version);
        check(bundle.extensionTree === extensionTree && bundle.archiveSha256 === evidence.archiveSha256 &&
            bundle.files === 202, 'release archive changed');
        const privacy = inspectSource(ROOT, evidence, bundle);
        const metadata = Buffer.from(JSON.stringify({ format: 'C-007/github/v1', serial: Date.now(),
            run: env.GITHUB_RUN_ID, repositoryId: env.GITHUB_REPOSITORY_ID, evidence, bundle, privacy }, null, 2) + '\n');
        publicOnly(metadata);
        const dir = path.join(env.RUNNER_TEMP, 'verified');
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, archiveName), data, { flag: 'wx' });
        fs.writeFileSync(path.join(dir, 'release.json'), metadata, { flag: 'wx' });
        fs.appendFileSync(env.GITHUB_OUTPUT, 'zip=' + hash(data) + '\nrecord=' + hash(metadata) + '\n');
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

module.exports = { approved, firstRelease };
if (require.main === module) build(process.env);
