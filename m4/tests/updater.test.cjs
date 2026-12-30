'use strict';

// AC-036..039. Minimal but real C-007 ZIPs, signatures, private device,
// independent CLI processes and an HTTP fixture. Only process observations
// and the monotonic clock are substituted for exact boundary/fault tests.
// The separate browser regression checks those inputs against Chrome itself.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { spawn, spawnSync } = require('node:child_process');
const { generateKeyPairSync, sign, randomUUID } = require('node:crypto');
const { id } = require('../../m1/identity.json');
const { encode } = require('../../m3/release/contract.cjs');
const { sha256, MAX_BYTES } = require('../../m3/release/archive.cjs');
const { canonical, versioned } = require('../../m3/release/worker.cjs');
const { fixture, pack } = require('../integration/fixture.cjs');
const activity = require('../engine/activity.cjs');
const { transaction } = require('../engine/store.cjs');
const { source } = require('../engine/download.cjs');
const { compareVersion } = require('../engine/releases.cjs');
const updater = require('../updater.cjs');
const cli = require.resolve('../updater.cjs');
const origin = 'chrome-extension://' + id + '/';
const baseline = require('../../dist/manifest_chromium.json');
const client = fs.readFileSync(path.resolve(__dirname, '../../keepassxc-browser/background/client.js'));
const read = file => JSON.parse(fs.readFileSync(file));
const codes = result => result.view.issues.map(issue => issue.code);
const serials = list => list.map(item => item.serial);
const health = (version = baseline.version, desktop = 'ok', ready = true) =>
    ({ type: 'health', version, desktop, ready });

function temp(t) {
    const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'm4-updater-')));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    return tmp;
}

function issue(tmp, serial, { version = baseline.version, change, extra, variant = serial, script = 'base', wrapped = false } = {}) {
    const manifest = structuredClone(baseline);
    // These fixtures have their own tiny worker. Never inherit the real
    // package's content-addressed entry for a different set of scripts.
    manifest.background.service_worker = canonical;
    manifest.version = manifest.version_name = version;
    change?.(manifest);
    const files = new Map();
    const put = (name, data) => files.set(name, { data: Buffer.from(data), mode: '100644' });
    put('manifest.json', encode(manifest));
    put('background/client.js', client);
    put('background/background_service.js', "'use strict';\n// Rehearsal " + script + '\n');
    put('fixture.css', '/* Rehearsal ' + variant + ' */');
    extra?.(put);
    if (wrapped) {
        const wrapper = versioned(files, manifest);
        put(wrapper.path, wrapper.data);
        manifest.background.service_worker = wrapper.path;
        put('manifest.json', encode(manifest));
    }
    return fixture(path.join(tmp, 'source-' + randomUUID()), pack(files), serial);
}

function execute(...args) {
    return spawnSync(process.execPath, [cli, ...args], {
        timeout: 30000, encoding: 'utf8', windowsHide: true, stdio: 'pipe'
    });
}

async function machine(t, options = {}) {
    const tmp = temp(t);
    const root = path.join(tmp, "lab device '1");
    const profile = path.join(tmp, 'isolated profile');
    fs.mkdirSync(profile);
    const keys = generateKeyPairSync('ed25519');
    const witnessKey = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const { stable, manifest } = await updater.init(root, { profiles: [profile], witnessKey, ...options });
    const offer = async pkg => {
        await updater.trust(root, pkg.anchor, pkg.pin);
        return updater.stage(root, pkg.bundle);
    };
    const attest = async (challenge, key = keys.privateKey, filled = true) => {
        const evidence = encode({ ...challenge, paired: true, filled });
        const data = { nonce: challenge.nonce, signature: sign(null, evidence, key).toString('base64') };
        const file = path.join(tmp, 'attestation-' + randomUUID());
        fs.writeFileSync(file, encode(data));
        return updater.attest(root, file);
    };
    return { tmp, root, profile, stable, manifest, offer, attest };
}

function clock(t) {
    const runtime = { busy: false, users: [], guests: [], at: 127300000 };
    const user = (key = 'a', sender = true) => ({ key, sender, eligible: true, disabled: false, pid: 100 });
    t.mock.method(activity, 'scan', () => structuredClone(runtime));
    t.mock.method(activity, 'steady', () => runtime.at);
    const open = (...users) => {
        runtime.busy = true;
        runtime.users = users.length ? users : [user()];
    };
    const close = () => {
        runtime.users = [];
        runtime.busy = false;
    };
    return { runtime, open, close, user };
}

async function install(m, c, serial, options) {
    const next = issue(m.tmp, serial, options);
    await m.offer(next);
    c.close();
    const result = await updater.tick(m.root);
    assert.equal(result.current.serial, serial);
    assert.equal(result.phase, 'awaiting-load');
    c.open();
    await updater.exchange(m.root, health(next.version));
    const verified = await m.attest(await updater.challenge(m.root));
    assert.equal(verified.phase, 'verified');
    return next;
}

