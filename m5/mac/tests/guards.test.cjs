'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { parse, scan, safePosition } = require('../run.cjs');
const { menuQuit, stableFile, selectSocket, adapter } = require('../desktop.cjs');
const { policyAllowed, flagsSafe } = require('../browser.cjs');
const { identicalContents, official, origin, officialId } = require('../materials.cjs');
const { id } = require('../../../m1/identity.cjs');
const guard = require('../proxy-guard.cjs');
const { awaiting, recovery } = require('../update.cjs');
const { emit } = require('../common.cjs');

function temporary(t) {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'm5-check-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: false }));
    return dir;
}

test('desktop launch is explicit and never accepts a profile, password, or endpoint option', () => {
    const inputs = ['build', 'fixtures', 'webstore.crx', 'older', 'current'].map(file => path.resolve(file));
    const live = ['--run-isolated-macos', ...inputs];
    assert.equal(parse(live).mode, '--run-isolated-macos');
    assert.equal(parse(['--offline-check', ...inputs]).mode, '--offline-check');
    assert.equal(parse(['--preflight', ...inputs]).mode, '--preflight');
    for (const args of [[], inputs, ['--run', ...inputs], [...live, '--profile'], live.slice(0, -1),
        live.with(2, 'relative'), live.with(2, inputs[0] + '\n')]) assert.equal(parse(args), null);
});

test('refuse managed or uninspectable browser policy, startup loading switches and a different profile', () => {
    const policy = ['ExtensionDeveloperModeSettings', 'ExtensionSettings', 'DeveloperToolsAvailability',
        'IncognitoModeAvailability', 'NativeMessagingBlocklist'].map(name => ({ name, set: false }));
    assert.equal(policyAllowed(policy), true);
    assert.equal(policyAllowed(policy.slice(1)), false);
    for (const entry of [...policy, { name: 'NativeMessagingUserLevelHosts' }, { name: 'ExtensionInstallBlocklist' }]) {
        assert.equal(policyAllowed([...policy, { ...entry, set: true }]), false);
    }
    const dir = path.resolve('ephemeral');
    const args = ['--user-data-dir=' + dir, '--remote-debugging-pipe'];
    assert.equal(flagsSafe(args, dir), true);
    assert.equal(flagsSafe(args, dir + '-other'), false);
    for (const option of [args[0], '--remote-debugging-port=0', '--no-sandbox', '--load-extension=' + dir,
        '--disable-extensions', '--disable-extensions-except=' + dir, '--enable-unsafe-extension-debugging']) {
        assert.equal(flagsSafe([...args, option], dir), false);
    }
});

test('only the exact signed Store input and identical rebuilt paths, modes and bytes are admissible', t => {
    const file = path.join(temporary(t), 'webstore.crx');
    fs.writeFileSync(file, Buffer.from('Cr24'));
    assert.throws(() => official(file), /crx/);
    assert.notEqual(officialId, id);
    const item = { mode: '100644', data: Buffer.from('one') };
    const expected = new Map([['a', item]]);
    assert.ok(identicalContents(expected, new Map([['a', item]])));
    for (const actual of [new Map(), new Map([['b', item]]), new Map([['a', item], ['b', item]]),
        new Map([['a', { ...item, mode: '100755' }]]), new Map([['a', { ...item, data: Buffer.from('two') }]])]) {
        assert.equal(identicalContents(expected, actual), false);
    }
});

test('Qt 5, then Qt 6 select one fixed endpoint and always veto the other', () => {
    const name = 'org.keepassxc.KeePassXC.BrowserServer';
    const tmp = path.resolve('system'), root = path.resolve('lab');
    const system = path.join(tmp, name), local = path.join(root, name);
    const run = { root, guard: path.join(tmp, 'mutex'), blocked: [system, 'lock', 'local-server'] };
    for (const [version, expected, other] of [['2.7.12', local, system], ['2.8.0', system, local]]) {
        run.desktop = { version };
        selectSocket(run);
        assert.equal(run.socket, expected);
        assert.deepEqual(run.blocked, [expected, other, 'lock', 'local-server']);
        assert.throws(() => selectSocket({ ...run, child: {} }));
        assert.throws(() => selectSocket({ ...run, socketId: {} }));
    }
    assert.throws(() => selectSocket({ ...run, desktop: { version: 'unknown' } }));
});

test('M2 adapter uses the same temporary executable in Swift and Node and removes termination fallback', () => {
    const root = path.join(path.parse(process.execPath).root, 'private', 'tmp', 'kpxc-m2-abc123');
    const { helper, d, app } = adapter(root);
    assert.ok(helper.includes(path.join(app, 'Contents', 'MacOS', 'KeePassXC')));
    assert.ok(helper.includes('LOCAL_PEERPID') && helper.includes('command == "peer-private" ? directory'));
    assert.ok(helper.includes('AXUIElementGetPid(quit') && helper.includes('target == pid'));
    assert.ok(!helper.includes('.terminate()') && !helper.includes('forceTerminate'));
    assert.equal(d.proxy, path.join(app, 'Contents', 'MacOS', 'keepassxc-proxy'));
    assert.throws(() => adapter(path.dirname(root)));
});

