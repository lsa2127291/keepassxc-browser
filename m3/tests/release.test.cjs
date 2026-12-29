'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const { rehearse } = require('../release.cjs');
const { verify } = require('../verify.cjs');
const { origin } = require('../release/source.cjs');
const { controller } = require('../release/contract.cjs');
const { inspect, publicOnly, unzip } = require('../release/archive.cjs');
const { receipt, suites } = require('../gate/policy.cjs');
const gate = require('../gate.cjs');
const root = path.resolve(__dirname, '../..');
const workflow = '.github/workflows/m3-release.yml';
const yaml = fs.readFileSync(path.join(root, workflow));
const sha = data => crypto.createHash('sha256').update(data).digest('hex');
const load = file => JSON.parse(fs.readFileSync(file));
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'm3-release-test-')));
const fresh = () => fs.mkdtempSync(path.join(temp, 'case-'));
const version = '1.10.5.1';
const ref = 'm3/upstream-' + version;
const grant = 'refs/m3-lab/eligible/' + version;
const env = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'M3 trial', GIT_COMMITTER_NAME: 'M3 trial',
    GIT_AUTHOR_EMAIL: 'gate@example.invalid', GIT_COMMITTER_EMAIL: 'gate@example.invalid' };
const git = (cwd, ...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args],
    { cwd, env, stdio: 'pipe', encoding: 'utf8' }).trim();
const pack = (repo, archive) => {
    fs.rmSync(archive, { force: true });
    execFileSync('zip', ['-q', '-r', '-y', archive, '.'], { cwd: path.join(repo, 'keepassxc-browser'), env });
};
function checks(e, archive) {
    e.archiveSha256 = sha(fs.readFileSync(archive));
    e.checks = Object.entries(suites).map(([name, count]) => receipt(e, name, count, name === 'upstream' ? 2 : 0));
}

// A small real Git merge and ZIP, with synthetic receipts, only for testing
// this boundary. Never re-enter the full browser rehearsal from test:m3.
function fixture(extra, change) {
    const dir = fresh(), repo = path.join(dir, 'repo'), archive = path.join(dir, 'tested.zip');
    fs.mkdirSync(repo);
    git(repo, 'init', '-q', '--template=', '--initial-branch=master');
    for (const file of ['dist/manifest_chromium.json', 'keepassxc-browser/manifest.json', 'm1/identity.json']) {
        fs.mkdirSync(path.join(repo, path.dirname(file)), { recursive: true });
        fs.copyFileSync(path.join(root, file), path.join(repo, file));
    }
    fs.mkdirSync(path.join(repo, 'keepassxc-browser/background'));
    fs.writeFileSync(path.join(repo, 'keepassxc-browser/background/client.js'),
        "keepassClient.nativeHostName = 'org.keepassxc.registration_m1';\n");
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ version }));
    fs.writeFileSync(path.join(repo, 'CHANGELOG'), 'original');
    extra?.(repo);
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'base');
    git(repo, 'branch', ref);
    git(repo, 'commit', '--allow-empty', '-qm', 'diverge');
    const base = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-q', ref);
    fs.writeFileSync(path.join(repo, 'CHANGELOG'), 'new');
    change?.(repo);
    git(repo, 'commit', '-qam', 'candidate');
    const head = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'tag', version);
    git(repo, 'checkout', '-q', '--detach', 'master');
    git(repo, 'merge', '-q', '--no-ff', ref, '-m', 'M3 isolated trial');
    git(repo, 'update-ref', grant, 'HEAD');
    const evidence = { repository: 'm3-lab/keepassxc-browser', branch: 'master', version, tag: version,
        upstream: head, head, base, commit: git(repo, 'rev-parse', 'HEAD'), tree: git(repo, 'rev-parse', 'HEAD^{tree}'),
        approval: null, sensitive: [] };
    pack(repo, archive);
    checks(evidence, archive);
    return { repo, archive, evidence };
}