test('AC-036 CLI creates an isolated fixed-ID host and keeps a copied seed unverified', async t => {
    const m = await machine(t);
    const manifest = read(m.manifest);
    assert.equal(manifest.name, 'org.keepassxc.browser_maintenance');
    assert.deepEqual(manifest.allowed_origins, [origin]);
    assert.equal(manifest.type, 'stdio');
    assert.equal(path.dirname(manifest.path), m.root);
    assert.deepEqual(fs.readdirSync(m.profile), []);
    const packet = Buffer.from(JSON.stringify({ type: 'permission', allowed: false }));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(packet.length);
    const host = who => spawnSync(manifest.path, [who], {
        input: Buffer.concat([header, packet]), stdio: 'pipe', windowsHide: true, timeout: 15000
    });
    const response = host(origin);
    assert.equal(response.status, 0);
    assert.equal(response.stdout.readUInt32LE(0), response.stdout.length - 4);
    assert.deepEqual(JSON.parse(response.stdout.subarray(4)), { checkedAt: null, issues: [] });
    assert.notEqual(host('chrome-extension://' + 'a'.repeat(32) + '/').status, 0);
    await assert.rejects(updater.init(m.root, { profiles: [m.profile] }));
    const seed = issue(m.tmp, 10);
    const admin = (...args) => {
        const result = execute(...args);
        assert.equal(result.status, 0);
        return JSON.parse(result.stdout);
    };
    assert.equal(admin('trust', m.root, seed.anchor, seed.pin).serial, 10);
    assert.deepEqual(codes(admin('stage', m.root, seed.bundle)), ['installable']);
    assert.equal(fs.existsSync(m.stable), false);
    fs.rmSync(seed.bundle, { recursive: true });
    assert.equal(admin('tick', m.root).phase, 'awaiting-load');
    assert.equal(read(path.join(m.stable, 'manifest.json')).version, seed.version);
    await updater.exchange(m.root, health());
    assert.equal((await updater.status(m.root)).ready, false);
    await assert.rejects(updater.challenge(m.root));
    await assert.rejects(updater.verifyLoaded(m.root, {}, {}, () => true));
    assert.notEqual(execute('tick', m.root, 'safe').status, 0);
    assert.notEqual(execute('verify', m.root, 'true').status, 0);
    assert.deepEqual(admin('status', m.root).verified, []);
});

test('AC-036 independent pins, issuer, signature and all signed claims fail closed', async t => {
    const m = await machine(t);
    const pkg = issue(m.tmp, 15);
    await assert.rejects(updater.stage(m.root, pkg.bundle));
    await assert.rejects(updater.trust(m.root, pkg.anchor, '0'.repeat(64)));
    const original = read(pkg.anchor);
    for (const [name, value] of [['repository', 'untrusted/repo'], ['branch', 'other'],
        ['workflow', '.github/workflows/other.yml'], ['workflowSha256', 'b'.repeat(64)]]) {
        const wrong = encode({ ...original, issuer: { ...original.issuer, [name]: value } });
        fs.writeFileSync(pkg.anchor, wrong);
        await assert.rejects(updater.trust(m.root, pkg.anchor, sha256(wrong)));
    }
    fs.writeFileSync(pkg.anchor, encode(original));
    await updater.trust(m.root, pkg.anchor, pkg.pin);
    const second = issue(m.tmp, 15);
    await assert.rejects(updater.trust(m.root, second.anchor, second.pin));
    await assert.rejects(updater.stage(m.root, second.bundle));
    const proof = path.join(pkg.bundle, 'proof.json');
    const expected = read(proof);
    for (const field of ['repository', 'branch', 'version', 'commit', 'tree', 'archiveSha256']) {
        fs.writeFileSync(proof, encode({ ...expected, evidence: { ...expected.evidence, [field]: 'different' } }));
        await assert.rejects(updater.stage(m.root, pkg.bundle));
        assert.equal(fs.existsSync(m.stable), false);
    }
    fs.writeFileSync(proof, encode(expected));
    for (const name of ['proof.sig', 'extension.zip']) {
        const file = path.join(pkg.bundle, name), bytes = fs.readFileSync(file);
        fs.writeFileSync(file, Buffer.concat([bytes, Buffer.from('changed')]));
        await assert.rejects(updater.stage(m.root, pkg.bundle));
        fs.writeFileSync(file, bytes);
    }
    const rogue = path.join(pkg.bundle, 'anchor.json');
    fs.copyFileSync(pkg.anchor, rogue);
    await assert.rejects(updater.stage(m.root, pkg.bundle));
    fs.unlinkSync(rogue);
    assert.deepEqual(codes(await updater.status(m.root)), ['install']);
    assert.deepEqual(codes(await updater.stage(m.root, pkg.bundle)), ['installable']);
});

test('AC-036 reject alternate paths, Windows device files and hard-linked receipts', async t => {
    const m = await machine(t);
    for (const extra of [put => put('aux.js', '1'), put => put('icons/COM1.png', '2'),
        put => { put('UI/a.js', '1'); put('ui/b.js', '2'); }]) {
        await assert.rejects(m.offer(issue(m.tmp, 100 + fs.readdirSync(m.tmp).length, { extra })));
    }
    assert.throws(() => issue(m.tmp, 124, { extra: put => put('../out.js', 'refuse') }));
    assert.throws(() => issue(m.tmp, 125, { extra: put => put('a\\out.js', 'refuse') }));
    const good = issue(m.tmp, 200);
    await updater.trust(m.root, good.anchor, good.pin);
    const link = path.join(m.tmp, 'additional');
    fs.linkSync(path.join(good.bundle, 'extension.zip'), link);
    await assert.rejects(updater.stage(m.root, good.bundle));
    assert.equal(fs.existsSync(path.join(m.tmp, 'out.js')), false);
    assert.equal(fs.existsSync(m.stable), false);
});

