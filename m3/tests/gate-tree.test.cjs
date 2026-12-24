'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { ROOT, git, env, labRepo, trial, compare, materialize, inspect, markLabOnce } = require('../gate/tree.cjs');
const { receipt, suites } = require('../gate/policy.cjs');
const { rehearse } = require('../gate.cjs');

function temp(t) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'm3-tree-')));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

test('AC-032 • the preflight proxy can execute and exchange data on a private socket and IPv4 loopback', async t => {
    const dir = fs.mkdtempSync('/tmp/m3-net-');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    await require('../gate/preflight.cjs').probeSockets(dir);
});

test('AC-032 • Mac observation is built from the protected source only and never trusts an embedded executable', t => {
    const { compileObserver } = require('../gate/runner.cjs');
    const dir = temp(t), source = 'm4/engine/mac.c', binary = path.join(dir, 'm4/engine/mac-observe');
    const file = path.join(dir, source);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'changed\n');
    assert.throws(() => compileObserver(dir, assert.fail), /untrusted Mac observer/);
    fs.copyFileSync(path.join(ROOT, source), file);
    // Verify the exact invocation here. The real build runs in the macOS
    // sandbox for each of the two M4 commands.
    compileObserver(dir, (program, args) => {
        assert.equal(program, '/usr/bin/clang');
        assert.deepEqual(args, [ '-std=c11', '-Wall', '-Wextra', '-Werror', '-O2', source, '-o', binary ]);
        fs.writeFileSync(binary, 'test output only', { mode: 0o700 });
    });
    assert.throws(() => compileObserver(dir, assert.fail), /untrusted Mac observer/);
    fs.unlinkSync(binary);
    fs.symlinkSync(path.join(dir, 'missing'), binary);
    assert.throws(() => compileObserver(dir, assert.fail), /untrusted Mac observer/);
    assert.throws(() => require('../gate/upgrade.cjs').testInputs(new Map([ [ 'm4/engine/mac-observe', {} ] ])),
        /prebuilt Mac observer/);
});

test('AC-032 • real conflicting histories never create an eligible ref', t => {
    const repo = temp(t);
    git(repo, 'init', '--template=', '--initial-branch=master');
    function write(text) {
        fs.writeFileSync(path.join(repo, 'same.txt'), text + '\n');
        git(repo, 'add', 'same.txt');
        git(repo, 'commit', '-qm', text);
        return git(repo, 'rev-parse', 'HEAD');
    }
    const ancestor = write('common');
    const base = write('default changed');
    git(repo, 'checkout', '--detach', ancestor);
    const head = write('official changed');
    assert.throws(() => trial(repo, { base, head }), /conflict/);
    assert.ok(git(repo, 'ls-files', '-u').length);
    assert.equal(git(repo, 'rev-parse', 'master'), base);
    assert.equal(git(repo, 'for-each-ref', 'refs/m3-lab/eligible'), '');
});