let golden;
const saved = { ...process.env };
before(() => {
    for (const name of ['CI', 'GITHUB_ACTIONS', 'GITHUB_EVENT_NAME', 'GITHUB_WORKFLOW_REF']) delete process.env[name];
    golden = fixture();
});
after(() => {
    Object.assign(process.env, saved);
    fs.rmSync(temp, { recursive: true, force: true });
});
function stub(t, change, from = golden) {
    return t.mock.method(gate, 'rehearse', async ({ out }) => {
        assert.equal(path.isAbsolute(out), true);
        assert.deepEqual(fs.readdirSync(out), []);
        const repo = path.join(out, 'repo'), archive = path.join(out, 'tested.zip');
        fs.cpSync(from.repo, repo, { recursive: true });
        fs.copyFileSync(from.archive, archive);
        const candidate = { repo, archive, evidence: structuredClone(from.evidence) };
        change?.(candidate);
        return candidate;
    });
}
function locations(dir) {
    return [path.join(dir, 'bundle'), path.join(dir, 'trust/anchor.json')];
}
async function refused(dir, stage, merged = false) {
    await assert.rejects(rehearse(dir), new RegExp('stopped at ' + stage + '$'));
    assert.deepEqual(fs.readdirSync(dir), ['status.json']);
    const status = load(path.join(dir, 'status.json'));
    assert.deepEqual(status.lab, { merge: merged ? 'merged' : 'unverified', release: merged ? 'failed' : 'blocked', stage });
    assert.deepEqual(status.production, { merge: 'disabled', distribution: 'disabled' });
    assert.equal(status.devices.length, 3);
    assert.ok(status.devices.every(d => d.installation === 'not-installed' && d.verification === 'not-verified'));
}

test('AC-033 only a manually enabled protected controller can run the read-only CI lab', () => {
    const text = yaml.toString();
    const plan = require('js-yaml').load(text);
    assert.deepEqual(plan.on, { workflow_dispatch: null });
    assert.deepEqual(plan.permissions, {});
    assert.deepEqual(Object.keys(plan.jobs), ['rehearse']);
    const spec = plan.jobs.rehearse;
    assert.deepEqual(spec.permissions, { contents: 'read' });
    assert.equal(spec.environment, 'm3-rehearsal');
    assert.equal(spec['runs-on'], 'ubuntu-24.04');
    assert.equal(spec.steps.length, 6);
    assert.equal(spec.steps[0].with['persist-credentials'], false);
    assert.equal(spec.steps[0].with.submodules, false);
    assert.equal(spec.steps.at(-1).run, 'node m3/release.cjs "$RUNNER_TEMP/m3-lab"');
    assert.match(spec.steps[1].run, /sha256sum \.github\/workflows\/m3-release\.yml/);
    assert.equal(spec.steps.at(-1).env.M3_RELEASE_WORKFLOW_SHA256, '${{ vars.M3_RELEASE_WORKFLOW_SHA256 }}');
    assert.equal(spec.steps[1].env.M3_RELEASE_WORKFLOW_SHA256, spec.steps.at(-1).env.M3_RELEASE_WORKFLOW_SHA256);
    for (const step of spec.steps.filter(s => s.run)) execFileSync('/bin/bash', ['-n'], { input: step.run });
    assert.doesNotMatch(text, /: write|pull_request|\binputs:|\bsecrets\.|upload|playwright install|workflow_call|workflow_run|\bpush:/);
    for (const part of ['github.ref_protected == true', 'github.workflow_sha == github.sha',
        'github.workflow_ref == format(', 'environment: m3-rehearsal', 'persist-credentials: false',
        "vars.M3_RELEASE_ENABLED == 'true'", 'M3_RELEASE_WORKFLOW_SHA256', 'github.event.repository.default_branch']) {
        assert.ok(text.includes(part));
    }
    assert.equal(text.match(/uses: actions\/[\w-]+@[a-f0-9]{40}\b/g).length, 2);
    const event = path.join(temp, 'dispatch.json'), sha1 = git(root, 'rev-parse', 'HEAD');
    const repository = { full_name: 'example/fork', id: 1, default_branch: 'main', fork: true, private: false };
    const job = { GITHUB_ACTIONS: 'true', GITHUB_SERVER_URL: 'https://github.com', GITHUB_EVENT_NAME: 'workflow_dispatch',
        GITHUB_REF_PROTECTED: 'true', GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_PATH: event, GITHUB_SHA: sha1,
        M3_RELEASE_ENABLED: 'true', M3_RELEASE_REPOSITORY: 'example/fork', GITHUB_REPOSITORY: 'example/fork',
        M3_RELEASE_REPOSITORY_ID: '1', GITHUB_REPOSITORY_ID: '1', GITHUB_WORKFLOW_SHA: sha1,
        GITHUB_WORKFLOW_REF: 'example/fork/' + workflow + '@refs/heads/main',
        M3_RELEASE_BRANCH: 'main', M3_RELEASE_WORKFLOW_SHA256: sha(yaml) };
    fs.writeFileSync(event, JSON.stringify({ repository }));
    assert.equal(origin(job).kind, 'github');
    assert.throws(() => origin({ CI: '1' }));
    assert.throws(() => origin({ GITHUB_EVENT_NAME: 'pull_request' }));
    for (const field of Object.keys(job)) assert.throws(() => origin({ ...job, [field]: 'wrong' }));
    for (const eventName of ['pull_request', 'pull_request_target', 'workflow_run', 'push', 'schedule']) {
        assert.throws(() => origin({ ...job, GITHUB_EVENT_NAME: eventName }));
    }
    for (const change of [{ private: true }, { fork: false }, { default_branch: 'master' }, { id: 13 }, { id: '1' }]) {
        fs.writeFileSync(event, JSON.stringify({ repository: { ...repository, ...change } }));
        assert.throws(() => origin(job));
    }
    fs.writeFileSync(event, JSON.stringify({ repository, inputs: { command: 'untrusted' } }));
    assert.throws(() => origin(job));
});