test('AC-036 local approval binds both artifacts and the exact sensitive changes', async t => {
    const m = await machine(t), c = clock(t);
    await install(m, c, 1);
    const change = manifest => {
        manifest.permissions.push('history');
        manifest.optional_host_permissions = ['https://example.invalid/*'];
        manifest.content_scripts[0].all_frames = false;
        manifest.externally_connectable = { matches: ['https://example.invalid/*'] };
        manifest.content_security_policy.extension_pages += "; object-src 'none'";
    };
    const pkg = issue(m.tmp, 2, { change });
    const result = await m.offer(pkg);
    assert.deepEqual(codes(result), ['approval']);
    for (const tag of ['permissions', 'hosts', 'content-scripts', 'external', 'csp']) {
        assert.ok(result.sensitive.includes(tag));
    }
    c.close();
    assert.equal((await updater.tick(m.root)).current.serial, 1);
    await assert.rejects(updater.approve(m.root, 'a'.repeat(64)));
    assert.deepEqual(codes(await updater.approve(m.root, result.reviewKey)), ['installable']);
    assert.equal((await updater.tick(m.root)).current.serial, 2);
    c.open();
    await updater.exchange(m.root, health());
    await m.attest(await updater.challenge(m.root));
    const other = await m.offer(issue(m.tmp, 3));
    assert.notEqual(other.reviewKey, result.reviewKey);
    await assert.rejects(updater.approve(m.root, result.reviewKey));
    assert.deepEqual(codes(await updater.status(m.root)), ['approval']);
});

test('AC-036 a new serial may keep the same manifest version, but cannot downgrade it', async t => {
    const m = await machine(t), c = clock(t);
    assert.equal(compareVersion('1.10.5', '1.10.5.0'), 0);
    assert.equal(compareVersion('1.10.0', '1.9.9.9'), 1);
    const prior = await install(m, c, 4);
    const same = await install(m, c, 5);
    assert.equal(same.version, prior.version);
    await assert.rejects(updater.stage(m.root, prior.bundle));
    await assert.rejects(m.offer(issue(m.tmp, 6, { version: '1.0' })));
    assert.equal((await updater.status(m.root)).current.serial, 5);
    assert.equal((await updater.status(m.root)).switches, 2);
});

test('AC-036 persistent canonical worker identity survives non-adjacent versions and rollback', async t => {
    const m = await machine(t), c = clock(t);
    await install(m, c, 1);
    await install(m, c, 2, { wrapped: true, script: 'two' });
    await install(m, c, 3, { wrapped: true, script: 'three' });
    assert.deepEqual(serials((await updater.status(m.root)).verified), [3, 2]);
    await updater.tick(m.root);
    assert.equal(fs.existsSync(path.join(m.root, 'release-1')), false);
    await assert.rejects(m.offer(issue(m.tmp, 4, { script: 'different' })));
    const bad = issue(m.tmp, 5, { wrapped: true, script: 'bad' });
    const pending = await m.offer(bad);
    assert.equal(pending.reviewKey, null);
    c.close();
    await updater.tick(m.root);
    c.open();
    await updater.exchange(m.root, health(bad.version, 'unavailable', false));
    assert.equal((await updater.status(m.root)).phase, 'rollback-pending');
    c.close();
    assert.equal((await updater.tick(m.root)).current.serial, 3);
    c.open();
    await updater.exchange(m.root, health());
    await m.attest(await updater.challenge(m.root));
    await assert.rejects(m.offer(issue(m.tmp, 6, { script: 'different' })));
    const restored = await install(m, c, 7);
    assert.equal(restored.version, baseline.version);
    assert.equal((await updater.status(m.root)).rollbacks, 1);
});

test('AC-036 only the exact signed wrapper and hashed path may be normalized', async t => {
    const m = await machine(t);
    const forged = 'background/m4-start-' + 'a'.repeat(64) + '.js';
    const change = manifest => { manifest.background.service_worker = forged; };
    for (const [serial, code] of [[1, 'void 0;'], [2, "'use strict';\nimportScripts('background_service.js');\n"]]) {
        await assert.rejects(m.offer(issue(m.tmp, serial, { change, extra: put => put(forged, code) })));
    }
    await assert.rejects(m.offer(issue(m.tmp, 3, { change, extra: put => put('background/extra.js', 'void 0;') })));
    const pending = await m.offer(issue(m.tmp, 4, { wrapped: true, change(manifest) {
        manifest.background.type = 'module';
    } }));
    assert.ok(pending.reviewKey);
    assert.ok(codes(pending).includes('approval'));
});

test('AC-037 process discovery binds all users, explicit aliases and a native host ancestor', async t => {
    const m = await machine(t);
    const state = transaction(m.root, data => data, true);
    const rows = new Map([[process.pid, { parent: process.ppid }], [process.ppid, { parent: 999000 }],
        [999000, { parent: 999001 }], [999001, { pid: 999001, parent: 1, birth: 'one',
            args: ['chrome', '--user-data-dir=' + m.profile, '--load-extension=' + m.stable] }]]);
    const other = { pid: 999002, parent: 1, birth: 'two', args:
        'chrome "--user-data-dir=' + path.join(m.tmp, 'second') + '" "--load-extension=' + m.stable + '"' };
    rows.set(other.pid, other);
    const first = activity.observe(state, rows);
    assert.equal(first.busy, true);
    assert.equal(first.users.length, 1);
    assert.ok(first.users[0].eligible && first.users[0].sender);
    assert.equal(first.guests.length, 1);
    const prefs = path.join(m.profile, 'Default');
    fs.mkdirSync(prefs);
    fs.writeFileSync(path.join(prefs, 'Secure Preferences'), encode({ extensions: { settings: {
        [id]: { path: m.stable, disable_reasons: [1] }
    } } }));
    const disabled = activity.observe(state, rows);
    assert.ok(disabled.users[0].disabled && !disabled.users[0].eligible);
    rows.delete(999001);
    assert.equal(activity.observe(state, rows).busy, true);
    rows.delete(other.pid);
    assert.equal(activity.observe(state, rows).busy, false);
    assert.throws(() => activity.observe(state, new Map()));
    assert.equal(activity.flags('chrome "--user-data-dir=C:\\lab one" "--load-extension=C:\\a b"')
        .get('user-data-dir'), 'C:\\lab one');
});