test('AC-032 • real trial, clean archive, M4 inputs, atomic drift rejection and one grant only', t => {
    const out = temp(t);
    const { repo, pull } = labRepo(out);
    const e = trial(repo, pull);
    const comparison = compare(repo, e);
    assert.deepEqual(comparison.changes.map(c => c.path), [ 'CHANGELOG' ]);
    assert.deepEqual(comparison.sensitive, []);
    assert.equal(git(repo, 'log', '-1', '--format=%P'), e.base + ' ' + e.head);
    assert.equal(git(repo, 'rev-parse', e.commit + '^{tree}'), e.tree);
    assert.equal(git(repo, 'rev-parse', 'master'), e.base);
    assert.ok(comparison.merged.has('m3/gate.cjs'));
    for (const p of [ 'm4/integration.cjs', 'm4/integration/fixtures.cjs', 'm4/host.cjs', 'm4/updater.cjs',
        'm4/observer.cjs', 'm4/observer/toolbar.cjs', 'm4/tests/updater-lab.cjs', 'm4/engine/mac.c',
        'keepassxc-browser/background/maintenance.js' ]) assert.ok(comparison.merged.has(p), p);
    assert.ok(comparison.merged.has('keepassxc-browser/background/credentials.js'));
    assert.ok(![ ...comparison.merged.keys() ].some(k => /node_modules|\.zip$|\.kdbx$|(^|\/)\.git\//.test(k)));
    const src = path.join(out, 'src');
    materialize(comparison.merged, src);
    const run = (program, args, cwd) => execFileSync(program, args, {
        cwd, env: { PATH: env.PATH, HOME: out, TMPDIR: out, M1_OUTPUT: out }, stdio: 'pipe'
    });
    run(process.execPath, [ 'build.js', '--skip-translations' ], src);
    const zip = path.join(out, 'keepassxc-browser_' + pull.version + '_chromium.zip');
    Object.assign(e, inspect(zip, comparison, e.version), { approval: null });
    const plan = temp(t);
    const { propose, validate, versioned } = require('../release/worker.cjs');
    const files = require('../release/archive.cjs').unzip(fs.readFileSync(zip));
    const previous = JSON.parse(files.get('manifest.json').data);
    const proposal = propose(zip, plan);
    const entry = versioned(files, previous);
    assert.equal(proposal.worker, entry.path);
    const prepared = JSON.parse(fs.readFileSync(path.join(plan, 'keepassxc-browser/manifest.json')));
    assert.deepEqual(prepared, { ...previous, background: { ...previous.background, service_worker: entry.path } });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(plan, 'dist/manifest_chromium.json'))), prepared);
    const script = fs.readFileSync(path.join(plan, 'keepassxc-browser', entry.path));
    assert.ok(script.equals(entry.data));
    files.set(entry.path, { data: script });
    validate(files, prepared);
    assert.throws(() => propose(zip, plan), /empty external/);
    assert.deepEqual(inspect(zip, comparison, e.version).archiveSha256, e.archiveSha256);
    assert.throws(() => inspect(zip, comparison, '99.0'), /drift/);
    const ext = path.join(src, 'keepassxc-browser');
    const file = path.join(ext, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(file));
    manifest.optional_permissions.push('history');
    fs.writeFileSync(file, JSON.stringify(manifest));
    const altered = path.join(out, 'modified.zip');
    run('zip', [ '-q', '-r', altered, '.' ], ext);
    assert.throws(() => inspect(altered, comparison, e.version), /differs/);

    // Synthetic receipts isolate the final Git transaction. Only rehearse() runs the browser suites.
    const ref = 'refs/m3-lab/eligible/' + e.version;
    e.checks = Object.entries(suites).map(([ name, n ]) => receipt(e, name, n, name === 'upstream' ? 2 : 0));
    assert.throws(() => markLabOnce(repo, { ...e, checks: e.checks.slice(0, -1) }), /missing/);
    for (const [ name, tip ] of [ [ 'refs/heads/master', e.base ], [ 'refs/heads/' + pull.headRef, e.head ],
        [ 'refs/tags/' + e.tag, e.head ], [ 'HEAD', e.commit ] ]) {
        git(repo, 'update-ref', name, tip === e.base ? e.head : e.base, tip);
        assert.throws(() => markLabOnce(repo, e));
        assert.equal(git(repo, 'for-each-ref', ref), '');
        git(repo, 'update-ref', name, tip);
    }
    fs.appendFileSync(path.join(repo, 'CHANGELOG'), 'drift');
    assert.throws(() => markLabOnce(repo, e), /trial changed/);
    fs.writeFileSync(path.join(repo, 'CHANGELOG'), comparison.merged.get('CHANGELOG').data);
    markLabOnce(repo, e);
    assert.equal(git(repo, 'rev-parse', ref), e.commit);
    assert.throws(() => markLabOnce(repo, e));
    assert.equal(git(repo, 'rev-parse', 'master'), e.base);
});