test('AC-033 execute the workflow CODEOWNERS check before dependencies or project code', () => {
    const { steps } = require('js-yaml').load(yaml.toString()).jobs.rehearse;
    const guard = steps.findIndex(s => s.run?.includes('.github/CODEOWNERS'));
    assert.equal(guard, 3);
    assert.match(steps[2].uses, /^actions\/setup-node@[a-f0-9]{40}$/);
    assert.equal(steps[2].with['node-version'], '24');
    assert.equal(steps[2].with['package-manager-cache'], false);
    const hostChecks = steps[guard + 1];
    assert.deepEqual(Object.keys(hostChecks).sort(), ['name', 'run']);
    assert.equal(hostChecks.run, 'npm ci --ignore-scripts --no-audit --no-fund\nnpm run test:m3\n');
    assert.equal(load(path.join(root, 'package.json')).scripts['test:m3'], 'node --test m3/tests/*.test.cjs');
    assert.deepEqual(Object.keys(steps[guard]).sort(), ['name', 'run']);
    const cwd = fresh(), file = path.join(cwd, '.github/CODEOWNERS');
    fs.mkdirSync(path.dirname(file));
    const run = () => spawnSync('/bin/bash', ['-e', '-c', steps[guard].run], {
        cwd, env: { PATH: path.dirname(process.execPath) + ':/usr/bin:/bin' }
    }).status;
    assert.equal(run(), 1);
    const valid = '/.github/ @org/reviewers\n/m3/ @maintainer\n/m4/ @maintainer\n';
    for (const text of [valid, '* @other\n' + valid + '\n # ignored\n',
        ' \t/m3/\t@first @org/team-2\r\n# note\r\n/.github/ @user_name\r\n/m4/ @org/team\r\n\r\n']) {
        fs.writeFileSync(file, text);
        assert.equal(run(), 0);
    }
    for (const text of ['', valid + '* @other\n', valid + '/m3/file @other\n', valid + '/.github/ @other\n/m3/* @other',
        '/m3/ @one\n/m3/ @two', '/.github/ @team\n/m3/', valid.replace('/.github/', '/.github/*'),
        valid.replace('/m4/ @maintainer\n', ''), valid + '/m4/tests/ @other\n', valid.replace('/m4/', '/m4/*'),
        valid.replace('@maintainer', '@'), valid.replace('@maintainer', '@user @org/team/extra'),
        valid.replace('@maintainer', 'user'), valid.replace('@maintainer', '@user !bad')]) {
        fs.writeFileSync(file, text);
        assert.equal(run(), 1);
    }
    fs.writeFileSync(file + '.target', valid);
    fs.unlinkSync(file);
    fs.symlinkSync(file + '.target', file);
    assert.equal(run(), 1);
});

test('AC-033 controller accepts one-digit through maximum safe repository IDs and rejects noncanonical values', () => {
    const issuer = id => controller('example/fork', id, 'a'.repeat(40), 'main');
    for (const id of [1, 9, 10, Number.MAX_SAFE_INTEGER]) {
        assert.equal(issuer(String(id)).repositoryId, String(id));
        assert.equal(issuer(id).repositoryId, String(id));
    }
    for (const id of [undefined, null, true, [1], 0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1,
        '', '0', '01', '+1', '-1', '1.0', '1e2', ' 1', '9007199254740992']) {
        assert.throws(() => issuer(id), /controller/);
    }
});