test('AC-037 Windows arguments separate quoted values, switch-like path text and positionals', () => {
    const drive = 'C:\\lab\\profile';
    const cases = [
        ['chrome.exe --user-data-dir="C:\\lab\\profile" https://example.invalid', drive],
        ['chrome.exe "--user-data-dir=C:\\lab\\profile" -- "https://example.invalid" --type=renderer', drive],
        ['"C:\\Program Files\\Chrome\\chrome.exe" --user-data-dir="C:\\lab\\profile\\\\" "C:\\file name"', drive + '\\'],
        ['chrome.exe --user-data-dir=C:\\lab\\profile\\ file:///C:/test.html', drive + '\\'],
        ['chrome.exe --user-data-dir="C:\\lab one --type=renderer\\sub" --profile-directory="Default" -- file',
            'C:\\lab one --type=renderer\\sub'],
        ['chrome.exe /USER-DATA-DIR="C:\\lab\\profile" /profile-directory=Default https://example.invalid', drive],
        ['chrome.exe -user-data-dir=C:\\lab\\profile\t-profile-directory="Default" --single-argument --type=fake', drive],
        ['chrome.exe --user-data-dir="C:\\lab\\profile" --single-argument "--user-data-dir=C:\\other"', drive],
        ['chrome.exe --other=" --type=renderer" --user-data-dir="C:\\lab\\profile" --profile-directory="Default" -- ' +
            '"https://example.invalid" "--user-data-dir=C:\\other"', drive]
    ];
    for (const [command, expected] of cases) {
        const parsed = activity.flags(command);
        assert.equal(parsed.get('user-data-dir'), expected);
        assert.equal(parsed.has('type'), false);
        if (command.includes('profile-directory')) assert.equal(parsed.get('profile-directory'), 'Default');
        assert.equal(JSON.stringify([...parsed]).includes('example.invalid'), false);
    }
    for (const boundary of ['--', '--single-argument']) {
        assert.deepEqual([...activity.flags('chrome.exe ' + boundary + ' "--user-data-dir=C:\\other"')], []);
    }
});

test('AC-037 native argv keeps literal spaces and terminators, missing observers cannot authorize exit', async t => {
    const m = await machine(t);
    const state = transaction(m.root, state => state, true);
    const sample = activity.scan(state);
    assert.equal(sample.unknown, false);
    assert.equal(sample.busy, false);
    const exact = path.join(m.tmp, 'A --type=renderer -- B');
    for (const stop of ['--', ' \t--\t ']) {
        const result = activity.flags(['chrome', '\t--single-argument ', ' \t-user-data-dir=' + exact + '  ',
            'https://example.invalid', '\t--profile-directory=Profile 7 \t', stop, '--type=renderer',
            '--user-data-dir=' + m.tmp]);
        assert.deepEqual([...result], [['user-data-dir', exact], ['profile-directory', 'Profile 7']]);
    }
    // A real native snapshot was obtained above. Now withhold only access to
    // the observer, never touching the helper, system binaries or /proc.
    const method = process.platform === 'linux' ? 'readdirSync' : 'lstatSync';
    const actual = fs[method];
    t.mock.method(fs, method, (file, ...args) => {
        if (file === '/proc' || ['win-observe.exe', 'mac-observe'].includes(path.basename(file))) {
            throw Object.assign(Error('no observer'), { code: 'EACCES' });
        }
        return actual(file, ...args);
    });
    const unknown = activity.scan(state);
    assert.ok(unknown.busy && unknown.unknown);
    assert.deepEqual(unknown.users, []);
});

test('AC-037 malformed and duplicate switches veto publication, an unrelated browser does not', async t => {
    const m = await machine(t);
    await m.offer(issue(m.tmp, 1));
    const item = { pid: 919093, parent: 1, birth: 'other', name: 'chrome.exe' };
    const rows = new Map([[process.pid, { parent: process.ppid }], [item.pid, item]]);
    t.mock.method(activity, 'scan', state => activity.observe(state, rows));
    const target = '--user-data-dir="' + m.profile + '"';
    const other = '--user-data-dir="' + path.join(m.tmp, 'unrelated') + '"';
    for (const args of [
        target + ' ' + other, other + ' ' + target, target + ' ' + target, '--user-data-dir',
        '--user-data-dir=', '--user-data-dir=relative', '--user-data-dir="unterminated',
        '--user-data-dir="C:\\lab\\profile\\" https://example.invalid', target + ' --profile-directory=',
        target + ' --profile-directory=Default --profile-directory="Profile 2"', target + ' --type=',
        target + ' --load-extension=', target + ' --load-extension=relative', target + ' --disable-extensions=false'
    ]) {
        item.args = 'chrome.exe ' + args;
        const blocked = await updater.tick(m.root);
        assert.ok(blocked.unknown && !blocked.ready && !blocked.waiting);
        assert.equal(blocked.switches, 0);
        assert.equal(fs.existsSync(m.stable), false);
    }
    item.args = 'chrome.exe ' + other + ' https://example.invalid -- "--load-extension=' + m.stable + '"';
    const idle = await updater.tick(m.root);
    assert.equal(idle.unknown, false);
    assert.equal(idle.switches, 1);
    assert.deepEqual(fs.readdirSync(m.profile), []);
});