test('AC-032 • reject reused directories and relative paths before any work', async t => {
    const out = temp(t);
    fs.writeFileSync(path.join(out, 'existing'), 'untouched');
    await assert.rejects(rehearse({ out }));
    await assert.rejects(rehearse({ out: '.' }));
    await assert.rejects(rehearse({ out: ROOT }));
    assert.deepEqual(fs.readdirSync(out), [ 'existing' ]);
});

test('AC-032 • import both histories locally, including a non-tip commit, without trusting PR paths or protocols', t => {
    const { repo, pull } = labRepo(temp(t));
    git(repo, 'tag', '-d', pull.tag);
    git(repo, 'commit', '--allow-empty', '-qm', 'Later tip');
    const later = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '--detach', pull.base);
    assert.equal(git(repo, 'for-each-ref', '--points-at', pull.head), '');
    // Load the actual implementation at the trusted base. ROOT resolves to this disposable checkout.
    const trusted = require(path.join(repo, 'm3/gate/tree.cjs'));
    assert.equal(trusted.ROOT, repo);
    assert.equal(trusted.env.GIT_ALLOW_PROTOCOL, '');
    git(repo, 'config', 'protocol.file.allow', 'never');
    const notARepo = path.join(repo, 'absent');
    const imported = trusted.importRepo(temp(t), { ...pull, url: notARepo, path: notARepo, clone_url: notARepo });
    assert.equal(git(imported, 'remote'), '');
    assert.equal(fs.existsSync(path.join(imported, '.git/objects/info/alternates')), false);
    assert.throws(() => git(imported, 'cat-file', '-t', later));
    const attempt = head => trusted.importRepo(temp(t), { ...pull, head });
    assert.throws(() => attempt('--all'), /invalid import/);
    assert.throws(() => attempt('f'.repeat(40)), /pack-objects failed/);
    const blob = git(repo, 'rev-parse', pull.head + ':CHANGELOG');
    assert.throws(() => attempt(blob), /not a commit/);
    const shallow = path.join(repo, '.git/shallow');
    fs.writeFileSync(shallow, pull.base + '\n');
    assert.throws(() => attempt(pull.head), /incomplete/);
    fs.unlinkSync(shallow);
    fs.renameSync(repo, repo + '-unavailable');
    assert.throws(() => attempt(pull.head), /rev-parse failed/);
    // The trial must still be possible when its original checkout no longer exists.
    const e = trusted.trial(imported, pull);
    assert.equal(git(imported, 'log', '-1', '--format=%P'), pull.base + ' ' + pull.head);
    assert.deepEqual(trusted.compare(imported, e).changes.map(f => f.path), [ 'CHANGELOG' ]);
    git(imported, 'fsck', '--full', '--no-dangling');
});