test('hidden test child activates once and exits through its own Qt menu', async () => {
    const calls = [];
    let hidden = true;
    const run = { d: {
        ownChild() { calls.push('own'); },
        swift(r, command) {
            calls.push(command);
            if (command === 'activate') hidden = false;
            if (command === 'quit-menu') r.exit = { code: 0 };
            return { status: command === 'ready' && hidden ? 6 : 0 };
        },
        until(fn) { assert.ok(fn()); }
    } };
    await menuQuit(run);
    assert.ok(run.quitRequested);
    assert.deepEqual(calls.filter(c => c !== 'own'), ['session', 'ready', 'activate', 'ready', 'quit-menu']);
});

test('modal or ambiguous menu operations are never retried through another API', async () => {
    for (const code of [36, 42, 90]) {
        const actions = [];
        const r = { d: { ownChild() {}, swift(_, command) {
            actions.push(command);
            if (command === 'quit-menu') throw Object.assign(Error('stop'), { swiftCode: code });
            return { status: 0 };
        } } };
        await assert.rejects(menuQuit(r), e => e.swiftCode === code);
        assert.deepEqual(actions, ['session', 'ready', 'quit-menu']);
        assert.equal(r.quitRequested, undefined);
        assert.equal(r.quitUncertain, true);
    }
});

test('mismatched caller, extra arguments and non-test directories cannot launch a proxy', () => {
    const expected = origin(id);
    const run = { origin: expected, desktop: 222, driver: 333, root: path.resolve('profile') };
    for (const args of [[], [origin(officialId)], [expected, expected], [expected]]) {
        assert.throws(() => guard.check(run, expected, args), /isolated-host-required/);
    }
});

test('an atomic replacement, size or timestamp change invalidates the complete export', () => {
    const original = { dev: 1n, ino: 2n, size: 3n, ctimeNs: 4n, mtimeNs: 5n };
    assert.ok(stableFile(original, { ...original }));
    for (const property of Object.keys(original)) {
        assert.equal(stableFile(original, { ...original, [property]: original[property] + 1n }), false);
    }
});

test('proof after rollback requires the specific quarantined fault, both retained releases, and no previous verification', () => {
    const [seed, candidate, fault] = [1, 2, 3].map(serial => ({ serial, version: '1.0.' + serial,
        commit: 'commit' + serial, worker: 'start' + serial, archiveSha256: 'digest' + serial }));
    const items = { seed, candidate, fault };
    const before = { current: candidate, verified: [candidate, seed], pending: null, verifiedAt: null, unknown: false,
        quarantined: [fault], view: { issues: [{ code: 'recovery' }] }, lastFailure: 'timeout',
        switches: 4, rollbacks: 1, phase: 'recovery', ready: false };
    assert.ok(recovery(before, items));
    for (const change of [{ current: seed }, { phase: 'verified' }, { verifiedAt: 12 }, { unknown: true },
        { verified: [candidate] }, { rollbacks: 2 }, { quarantined: [candidate] }, { view: { issues: [] } },
        { current: { ...candidate, archiveSha256: fault.archiveSha256 } }]) {
        assert.equal(recovery({ ...before, ...change }, items), false);
    }
    const installed = { ...before, switches: 2, rollbacks: 0, phase: 'awaiting-load', quarantined: [] };
    assert.ok(awaiting(installed, candidate, 2));
    assert.ok(!awaiting({ ...installed, ready: true }, candidate, 2));
});

test('privacy scan detects cross-buffer and UTF-16 values, refuses links and never renders input', t => {
    const dir = temporary(t), value = randomUUID();
    const file = path.join(dir, 'test');
    fs.writeFileSync(file, Buffer.alloc(1024 * 1024 + 110));
    assert.deepEqual(scan(dir, [value]), { count: 1, hits: 0 });
    fs.appendFileSync(file, value);
    fs.writeFileSync(path.join(dir, 'second'), Buffer.from(value, 'utf16le'));
    assert.deepEqual(scan(dir, [value]), { count: 2, hits: 2 });
    fs.symlinkSync(file, path.join(dir, 'alias'));
    assert.throws(() => scan(dir, [value]), /unexpected-object/);
    assert.throws(() => emit('REJECTED', { arbitrary: value }), /unsafe-output/);
    assert.throws(() => emit(value, { count: 1 }), /unsafe-output/);
    assert.ok(!JSON.stringify(safePosition(Error(value))).includes(value));
});