test('AC-037 Windows root lock veto is independent of PID, loaded status and access errors', async t => {
    const m = await machine(t);
    const file = path.join(m.profile, 'lockfile');
    const table = new Map([[process.pid, { parent: process.ppid }]]);
    const state = transaction(m.root, state => state, true);
    const veto = () => activity.lockVeto(m.profile, table, 'win32');
    assert.equal(veto(), false);
    fs.mkdirSync(path.join(m.profile, 'Default'));
    fs.writeFileSync(path.join(m.profile, 'Default/LOCK'), '');
    assert.equal(veto(), false);
    fs.writeFileSync(file, 'fixture', { flag: 'wx' });
    const before = fs.statSync(file).ino;
    assert.equal(veto(), true);
    if (process.platform === 'win32') assert.equal(activity.observe(state, table).busy, true);
    table.set(919095, { pid: 919095, parent: 1, birth: 'active',
        args: ['chrome', '--user-data-dir=' + m.profile, '--load-extension=' + m.stable] });
    const original = fs.lstatSync;
    for (const code of ['EBUSY', 'EPERM', 'EACCES']) {
        const block = t.mock.method(fs, 'lstatSync', (name, ...args) => {
            if (name === file || name === path.join(m.profile, 'SingletonLock')) {
                throw Object.assign(Error('unavailable'), { code });
            }
            return original(name, ...args);
        });
        assert.equal(veto(), true);
        const snapshot = activity.observe(state, table);
        assert.ok(snapshot.busy && !snapshot.unknown && snapshot.users.length === 1 && snapshot.users[0].eligible);
        block.mock.restore();
    }
    assert.equal(fs.statSync(file).ino, before);
    assert.equal(fs.readFileSync(file, 'utf8'), 'fixture');
    fs.unlinkSync(file);
    assert.equal(veto(), false);
});

test('AC-037 and AC-038 manual profile with positionals binds real preference, sender and 60-second window', async t => {
    const m = await machine(t);
    const dir = path.join(m.profile, 'Default');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'Secure Preferences'), encode({ extensions: { settings: {
        [id]: { path: m.stable, disable_reasons: [] }
    } } }));
    let at = 200000;
    const pid = 919096;
    const browser = { pid, parent: 1, name: 'chrome.exe', birth: 'first' };
    const table = new Map([[process.pid, { parent: process.ppid }], [process.ppid, { parent: pid }]]);
    // Substitute only the OS rows and monotonic time. Parse the real
    // enrolled path/settings, bind sender ancestry, then run the updater.
    const scan = state => ({ ...activity.observe(state, table), at });
    t.mock.method(activity, 'scan', scan);
    t.mock.method(activity, 'steady', () => at);
    await m.offer(issue(m.tmp, 1));
    assert.equal((await updater.tick(m.root)).switches, 1);
    table.set(pid, browser);
    const cmd = 'chrome.exe --user-data-dir="' + m.profile + '"';
    for (const args of [
        cmd + ' https://example.invalid', cmd + ' --profile-directory="Default" -- "https://example.invalid"',
        cmd + ' --single-argument --type=renderer', cmd + ' -- "--user-data-dir=other" "--type=utility"',
        ['chrome', '--user-data-dir=' + m.profile, '-profile-directory=Default', '--', '--type=renderer'],
        ['chrome', '--single-argument', ' \t--user-data-dir=' + m.profile + '\t ',
            ' -profile-directory=Default\t', '\t-- ', '--type=renderer']
    ]) {
        browser.args = args;
        const live = transaction(m.root, scan, true);
        assert.ok(live.busy && !live.unknown && live.users.length === 1);
        assert.ok(live.users[0].eligible && live.users[0].sender && !live.users[0].disabled);
        assert.equal(live.users[0].pid, pid);
    }
    await updater.exchange(m.root, health());
    assert.equal((await m.attest(await updater.challenge(m.root))).phase, 'verified');
    await m.offer(issue(m.tmp, 2));
    browser.args = cmd + ' https://example.invalid';
    await updater.exchange(m.root, { type: 'permission', allowed: true });
    assert.equal((await updater.tick(m.root)).switches, 1);
    table.delete(pid);
    assert.equal((await updater.tick(m.root)).switches, 2);
    browser.birth = 'second';
    browser.args = cmd + ' --profile-directory="Default" -- "https://example.invalid"';
    table.set(pid, browser);
    const started = await updater.tick(m.root);
    assert.ok(started.waiting && !started.ready && !started.unknown);
    at += 59999;
    assert.equal((await updater.tick(m.root)).phase, 'awaiting-load');
    at++;
    const due = await updater.tick(m.root);
    assert.equal(due.phase, 'rollback-pending');
    assert.equal(due.lastFailure, 'timeout');
    assert.equal(due.rollbacks, 0);
    assert.equal(due.current.serial, 2);
    at++;
    assert.deepEqual(serials((await updater.tick(m.root)).quarantined), [2]);
    table.delete(pid);
    assert.equal((await updater.tick(m.root)).phase, 'recovery');
    const note = fs.readFileSync(path.join(m.root, 'RECOVERY.md'), 'utf8');
    for (const word of ['待保存', '原配置', '重新加载', '关联', '活动标签页']) assert.ok(note.includes(word));
});

test('AC-037 neither missing nor changing permissions grant an online switch; recheck all users after staging', async t => {
    const m = await machine(t), c = clock(t);
    await install(m, c, 1);
    const current = fs.statSync(m.stable).ino;
    await m.offer(issue(m.tmp, 2));
    c.open(c.user(), c.user('other', false));
    for (const allowed of [undefined, false, true, false]) {
        if (allowed !== undefined) await updater.exchange(m.root, { type: 'permission', allowed });
        assert.equal((await updater.tick(m.root)).switches, 1);
        assert.equal(fs.statSync(m.stable).ino, current);
    }
    c.open(c.user('other', false));
    assert.equal((await updater.tick(m.root)).switches, 1);
    c.runtime.unknown = true;
    c.runtime.users = [];
    assert.equal((await updater.tick(m.root)).switches, 1);
    c.close();
    c.runtime.unknown = false;
    // A process appeared between the first exit sample and final publication.
    let calls = 0;
    activity.scan.mock.mockImplementation(() => {
        calls++;
        if (calls === 2) c.open();
        return structuredClone(c.runtime);
    });
    assert.equal((await updater.tick(m.root)).switches, 1);
    assert.equal(calls, 2);
    assert.equal(fs.statSync(m.stable).ino, current);
    c.close();
    assert.equal((await updater.tick(m.root)).switches, 2);
    assert.equal((await updater.tick(m.root)).switches, 2);
    assert.equal((await updater.status(m.root)).ready, false);
});

