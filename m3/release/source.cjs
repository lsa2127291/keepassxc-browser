'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { check, publicOnly, sha256, MAX_BYTES } = require('./archive.cjs');
const { ROOT, LAB, BRANCH, WORKFLOW, contains, controller, read } = require('./contract.cjs');
const identity = require('../../m1/identity.cjs');

function git(repo, args, input) {
    return execFileSync('git', ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', ...args], {
        cwd: repo, input, maxBuffer: MAX_BYTES, stdio: ['pipe', 'pipe', 'pipe'],
        env: { PATH: '/usr/bin:/bin:/usr/local/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '' }
    });
}
const rev = (repo, name) => git(repo, ['rev-parse', '--verify', name]).toString().trim();

function origin(env) {
    if (!env.CI && !env.GITHUB_ACTIONS && !env.GITHUB_EVENT_NAME && !env.GITHUB_WORKFLOW_REF) {
        return controller(LAB);
    }
    const ref = 'refs/heads/' + env.M3_RELEASE_BRANCH;
    const repo = env.GITHUB_REPOSITORY;
    check(env.GITHUB_ACTIONS === 'true' && env.GITHUB_SERVER_URL === 'https://github.com' &&
        env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.M3_RELEASE_ENABLED === 'true' &&
        repo !== LAB && repo === env.M3_RELEASE_REPOSITORY &&
        env.GITHUB_REPOSITORY_ID === env.M3_RELEASE_REPOSITORY_ID &&
        env.GITHUB_REF_PROTECTED === 'true' && env.GITHUB_REF === ref &&
        env.GITHUB_WORKFLOW_REF === repo + '/' + WORKFLOW + '@' + ref &&
        env.GITHUB_WORKFLOW_SHA === env.GITHUB_SHA, 'untrusted-job');
    const issuer = controller(repo, env.GITHUB_REPOSITORY_ID, env.GITHUB_SHA, env.M3_RELEASE_BRANCH);
    const event = JSON.parse(read(env.GITHUB_EVENT_PATH, 1024 * 1024));
    check(event.repository?.full_name === repo && event.repository.id === Number(issuer.repositoryId) &&
        event.repository.default_branch === issuer.branch && event.repository.fork === true &&
        event.repository.private === false && !Object.keys(event.inputs || {}).length &&
        issuer.workflowSha256 === env.M3_RELEASE_WORKFLOW_SHA256 &&
        rev(ROOT, 'HEAD') === issuer.commit, 'untrusted-checkout');
    return issuer;
}

function mergeLab(out, repo, e) {
    check(e.repository === LAB && e.branch === BRANCH && path.dirname(out) === fs.realpathSync(os.tmpdir()) &&
        /^m3-gate-[a-z0-9]{6}$/i.test(path.basename(out)) && !contains(ROOT, out) &&
        path.isAbsolute(repo) && contains(out, fs.realpathSync(repo)) && !contains(ROOT, fs.realpathSync(repo)) &&
        fs.lstatSync(path.join(repo, '.git')).isDirectory() &&
        !fs.existsSync(path.join(repo, '.git/commondir')) && !git(repo, ['remote']).length, 'repository');
    check(rev(repo, 'HEAD') === e.commit &&
        rev(repo, e.commit + '^{tree}') === e.tree &&
        git(repo, ['rev-list', '--parents', '-n', '1', e.commit]).toString().trim() ===
            [e.commit, e.base, e.head].join(' '), 'merge');
    // A disposable lab key cannot authorize even a self-consistent rewrite
    // of the identity, manifest, toolchain or release controls.
    check(!git(repo, ['diff-tree', '--no-commit-id', '--name-only', '--no-renames', '-r', '-z', e.base, e.commit,
        '--', 'dist', 'keepassxc-browser/manifest.json', 'keepassxc-browser/background/client.js',
        'm1/identity.json', 'm1/identity.cjs', 'package.json', 'package-lock.json', 'build.js', '.github', 'm3', 'm4']).length,
    'protected-input-changed');
    const merge = git(repo, ['cat-file', 'commit', e.commit]).toString('utf8');
    const root = git(repo, ['ls-tree', '-z', e.tree]).toString().split('\0').filter(Boolean).map(line => {
        const [, mode, id, name] = /^(\d+) (?:tree|blob) ([a-f0-9]{40})\t(.+)$/.exec(line);
        return [mode.replace(/^0/, ''), name, id];
    });
    // Consume the gate's single-use eligibility ref and move only the temporary
    // lab's master. Check the input tips, tag and detached trial atomically.
    git(repo, ['update-ref', '--stdin'], [
        'verify HEAD ' + e.commit,
        'verify refs/heads/m3/upstream-' + e.version + ' ' + e.head,
        'verify refs/tags/' + e.tag + ' ' + e.head,
        'delete refs/m3-lab/eligible/' + e.version + ' ' + e.commit,
        'update refs/heads/master ' + e.commit + ' ' + e.base, ''
    ].join('\n'));
    const confirm = () => check(rev(repo, 'refs/heads/master') === e.commit &&
        rev(repo, 'HEAD') === e.commit && rev(repo, 'refs/tags/' + e.tag) === e.head &&
        rev(repo, 'refs/heads/m3/upstream-' + e.version) === e.head, 'merge-ref');
    confirm();
    return { git: { merge, root }, confirm };
}