test('AC-031/032 • ESLint 10 cannot switch to nested config or disable reviewed rules', t => {
    const { lint, protectedInputs } = require('../gate/runner.cjs');
    const { classify } = require('../gate/policy.cjs');
    const { spawnSync } = require('node:child_process');
    const src = temp(t);
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(src, 'node_modules'), 'dir');
    const merged = new Map();
    function put(name, text) {
        const file = path.join(src, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
        merged.set(name, { data: fs.readFileSync(file) });
    }
    const config = 'eslint.config.mjs', nested = 'keepassxc-browser/eslint.config.js';
    const program = 'keepassxc-browser/proof.js';
    const override = "module.exports = [ { ignores: [ '**/*.min.js' ] }, { rules: { 'no-var': 'off' } } ];\n";
    put(config, fs.readFileSync(path.join(ROOT, config)));
    put(program, 'var foo = 1;\n');
    put('keepassxc-browser/proof.min.js', 'invalid JS {\n');
    put(nested, override);
    for (const name of [ config, nested, 'keepassxc-browser/deep/eslint.config.ts', 'dir/ESLint.Config.cts' ]) {
        for (const change of [ { path: name, old: override }, { path: name, next: override } ]) {
            assert.throws(() => protectedInputs([ change ]), /protected/);
            assert.deepEqual(classify([ change ], {}, {}), [ 'build', 'trust' ]);
        }
    }
    const cli = args => spawnSync(process.execPath, args, {
        cwd: src, env: { PATH: env.PATH, HOME: src, TMPDIR: src }, encoding: 'utf8'
    });
    const unpinned = cli([ 'node_modules/eslint/bin/eslint.js', '--no-warn-ignored',
        'keepassxc-browser/**/*.js', '--format', 'json' ]);
    assert.equal(unpinned.status, 0);
    assert.equal(JSON.parse(unpinned.stdout).length, 2);
    let result;
    function run(name, args) {
        assert.equal(name, 'lint');
        result = cli(args);
        // Feed the actual report to the checker even on a nonzero status, to test both barriers.
        return result.stdout;
    }
    assert.throws(() => lint(src, merged, run), /incomplete lint/);
    assert.equal(result.status, 1);
    assert.ok(JSON.parse(result.stdout).some(f => f.messages.some(m => m.ruleId === 'no-var')));
    put(program, '/* eslint-disable no-var */\nvar foo = 1;\n');
    assert.throws(() => lint(src, merged, run), /incomplete lint/);
    assert.equal(result.status, 1);
    fs.unlinkSync(path.join(src, nested));
    merged.delete(nested);
    put(program, 'console.log(1);\n');
    lint(src, merged, run);
    assert.equal(result.status, 0);
    assert.deepEqual(JSON.parse(result.stdout).map(f => path.basename(f.filePath)), [ 'proof.js' ]);
    fs.writeFileSync(path.join(src, config), 'export default [];\n');
    assert.throws(() => lint(src, merged, assert.fail), /untrusted lint configuration/);
});

test('AC-031/033 • gate and signing share ZIP restrictions, the gate also requires exact Git bytes, modes and inventory', t => {
    const { unzip } = require('../release/archive.cjs');
    const dir = temp(t), ext = path.join(dir, 'extension'), file = path.join(dir, 'test.zip');
    const before = { version: '1.0', permissions: [] };
    const manifest = Buffer.from(JSON.stringify({ ...before, permissions: [ 'tabs' ] }));
    const script = Buffer.from('console.log(1);\n');
    const merged = new Map([
        [ 'package.json', { data: JSON.stringify(before) } ], [ 'dist/manifest_chromium.json', { data: manifest } ],
        [ 'keepassxc-browser/manifest.json', { data: manifest, mode: '100644' } ],
        [ 'keepassxc-browser/script.js', { data: script, mode: '100644' } ]
    ]);
    const run = () => inspect(file, { before, changes: [], merged }, before.version);
    function pack(extra, data) {
        fs.rmSync(file, { force: true });
        fs.rmSync(ext, { recursive: true, force: true });
        fs.mkdirSync(ext);
        fs.writeFileSync(path.join(ext, 'manifest.json'), manifest);
        if (extra && data === null) fs.mkdirSync(path.join(ext, extra));
        else if (extra) fs.writeFileSync(path.join(ext, extra), data);
        execFileSync('zip', [ '-q', '-r', file, '.' ], { cwd: ext, env });
    }
    pack('script.js', script);
    assert.deepEqual(run().sensitive, [ 'permissions' ]);
    for (const [ name, data ] of [ [ 'empty.js', '' ], [ 'empty', null ], [ 'other.txt', 'x' ], [ 'bad@name.js', 'x' ] ]) {
        pack(name, data);
        const rejected = () => unzip(fs.readFileSync(file));
        assert.throws(rejected, /zip-/);
        assert.throws(run, /zip-/);
    }
    pack();
    assert.throws(run, /inventory/);
    pack('other.js', script);
    assert.throws(run, /differs/);
    pack('script.js', 'different');
    assert.throws(run, /differs/);
    pack('script.js', script);
    const item = merged.get('keepassxc-browser/script.js');
    item.mode = '100755';
    assert.throws(run, /differs/);
    merged.delete('keepassxc-browser/script.js');
    assert.throws(run, /inventory/);
});