test('AC-037 reject modified private staging bytes before switching and permit a verified retry', async t => {
    const m = await machine(t), c = clock(t);
    await install(m, c, 1);
    const next = issue(m.tmp, 2);
    await m.offer(next);
    const current = fs.statSync(m.stable).ino;
    fs.appendFileSync(path.join(m.root, 'release-2/extension.zip'), 'bad');
    c.close();
    const denied = await updater.tick(m.root);
    assert.equal(denied.current.serial, 1);
    assert.deepEqual(codes(denied), ['install']);
    assert.equal(fs.statSync(m.stable).ino, current);
    assert.equal((await updater.stage(m.root, next.bundle)).pending.serial, 2);
    assert.equal((await updater.tick(m.root)).switches, 2);
});

test('AC-038 timing starts at eligible activation, samples 59999, 60000 and 60001 ms exactly once', async t => {
    const m = await machine(t), c = clock(t);
    await install(m, c, 1);
    await install(m, c, 2);
    const fault = issue(m.tmp, 3);
    await m.offer(fault);
    c.close();
    await updater.tick(m.root);
    c.runtime.at += 1000000;
    assert.equal((await updater.tick(m.root)).waiting, false);
    c.open({ ...c.user(), eligible: false });
    c.runtime.at += 1000000;
    assert.equal((await updater.tick(m.root)).phase, 'awaiting-load');
    c.open();
    const first = await updater.tick(m.root);
    assert.ok(first.waiting && !first.ready);
    c.runtime.at += 59999;
    await updater.exchange(m.root, health('1.0.0'));
    assert.equal((await updater.tick(m.root)).phase, 'awaiting-load');
    c.runtime.at++;
    const late = await updater.exchange(m.root, health());
    assert.ok(late.issues.some(issue => issue.code === 'recovery'));
    const due = await updater.status(m.root);
    assert.equal(due.phase, 'rollback-pending');
    assert.equal(due.current.serial, 3);
    assert.equal(due.rollbacks, 0);
    assert.equal(due.lastFailure, 'timeout');
    c.runtime.at++;
    assert.deepEqual(serials((await updater.tick(m.root)).quarantined), [3]);
    assert.ok(fs.existsSync(path.join(m.root, 'RECOVERY.md')));
    c.close();
    const restored = await updater.tick(m.root);
    assert.equal(restored.phase, 'recovery');
    assert.equal(restored.current.serial, 2);
    assert.equal(restored.verifiedAt, null);
    assert.deepEqual(serials(restored.verified), [2, 1]);
    assert.equal(restored.rollbacks, 1);
    await assert.rejects(updater.challenge(m.root));
    c.open(c.user('new'));
    await updater.tick(m.root);
    c.runtime.at += 180000;
    assert.equal((await updater.tick(m.root)).rollbacks, 1);
    assert.equal((await updater.status(m.root)).phase, 'recovery');
    await updater.exchange(m.root, health());
    assert.equal((await updater.status(m.root)).phase, 'recovery');
    const confirmed = await m.attest(await updater.challenge(m.root));
    assert.equal(confirmed.phase, 'verified');
    assert.equal(fs.existsSync(path.join(m.root, 'RECOVERY.md')), false);
    await assert.rejects(updater.stage(m.root, fault.bundle));
    await assert.rejects(m.offer(issue(m.tmp, 4, { variant: 3 })));
    assert.equal((await updater.tick(m.root)).current.serial, 2);
});

test('AC-038 locked, disconnected and unpaired desktops remain repairable and never trigger a rollback', async t => {
    const m = await machine(t), c = clock(t);
    await install(m, c, 1);
    await m.offer(issue(m.tmp, 2));
    c.close();
    await updater.tick(m.root);
    c.open();
    await updater.tick(m.root);
    c.runtime.at += 59999;
    for (const why of ['locked', 'unavailable', 'unpaired']) {
        const view = await updater.exchange(m.root, health(baseline.version, why));
        assert.deepEqual(view.issues, [{ code: 'repair' }]);
        c.runtime.at += 120001;
        const result = await updater.tick(m.root);
        assert.ok(result.ready && result.phase === 'awaiting-verification');
        assert.equal(result.quarantined.length, 0);
        await assert.rejects(updater.challenge(m.root));
    }
    await updater.exchange(m.root, health());
    assert.equal((await m.attest(await updater.challenge(m.root))).phase, 'verified');
});

test('AC-038 disabled and unknown windows stop the interval and leave durable recovery guidance', async t => {
    const m = await machine(t), c = clock(t);
    await install(m, c, 1);
    await m.offer(issue(m.tmp, 2));
    c.close();
    await updater.tick(m.root);
    c.open();
    await updater.tick(m.root);
    c.runtime.at += 59999;
    c.runtime.unknown = true;
    await updater.tick(m.root);
    c.runtime.unknown = false;
    c.runtime.at += 123456;
    c.open({ ...c.user(), eligible: false, disabled: true });
    assert.equal((await updater.tick(m.root)).phase, 'recovery');
    await updater.exchange(m.root, health());
    assert.equal((await updater.status(m.root)).ready, false);
    c.runtime.at += 123456;
    c.close();
    const stopped = await updater.tick(m.root);
    assert.ok(stopped.rollbacks === 0 && stopped.quarantined.length === 0);
    assert.ok(fs.existsSync(path.join(m.root, 'RECOVERY.md')));
    c.open(c.user('reloaded'));
    await updater.exchange(m.root, health());
    assert.equal((await updater.status(m.root)).phase, 'recovery');
    assert.equal((await m.attest(await updater.challenge(m.root))).phase, 'verified');
});