// Existing protocol examples and isolated M1/M2 fixtures contain literal
// dummy usernames/passwords. Keep the exception tied to the exact Git blobs.
const fixtures = new Set([
    '74def3439a66d789a1fe4a7e16a1ea283839a49a', '6f3dca69b277270688676fdae815fbb63e837d95',
    '81cffbb242c1e723fb3e5343b5883f525693501c', '331b82d2a30e57c737d05a387f5e56a90d96c78d',
    '6e89bfae3d9ab6ea40e60984d9229a9b9cefebaa', '2b695d4ef949c195ab3d8b3691bccec2e14998f9',
    '8d1a907a9343e38f710a2e50ebd2f53fe2d2e1ff', '14543a6d9fd61a899b7b7fcc3797fd190ff20a4e',
    '73d85281f7f2f65f88e1b46f2a26d3e2be4e2c7d', '0949df4425099e2f7f238bbc398084fc3c218f16',
    '88cab1e93ddcebc5cfe2c9db752114cceec56647'
]);

function inspectSource(repo, e, bundle) {
    const entries = git(repo, ['ls-tree', '-rz', e.tree]).toString().split('\0').filter(Boolean).map(line => {
        const [, id, name] = /^100(?:644|755) blob ([a-f0-9]{40})\t([^\x00-\x1f]+)$/.exec(line);
        check(!/(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.ssh|history|cookies|login data|bookmarks|preferences|id_rsa|id_ed25519)$|\.(?:keyx?|pem|p12|pfx|kdbx?|db|sqlite\d?|log|bak|har|zip|crx|csv)$/i.test(name),
            'private-file');
        return { id, name };
    });
    const blobs = git(repo, ['cat-file', '--batch'], entries.map(item => item.id + '\n').join(''));
    let offset = 0;
    const selected = new Map();
    for (const { id, name } of entries) {
        const end = blobs.indexOf(10, offset);
        const [oid, type, n] = blobs.toString('ascii', offset, end).split(' ');
        check(end > offset && oid === id && type === 'blob' && /^\d+$/.test(n), 'source-object');
        const data = blobs.subarray(end + 1, end + 1 + Number(n));
        offset = end + 2 + data.length;
        if (name === 'm3/tests/sync.test.cjs' || name === 'm3/tests/sync-workflow.test.cjs') {
            publicOnly(data.toString('latin1').replace(/'(?:fake-test-token|test-value-not-for-output)'/g, "''"));
        } else if (!fixtures.has(id)) {
            publicOnly(data);
        }
        if (['dist/manifest_chromium.json', 'm1/identity.json', 'package.json'].includes(name)) selected.set(name, data);
    }
    const contract = JSON.parse(selected.get('m1/identity.json'));
    check(offset === blobs.length && contract.id === identity.id && contract.host === identity.host &&
        JSON.parse(selected.get('package.json')).version === e.version &&
        sha256(selected.get('dist/manifest_chromium.json')) === bundle.manifestSha256,
    'build-contract');
    // All checks above are fail-fast. No matching bytes or names enter the report.
    return { sourceFiles: entries.length, archiveFiles: bundle.files, findings: 0 };
}

module.exports = { origin, mergeLab, inspectSource };