test('AC-033 no external gate input, production flag, project output or overwrite', async t => {
    const mock = stub(t);
    const dir = fresh();
    fs.writeFileSync(path.join(dir, 'existing'), 'untouched');
    const link = path.join(temp, 'project');
    fs.symlinkSync(root, link);
    for (const file of [dir, root, path.join(root, 'never-created'), path.join(link, 'never-created')]) {
        await assert.rejects(rehearse(file));
    }
    assert.equal(mock.mock.callCount(), 0);
    assert.deepEqual(fs.readdirSync(dir), ['existing']);
    for (const mode of ['--production', '--evidence', '--publish']) {
        const result = spawnSync(process.execPath, ['m3/release.cjs', dir, mode], { cwd: root, env });
        assert.equal(result.status, 1);
    }
});

test('AC-033 failed build and skipped, stale, unapproved or misbound checks produce no artifact', async t => {
    let mutate;
    stub(t, item => mutate(item));
    mutate = () => { throw new Error('fixture error must not escape'); };
    await refused(fresh(), 'gate');
    for (const change of [
        e => { e.repository = 'untrusted/fork'; }, e => { e.branch = 'other'; }, e => { e.tag = 'old'; },
        e => { e.upstream = e.base; }, e => { e.commit = '3'.repeat(40); }, e => { e.tree = '4'.repeat(40); },
        e => { e.approval = { key: 'stale' }; }, e => { e.sensitive = ['permissions']; },
        e => { e.sensitive = ['trust']; e.approval = { key: 'fake' }; },
        e => e.checks.pop(), e => { e.checks[0].status = 'failed'; }, e => { e.checks[0].skipped = 1; },
        e => { e.checks[0].passed = 0; }, e => { e.checks[0].binding = '0'.repeat(64); },
        e => { e.archiveSha256 = 'c'.repeat(64); }, e => { e.logs = 'untrusted'; }
    ]) {
        mutate = ({ evidence }) => change(evidence);
        await refused(fresh(), 'evidence');
    }
});

test('AC-033 real base, head, tag, detached merge and single-use grant must all still match', async t => {
    let mutate;
    stub(t, item => mutate(item));
    for (const name of ['refs/heads/master', 'refs/heads/' + ref, 'refs/tags/' + version, grant, 'HEAD']) {
        mutate = ({ repo, evidence: e }) => git(repo, 'update-ref', name, name === 'refs/heads/master' ? e.head : e.base);
        await refused(fresh(), 'merge');
    }
    mutate = ({ repo }) => git(repo, 'update-ref', '-d', grant);
    await refused(fresh(), 'merge');
    mutate = candidate => { candidate.repo = golden.repo; };
    await refused(fresh(), 'merge');
    mutate = ({ repo }) => git(repo, 'remote', 'add', 'unexpected', 'https://example.invalid/never-used');
    await refused(fresh(), 'merge');
});

test('AC-033 lab cannot approve a changed manifest even with matching archive and test receipts', async t => {
    const changed = fixture(null, repo => {
        for (const name of ['dist/manifest_chromium.json', 'keepassxc-browser/manifest.json']) {
            const file = path.join(repo, name), manifest = load(file);
            manifest.permissions.push('history');
            fs.writeFileSync(file, JSON.stringify(manifest));
        }
    });
    stub(t, null, changed);
    await refused(fresh(), 'merge');
});

test('AC-033 archive changed after merge, including rebuilt checksums, records release failure only', async t => {
    let mutate;
    stub(t, item => mutate(item));
    mutate = ({ archive }) => fs.appendFileSync(archive, 'changed');
    await refused(fresh(), 'archive', true);
    for (const [name, body, stage] of [
        ['extra.js', 'changed', 'source'], ['private.pem', 'dummy', 'archive'],
        ['background/client.js', 'wrong host', 'archive'], ['profile.json', '{}', 'archive'],
        ['other.js', '-----BEGIN ' + 'PRIVATE KEY-----', 'archive']
    ]) {
        mutate = ({ repo, archive, evidence }) => {
            fs.writeFileSync(path.join(repo, 'keepassxc-browser', name), body);
            pack(repo, archive);
            checks(evidence, archive);
        };
        await refused(fresh(), stage, true);
    }
    mutate = candidate => { candidate.archive = golden.archive; };
    await refused(fresh(), 'archive', true);
});