test('AC-039 signed local witness rejects replay, other launch, different key, nonmatching fill and stale proof', async t => {
    const m = await machine(t), c = clock(t);
    await m.offer(issue(m.tmp, 5));
    await updater.tick(m.root);
    c.open(c.user('unrelated', false));
    await updater.exchange(m.root, health());
    await assert.rejects(updater.challenge(m.root));
    c.open();
    await updater.exchange(m.root, health());
    const initial = await updater.challenge(m.root);
    await assert.rejects(m.attest(initial, generateKeyPairSync('ed25519').privateKey));
    await assert.rejects(m.attest(initial, undefined, false));
    c.runtime.at += 120000;
    await assert.rejects(m.attest(initial));
    const current = await updater.challenge(m.root);
    c.open(c.user('second'));
    await assert.rejects(m.attest(current));
    await updater.exchange(m.root, health());
    await assert.rejects(m.attest(current));
    assert.equal((await updater.status(m.root)).phase, 'awaiting-verification');
    const valid = await updater.challenge(m.root);
    assert.equal((await m.attest(valid)).phase, 'verified');
    await assert.rejects(m.attest(valid));
});

test('AC-039 kill after each rename, recover durable intent once under concurrent independent CLI processes', async t => {
    const m = await machine(t), c = clock(t);
    await install(m, c, 1);
    for (const serial of [2, 3]) {
        const pkg = issue(m.tmp, serial);
        await m.offer(pkg);
        c.close();
        const script = [
            "const fs = require('node:fs'), path = require('node:path');",
            'const rename = fs.renameSync;',
            'fs.renameSync = (a,b) => {',
            '    rename(a,b);',
            "    if (path.basename(" + (serial === 2 ? 'a' : 'b') + ") === 'stable') process.exit(91);",
            '};',
            'require(process.argv[1]).tick(process.argv[2]).catch(() => process.exit(92));'
        ].join('\n');
        const child = spawnSync(process.execPath, ['-e', script, cli, m.root], {
            windowsHide: true, stdio: 'ignore', timeout: 30000
        });
        assert.equal(child.status, 91);
        assert.equal(fs.existsSync(m.stable), serial === 3);
        const outputs = await Promise.all(Array.from({ length: 3 }, async () => {
            const task = spawn(process.execPath, [cli, 'tick', m.root], { stdio: 'ignore', windowsHide: true });
            return (await once(task, 'exit'))[0];
        }));
        assert.deepEqual(outputs, [0, 0, 0]);
        const status = await updater.status(m.root);
        assert.equal(status.phase, 'awaiting-load');
        assert.equal(status.current.archiveSha256, pkg.archiveSha256);
        assert.equal(status.switches, serial);
        assert.equal(fs.readFileSync(path.join(m.stable, 'fixture.css'), 'utf8'), '/* Rehearsal ' + serial + ' */');
        c.open();
        await updater.exchange(m.root, health());
        await m.attest(await updater.challenge(m.root));
    }
    assert.deepEqual(serials((await updater.tick(m.root)).verified), [3, 2]);
});

test('AC-036 fixed HTTP test feed downloads only the three bounded public files after pinning', async t => {
    const seen = [];
    let responseMode = 'ok', bundle;
    const server = http.createServer((request, response) => {
        const relative = /^\/lab\/7\/(proof\.json|proof\.sig|extension\.zip)$/.exec(request.url);
        const anonymous = request.method === 'GET' && !request.headers.authorization && !request.headers.cookie &&
            !request.headers.referer && !request.headers['content-length'];
        seen.push({ name: relative?.[1] || 'unexpected', anonymous });
        if (!relative) { response.writeHead(404); return response.end(); }
        if (responseMode === 'redirect') {
            response.writeHead(302, { location: '/elsewhere' });
            return response.end();
        }
        if (responseMode === 'oversize') {
            response.writeHead(200, { 'content-length': String(MAX_BYTES + 1) });
            response.flushHeaders();
            return response.end('ignored');
        }
        if (responseMode === 'stream') {
            response.writeHead(200, { 'transfer-encoding': 'chunked' });
            response.write(Buffer.alloc(65536));
            return response.end('extra');
        }
        const bytes = fs.readFileSync(path.join(bundle, relative[1]));
        if (responseMode === 'tamper' && relative[1] === 'extension.zip') bytes[50] ^= 1;
        response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes.length });
        response.end(bytes);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const base = 'http://127.0.0.1:' + server.address().port + '/lab/';
    for (const wrong of ['http://example.invalid/', 'file:///lab/', base + '?data=x', base + '#fragment',
        base + '../', base + 'not-a-directory', base + '%2F/', base.replace('127.', 'user@127.')]) {
        assert.throws(() => source(wrong));
    }
    const m = await machine(t, { source: base });
    const pkg = issue(m.tmp, 7);
    bundle = pkg.bundle;
    await assert.rejects(updater.download(m.root, 7));
    assert.deepEqual(seen, []);
    await updater.trust(m.root, pkg.anchor, pkg.pin);
    for (responseMode of ['redirect', 'oversize', 'stream', 'tamper']) {
        await assert.rejects(updater.download(m.root, 7));
        assert.equal((await updater.status(m.root)).pending, null);
        assert.equal(fs.existsSync(m.stable), false);
    }
    responseMode = 'ok';
    const result = await updater.download(m.root, 7);
    assert.equal(result.pending.archiveSha256, pkg.archiveSha256);
    assert.ok(seen.every(item => item.name !== 'unexpected' && item.anonymous));
    assert.deepEqual(seen.slice(-3).map(item => item.name), ['proof.json', 'proof.sig', 'extension.zip']);
    assert.deepEqual(codes(result), ['installable']);
    const count = seen.length;
    await assert.rejects(updater.download(m.root, 7));
    assert.equal(seen.length, count);
    assert.equal((await updater.tick(m.root)).current.serial, 7);
});

test('AC-034 and AC-035 watch starts, reconnects and preserves public evidence alongside device issues', async t => {
    const { repository, branch, fixtureFetch } = require('../integration/public.cjs');
    const m = await machine(t, { repository, branch });
    const pkg = issue(m.tmp, 99);
    await m.offer(pkg);
    const c = clock(t);
    c.open();
    let polls = 0, calls = 0, online = false;
    const observer = require('../observer.cjs');
    const poll = observer.poll;
    t.mock.method(observer, 'poll', async (old, options) => {
        polls++;
        return poll(old, options);
    });
    t.mock.method(os, 'networkInterfaces', () => online ? { lab: [{ internal: false }] } : {});
    t.mock.method(globalThis, 'fetch', (url, options) => { calls++; return fixtureFetch(url, options); });
    const stop = new AbortController();
    const loop = updater.watch(m.root, { signal: stop.signal });
    try {
        const waitFor = async test => {
            for (let i = 0; i < 200; i++) {
                if (test(await updater.status(m.root))) return;
                await new Promise(resolve => setTimeout(resolve, 60));
            }
            throw Error('observer timeout');
        };
        await waitFor(result => codes(result).includes('offline'));
        assert.equal(calls, 0);
        online = true;
        await waitFor(result => result.view.checkedAt && codes(result).includes('conflict'));
        const result = await updater.status(m.root);
        for (const code of ['checks', 'conflict', 'stopped', 'approval', 'installable']) assert.ok(codes(result).includes(code));
        assert.ok(calls > 1 && polls >= 2);
        const before = calls;
        await updater.observe(m.root, { online: true });
        assert.equal(calls, before);
        online = false;
        await waitFor(result => codes(result).includes('offline'));
        const publicView = await updater.exchange(m.root, { type: 'permission', allowed: false });
        assert.deepEqual(Object.keys(publicView).sort(), ['checkedAt', 'issues']);
        assert.equal(publicView.checkedAt, result.view.checkedAt);
        for (const code of ['checks', 'conflict', 'stopped', 'approval', 'installable', 'offline']) {
            assert.ok(publicView.issues.some(item => item.code === code));
        }
        const snapshot = transaction(m.root, state => state.observer, true);
        assert.ok(snapshot.nextAt && snapshot.failedSince && snapshot.scheduledAt && snapshot.pulls.length);
        assert.deepEqual(JSON.parse(execute('status', m.root).stdout).view, publicView);
    } finally {
        stop.abort();
        await loop;
    }
    // Configure only the observer, preserving issuer trust and the C-008 view.
    const snapshot = () => transaction(m.root, s => s, true);
    const before = snapshot();
    for (const value of ['0', '-1', '01', '1e5', '1.1', '--host', '9007199254740992']) {
        await assert.rejects(updater.githubCli(m.root, value));
    }
    assert.deepEqual(JSON.parse(execute('github-cli', m.root, '123').stdout), { githubCli: true });
    assert.deepEqual(snapshot(), { ...before, observerCliId: 123 });
    const adapter = require('../observer/cli.cjs');
    const login = t.mock.method(adapter, 'get', async id => {
        assert.equal(id, 123);
        return null;
    });
    const fetch = (url, options) => url.endsWith('/repos/' + repository) ?
        Response.json({ id: 123, full_name: repository, private: false, visibility: 'public' }) :
        fixtureFetch(url, options);
    const checked = await updater.observe(m.root, { online: true, fetch });
    assert.equal(login.mock.callCount(), 1);
    assert.equal(snapshot().observer.via, 'anonymous');
    assert.ok(!checked.view.issues.some(i => i.code === 'offline'));
    assert.deepEqual(Object.keys(checked.view).sort(), ['checkedAt', 'issues']);
    await updater.githubCli(m.root, 'off');
    assert.equal(snapshot().observerCliId, null);
});

test('AC-037 and AC-039 no private fields, permission history or session details cross the device boundary', async t => {
    const m = await machine(t);
    const marker = randomUUID();
    for (const message of [
        { type: 'permission', allowed: true, count: 0 },
        { type: 'permission', allowed: true, mode: marker },
        { type: 'permission', allowed: 1 },
        { ...health(), url: marker },
        { ...health(), desktop: marker },
        { ...health(), version: marker },
        { ...health(), ready: 'yes' }
    ]) await assert.rejects(updater.exchange(m.root, message));
    const file = path.join(m.root, 'device.sqlite');
    const prior = fs.readFileSync(file);
    for (const allowed of [true, false, true]) {
        assert.deepEqual(await updater.exchange(m.root, { type: 'permission', allowed }), { checkedAt: null, issues: [] });
    }
    assert.deepEqual(fs.readFileSync(file), prior);
    const projection = JSON.stringify(await updater.status(m.root));
    for (const value of [marker, m.profile, m.root, 'allowed']) {
        assert.equal(projection.includes(value), false);
    }
    for (const name of fs.readdirSync(m.root)) {
        const file = path.join(m.root, name);
        if (fs.lstatSync(file).isFile()) assert.equal(fs.readFileSync(file).includes(marker), false);
    }
});