test('AC-033 sensitive public material in committed non-extension inputs is blocked', async t => {
    const dirty = fixture(repo => fs.writeFileSync(path.join(repo, 'notes.txt'), 'gh' + 'p_' + 'a'.repeat(36)));
    stub(t, null, dirty);
    await refused(fresh(), 'source', true);
});

test('AC-033 interrupted export leaves no ZIP, key, signature or successful status', async t => {
    stub(t);
    const dir = fresh(), rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
        if (to === path.join(dir, 'bundle')) throw new Error('simulated export failure');
        return rename(from, to);
    });
    await refused(dir, 'export', true);
});

test('AC-033 real ZIP, signed Git proof and separate trust anchor verify in a fresh process', async t => {
    const mock = stub(t);
    const dir = fresh(), result = await rehearse(dir);
    assert.equal(mock.mock.callCount(), 1);
    assert.equal(fs.existsSync(mock.mock.calls[0].arguments[0].out), false);
    assert.deepEqual(result.lab, { merge: 'merged', release: 'released', stage: 'verified' });
    assert.deepEqual(result.production, { merge: 'disabled', distribution: 'disabled' });
    assert.deepEqual(result.devices.map(d => d.device), ['MacBook', 'Windows-PC', 'Windows-HC']);
    assert.ok(result.devices.every(d => d.installation === 'not-installed' && d.verification === 'not-verified'));
    const [bundle, trust] = locations(dir);
    assert.deepEqual(fs.readdirSync(bundle).sort(), ['extension.zip', 'proof.json', 'proof.sig']);
    const proof = fs.readFileSync(path.join(bundle, 'proof.json'));
    const value = JSON.parse(proof), anchor = load(trust);
    assert.equal(sha(fs.readFileSync(trust)), result.anchorSha256);
    assert.equal(sha(fs.readFileSync(path.join(bundle, 'extension.zip'))), golden.evidence.archiveSha256);
    assert.deepEqual(value.evidence, golden.evidence);
    assert.equal(value.bundle.extensionTree, git(golden.repo, 'rev-parse', 'HEAD:keepassxc-browser'));
    assert.deepEqual(result.privacy, { sourceFiles: 6, archiveFiles: 2, findings: 0 });
    assert.equal(value.git.merge, git(golden.repo, 'cat-file', 'commit', result.commit) + '\n');
    assert.equal(value.bundle.id, 'ppdnjgmjfblhhifehdghapikbiegcnoc');
    assert.equal(value.issuer.kind, 'local');
    assert.equal(proof.includes(anchor.publicKey), false);
    const key = crypto.createPublicKey({ key: Buffer.from(anchor.publicKey, 'base64'), type: 'spki', format: 'der' });
    assert.equal(crypto.verify(null, proof, key, fs.readFileSync(path.join(bundle, 'proof.sig'))), true);
    const stdout = execFileSync(process.execPath, ['m3/verify.cjs', bundle, trust, result.anchorSha256, '0'],
        { cwd: root, encoding: 'utf8', env });
    assert.deepEqual(JSON.parse(stdout), load(path.join(dir, 'status.json')));
});

test('AC-033 independently check signed workflow, source inclusion, counts and production claims', async t => {
    stub(t);
    const dir = fresh();
    await rehearse(dir);
    const [bundle, trust] = locations(dir);
    const file = path.join(bundle, 'proof.json');
    const original = load(file), anchor = load(trust);
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    anchor.publicKey = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    for (const change of [
        p => { p.issuer.workflow = '.github/workflows/not-approved.yml'; },
        p => { p.issuer.branch = 'other'; }, p => { p.issuer.workflowSha256 = '0'.repeat(64); },
        p => { p.git.merge = p.git.merge.replace('M3 isolated trial', 'another merge'); },
        p => { p.git.root[0][2] = '0'.repeat(40); }, p => { p.privacy.findings = 1; },
        p => { p.status.production.distribution = 'enabled'; }
    ]) {
        const proof = structuredClone(original);
        change(proof);
        const bytes = Buffer.from(JSON.stringify(proof) + '\n');
        anchor.issuer = proof.issuer;
        fs.writeFileSync(file, bytes);
        fs.writeFileSync(path.join(bundle, 'proof.sig'), crypto.sign(null, bytes, privateKey));
        fs.writeFileSync(trust, JSON.stringify(anchor) + '\n');
        assert.throws(() => verify(bundle, trust, sha(fs.readFileSync(trust)), 0));
    }
});

test('AC-036/039 verified fixture series preserves every signed candidate byte and unchanged source roots', async t => {
    // Isolate the producer/consumer boundary. The M3 controller below still
    // uses the synthetic check receipts from this file, never a real release.
    const input = fixture(repo => {
        for (const folder of [ '.github', 'm3', 'm4' ]) {
            fs.mkdirSync(path.join(repo, folder));
            fs.writeFileSync(path.join(repo, folder, 'README.md'), 'fixture\n');
        }
        fs.cpSync(path.join(root, 'keepassxc-browser'), path.join(repo, 'keepassxc-browser'), { recursive: true });
    });
    stub(t, null, input);
    const releases = require('../../m4/engine/releases.cjs');
    const { generate, verified } = require('../../m4/integration/fixtures.cjs');
    const { canonical, validate, jsDigest } = require('../release/worker.cjs');
    const output = fresh(), test = fresh();
    const result = await rehearse(output);
    const [bundle, anchor] = locations(output);
    const args = [bundle, anchor, result.anchorSha256, '0'];
    const info = generate('--verified', ...args, test);
    assert.deepEqual(load(path.join(test, 'summary.json')), info);
    assert.equal(info.candidateOrigin, 'verified-m3-rehearsal');
    assert.equal(info.candidate.serial, result.serial);
    assert.equal(info.candidate.anchorSha256, result.anchorSha256);
    assert.equal(info.candidate.archiveSha256, result.archiveSha256);
    assert.equal(info.seed.serial, result.serial - 1);
    assert.equal(info.fault.serial, result.serial + 1);
    for (const name of ['trust/anchor.json', 'bundle/extension.zip', 'bundle/proof.json', 'bundle/proof.sig']) {
        assert.ok(fs.readFileSync(path.join(output, name)).equals(fs.readFileSync(path.join(test, 'candidate', name))));
    }
    const state = { root: fresh(), floor: 0, pins: {}, quarantined: [] };
    const original = load(path.join(bundle, 'proof.json'));
    const siblings = proof => proof.git.root.filter(([, name]) =>
        name !== 'keepassxc-browser' && name !== 'M4-REGRESSION-ONLY');
    const originalFiles = unzip(fs.readFileSync(path.join(bundle, 'extension.zip')));
    const entries = new Set();
    for (const name of ['seed', 'candidate', 'fault']) {
        const [dir, trust] = locations(path.join(test, name));
        const proof = load(path.join(dir, 'proof.json'));
        assert.deepEqual(siblings(proof), siblings(original));
        assert.equal(proof.git.root.some(row => row[1] === 'M4-REGRESSION-ONLY'), name !== 'candidate');
        const zip = unzip(fs.readFileSync(path.join(dir, 'extension.zip')));
        const manifest = JSON.parse(zip.get('manifest.json').data);
        validate(zip, manifest, jsDigest(originalFiles));
        entries.add(manifest.background.service_worker);
        assert.ok(zip.get(canonical).data.equals(originalFiles.get(canonical).data));
        assert.equal(zip.get('background/init.js').data.equals(originalFiles.get('background/init.js').data),
            name !== 'fault');
        releases.trust(state, trust, info[name].anchorSha256);
        releases.receive(state, dir);
        assert.deepEqual(state.pending.sensitive, []);
        assert.equal(state.pending.reviewKey, null);
        // Compare against the preceding artifact without claiming a switch,
        // a health receipt or a real device installation.
        state.current = state.pending.item;
        state.floor = state.current.serial;
        state.pending = null;
        if (name !== 'candidate') assert.throws(() => verified(dir, trust, info[name].anchorSha256, '0'));
    }
    assert.equal(entries.size, 3);
    for (const bad of [[bundle, anchor, '0'.repeat(64), '0'], [bundle, anchor, result.anchorSha256, String(result.serial)]]) {
        const out = fresh();
        assert.throws(() => generate('--verified', ...bad, out));
        assert.deepEqual(fs.readdirSync(out), []);
    }
});

test('AC-033 reject replacement keys, same-page metadata, old serials and altered signed bytes', async t => {
    stub(t);
    const one = fresh(), two = fresh();
    const result = await rehearse(one), other = await rehearse(two);
    const [dir, trust] = locations(one), [dir2, trust2] = locations(two);
    const pin = result.anchorSha256;
    assert.notEqual(pin, other.anchorSha256);
    assert.throws(() => verify(dir, trust, 'a'.repeat(64), 0));
    assert.throws(() => verify(dir, trust2, pin, 0));
    assert.throws(() => verify(dir2, trust, pin, 0));
    assert.throws(() => verify(dir, trust, pin, result.serial));
    assert.throws(() => verify(dir, trust, pin, result.serial + 1));
    assert.throws(() => verify(dir, trust, pin));
    assert.equal(verify(dir, trust, pin, result.serial - 1).serial, result.serial);
    for (const file of ['proof.json', 'proof.sig', 'extension.zip']) {
        const p = path.join(dir, file), bytes = fs.readFileSync(p);
        const changed = Buffer.from(bytes);
        changed[changed.length >> 1] ^= 1;
        fs.writeFileSync(p, changed);
        assert.throws(() => verify(dir, trust, pin, 0));
        fs.writeFileSync(p, bytes);
    }
    const smuggled = path.join(dir, 'anchor.json');
    fs.copyFileSync(trust, smuggled);
    assert.throws(() => verify(dir, smuggled, pin, 0));
    assert.throws(() => verify(dir, trust, pin, 0));
});

test('AC-033 shared ZIP32 reader returns exact bytes and Git modes and rejects empty files or unsupported directories', () => {
    const dir = fresh(), ext = path.join(dir, 'keepassxc-browser'), archive = path.join(dir, 'checked.zip');
    fs.mkdirSync(path.join(ext, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(ext, 'manifest.json'), '{}', { mode: 0o644 });
    fs.writeFileSync(path.join(ext, 'scripts/tool.js'), 'tool\n', { mode: 0o755 });
    const readArchive = () => {
        pack(dir, archive);
        return unzip(fs.readFileSync(archive));
    };
    assert.deepEqual(readArchive(), new Map([
        ['manifest.json', { data: Buffer.from('{}'), mode: '100644' }],
        ['scripts/tool.js', { data: Buffer.from('tool\n'), mode: '100755' }]
    ]));
    fs.writeFileSync(path.join(ext, 'empty.js'), '');
    assert.throws(readArchive, /zip-bounds/);
    fs.unlinkSync(path.join(ext, 'empty.js'));
    fs.mkdirSync(path.join(ext, 'unused'));
    assert.throws(readArchive, /zip-end/);
    fs.rmdirSync(path.join(ext, 'unused'));
    fs.mkdirSync(path.join(ext, 'not.supported'));
    fs.writeFileSync(path.join(ext, 'not.supported/file.js'), 'test');
    assert.throws(readArchive, /zip-name/);
});

test('AC-033 refuse ZIP ambiguity, links, identity drift and recognizable secret formats', () => {
    const good = fs.readFileSync(golden.archive);
    const central = good.readUInt32LE(good.length - 6);
    for (const offset of [0, 30, central, central + 46, good.length - 22]) {
        const broken = Buffer.from(good);
        broken[offset] ^= 1;
        assert.throws(() => inspect(broken, version));
    }
    assert.throws(() => inspect(good, '1.0'));
    const testDir = fresh();
    fs.cpSync(golden.repo, testDir, { recursive: true });
    const archive = path.join(testDir, 'link.zip');
    fs.symlinkSync('manifest.json', path.join(testDir, 'keepassxc-browser/link.json'));
    pack(testDir, archive);
    assert.throws(() => inspect(fs.readFileSync(archive), version));
    for (const value of ['-----BEGIN ' + 'RSA PRIVATE KEY-----', 'SQLite format 3' + '\0',
        '/' + 'Users/' + 'fixture/directory', 'https:' + '//name:placeholder@example.invalid',
        'otpauth:' + '//totp/test', JSON.stringify({ ['pass' + 'word']: 'fictional' }),
        'github_' + 'pat_' + 'x'.repeat(22), Buffer.from('03d9a29a67fb4bb5', 'hex')]) {
        assert.throws(() => publicOnly(Buffer.from(value)), /^Error: private-material$/);
    }
});
