'use strict';

// No OS registry, desktop API, browser launch, network, timer simulation or
// signing key. The real browser and desktop results live in the device log.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { sha256 } = require('../../../m3/release/archive.cjs');
const { nativeManifest } = require('../../../m1/identity.cjs');
const { custom, official, options, safeError, Failure, bind, createRun } = require('../kit.cjs');
const { validateHost } = require('../windows.cjs');
const { releases, officialFiles, officialRelease } = require('../artifacts.cjs');
const { ownedArguments, Chrome } = require('../chrome.cjs');
const { configuration, settings } = require('../forms.cjs');
const { Desktop, ini, cliFor } = require('../desktop.cjs');
const { confirmed } = require('../journey.cjs');

const root = fs.realpathSync.native(os.tmpdir());
const pin = 'a'.repeat(64);

// Unit controls must never be confused with device JSONL. Keep the test
// runner's own reporting and inspect any fixture record before discarding it.
test.beforeEach(t => {
    const write = process.stdout.write.bind(process.stdout);
    t.mock.method(process.stdout, 'write', (data, ...args) => {
        if (typeof data === 'string' && data.startsWith('{"event":')) {
            assert.equal(data.includes('private-marker'), false);
            return true;
        }
        return write(data, ...args);
    });
});

function temp(t) {
    const dir = fs.mkdtempSync(path.join(root, 'kpxc-control-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

test('legacy CLI substitution is opt-in, bound to the two known files and never follows the upgrade', t => {
    const tmp = temp(t);
    const [bin, legacyCli, upgrade] = ['legacy', 'standard', 'current'].map(name => {
        const dir = path.join(tmp, name);
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, 'keepassxc-cli.exe'), name);
        return dir;
    });
    fs.writeFileSync(path.join(bin, 'KeePassXC.exe'), 'wrong build');
    const args = ['desktop', 'PC', tmp, pin, '--exclusive-lab', '--desktop', bin];
    const other = ['--legacy-cli', legacyCli];
    assert.throws(() => options([...args, ...other]), /legacy-upgrade-only/);
    assert.throws(() => options(['browser', 'PC', tmp, pin, ...other]), /usage/);
    const input = options([...args, '--upgrade', upgrade, ...other]);
    assert.equal(input.legacyCli, legacyCli);
    assert.throws(cliFor({ bin, input }, bin), /legacy-distribution-pair/);
    assert.equal(cliFor({ bin, input }, upgrade)(), path.join(upgrade, 'keepassxc-cli.exe'));
    assert.equal(cliFor({ bin, input: options(args) }, bin)(), path.join(bin, 'keepassxc-cli.exe'));
});

test('Windows modes require a known device, positional trusted digest and explicit desktop isolation', () => {
    const argv = ['desktop', 'PC', root, pin, '--desktop', root, '--upgrade', root,
        '--official', root, pin, '--chrome', root];
    assert.throws(() => options(argv), /dedicated-test-session-required/);
    assert.equal(options([...argv, '--exclusive-lab']).officialPin, pin);
    assert.equal(options(['preflight', 'HC', '--upgrade', root, '--official', root, pin]).device, 'HC');
    for (const args of [
        ['browser', 'HC', root, pin, '--exclusive-lab'], ['verify', 'PC', '.', pin],
        ['browser', 'PC', root, pin, '--profile', root], ['browser', 'HC', root, pin, '--desktop', root],
        ['verify', 'PC', root, ''], ['preflight', 'MacBook'], ['preflight', 'PC', '--chrome', root, '--chrome', root],
        ['desktop', 'HC', root, pin, '--exclusive-lab', '--exclusive-lab']
    ]) assert.throws(() => options(args), Failure);
});

test('controller never serializes arbitrary exception details, CLI paths or rejected payloads', t => {
    const dir = temp(t);
    const marker = 'sensitive-' + path.basename(dir);
    assert.deepEqual(safeError(Error(marker), 'fixture'), { point: 'fixture', outcome: 'BLOCKED' });
    fs.writeFileSync(path.join(dir, 'summary.json'), marker);
    const result = spawnSync(process.execPath, ['--no-warnings', require.resolve('../run.cjs'),
        'verify', 'HC', dir, pin], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout.includes(marker) || result.stdout.includes(dir), false);
    const final = JSON.parse(result.stdout.trim().split('\n').at(-1));
    assert.equal(final.outcome, 'FAIL');
    assert.equal(final.point, 'summary-pin');
    assert.equal(final.milestone, 'BLOCKED');
    assert.equal(final.productionInstallation, false);
});

test('a locally signed test-issuer series cannot stand in for an independently checked M3 rehearsal', t => {
    const dir = temp(t);
    const summary = JSON.stringify({ kind: 'm4-test-fixtures-only', candidateOrigin: 'test-issuer' });
    fs.writeFileSync(path.join(dir, 'summary.json'), summary);
    assert.throws(() => releases({ fixtures: dir, pin: sha256(summary) }), /signed-m3-candidate-required/);
});

test('only this invocation can clean an idle, unmodified test directory', t => {
    const base = temp(t);
    const a = createRun({}, base), b = createRun({}, base);
    assert.notEqual(a.dir, b.dir);
    a.live.add('chrome');
    assert.throws(() => a.remove(), /scratch-in-use/);
    a.live.clear();
    const blocked = path.join(a.profile, 'lockfile');
    fs.writeFileSync(blocked, '');
    assert.throws(() => a.remove(), /scratch-in-use/);
    fs.unlinkSync(blocked);
    const marker = path.join(a.dir, '.owner');
    fs.writeFileSync(marker, 'not-the-marker');
    assert.throws(() => a.remove(), /ownership-lost/);
    assert.ok(fs.existsSync(a.dir));
    b.remove();
    assert.equal(fs.existsSync(b.dir), false);
    assert.ok(fs.existsSync(marker));
});

test('replaced directories, foreign hardlinks and replaced binaries veto use or cleanup', t => {
    const base = temp(t);
    const run = createRun({}, base);
    const file = path.join(base, 'external');
    fs.writeFileSync(file, 'control');
    const assertOriginal = bind(file);
    const hardlink = path.join(run.dir, 'linked');
    fs.linkSync(file, hardlink);
    assert.throws(() => run.remove(), /scratch-link/);
    fs.unlinkSync(hardlink);
    fs.renameSync(file, file + '-prior');
    fs.writeFileSync(file, 'control');
    assert.throws(assertOriginal, /object-replaced/);
    fs.renameSync(run.profile, run.profile + '-prior');
    fs.mkdirSync(run.profile);
    assert.throws(run.remove, /object-replaced/);
});

test('the only local origin for the custom host is the project identity', t => {
    const dir = temp(t);
    const proxy = path.join(dir, 'keepassxc-proxy.exe');
    const file = path.join(dir, 'host.json');
    const data = nativeManifest(proxy);
    fs.writeFileSync(file, JSON.stringify(data));
    validateHost(file, custom, proxy);
    for (const override of [{ path: 'relative.exe' }, { name: official.host }, { type: 'other' },
        { extra: true }, { allowed_origins: [] }, { allowed_origins: [...data.allowed_origins, '*'] },
        { allowed_origins: ['chrome-extension://' + official.id + '/'] }]) {
        fs.writeFileSync(file, JSON.stringify({ ...data, ...override }));
        assert.throws(() => validateHost(file, custom, proxy), /native-manifest/);
    }
});

test('the official tree pin binds all files, missing keys and the custom key are never accepted', t => {
    const dir = temp(t);
    const manifest = { manifest_version: 3, name: 'KeePassXC-Browser',
        version: '1.10.5.1', background: { service_worker: 'worker.js' } };
    const source = path.join(dir, 'worker.js');
    fs.writeFileSync(source, '/* control */');
    fs.mkdirSync(path.join(dir, 'background'));
    fs.writeFileSync(path.join(dir, 'background', 'client.js'), official.host);
    for (const key of [undefined, require('../../../dist/manifest_chromium.json').key]) {
        fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ ...manifest, key }));
        const officialPin = officialFiles(dir).digest;
        assert.throws(() => officialRelease({ official: dir, officialPin }), /official-distribution-required/);
        fs.appendFileSync(source, ' ');
        assert.throws(() => officialRelease({ official: dir, officialPin }), /official-pin/);
    }
});

test('the browser must be the exact pipe-controlled test profile, no unsafe install or sandbox override', t => {
    const run = createRun({}, temp(t));
    run.site = { origin: 'http://127.0.0.1:10000' };
    const browser = new Chrome(run);
    assert.equal(browser.server, run.site); // First form can be private.
    const initial = JSON.parse(fs.readFileSync(path.join(run.profile, 'Default', 'Preferences')));
    assert.equal(initial.extensions, undefined); // No pre-populated developer, incognito or pin state.
    const args = ['--user-data-dir=' + run.profile, '--profile-directory=Default',
        '--headless=new', '--remote-debugging-pipe'];
    assert.ok(ownedArguments(args, run.profile));
    assert.equal(ownedArguments(args, root), false);
    for (const option of ['--no-sandbox', '--load-extension=dir', '--disable-extensions',
        '--disable-extensions-except=dir', '--remote-debugging-port=0', '--enable-unsafe-extension-debugging',
        '--user-data-dir=wrong', '--profile-directory=Default']) {
        assert.equal(ownedArguments([...args, option], run.profile), false);
    }
    assert.equal(ownedArguments(args.slice(0, -1), run.profile), false);
    run.remove();
});

test('site preferences compare by fields, never by the order of object members', async () => {
    const origin = 'http://127.0.0.1:10000';
    const page = { settings: { ...settings(origin), connectionMethod: 'nativemessaging' } };
    const stored = structuredClone(page.settings);
    stored.sitePreferences = stored.sitePreferences.map(rule => Object.fromEntries(Object.entries(rule).reverse()));
    const sync = {};
    const chrome = {
        storage: { local: { get: async () => ({ settings: stored }) }, sync: { get: async () => sync } },
        action: { getUserSettings: async () => ({ isOnToolbar: true }) },
        extension: { isAllowedIncognitoAccess: cb => cb(true) },
        permissions: { contains: async () => true }, notifications: { getPermissionLevel: async () => 'granted' }
    };
    const browser = {
        run: { at() {}, alive() {}, site: { origin }, samples: ['private-marker'] },
        eval: async (fn, arg) => vm.runInNewContext('(' + fn.toString() + ')(arg)', { page, chrome, arg })
    };
    await configuration(browser, custom);
    stored.sitePreferences.reverse();
    await assert.rejects(configuration(browser, custom), /ignore-rule-values/);
    stored.sitePreferences.reverse();
    stored.sitePreferences[0].extra = true;
    await assert.rejects(configuration(browser, custom), /ignore-rule-values/);
    delete stored.sitePreferences[0].extra;
    sync.control = 'private-marker';
    await assert.rejects(configuration(browser, custom), /durable-findings/);
});

test('desktop activation fails closed before any process access unless the test session is exclusive and idle', () => {
    for (const [exclusive, desktopProcesses] of [[false, 0], [true, 1]]) {
        assert.throws(() => new Desktop({ input: { mode: 'desktop', exclusive }, inventory: { desktopProcesses } }),
            /exclusive-session-required/);
    }
    assert.match(ini(), /OpenPreviousDatabasesOnStartup=false/);
    assert.match(ini(), /UpdateBinaryPath=false/);
    assert.match(ini(), /SearchInAllDatabases=false/);
    assert.match(ini(), /RememberLastDatabases=false/);
});

test('file-only recovery, missing health, wrong history, duplicate rollback and stale serial are rejected', () => {
    const seed = { serial: 1, version: '1.0', commit: 'first', archiveSha256: 'old' };
    const candidate = { serial: 2, version: '1.1', commit: 'second', archiveSha256: 'new' };
    const good = { phase: 'verified', ready: true, unknown: false, verifiedAt: 500, switches: 4,
        rollbacks: 1, current: candidate, pending: null, verified: [candidate, seed] };
    const accepts = state => confirmed(state, candidate, 4, { seed, candidate });
    assert.equal(accepts(good), true);
    for (const bad of [{ phase: 'recovery' }, { ready: false }, { verifiedAt: null }, { unknown: true },
        { current: seed }, { verified: [candidate] }, { verified: [seed, candidate] }, { switches: 5 },
        { pending: seed }, { rollbacks: 2 }, { current: { ...candidate, serial: 3 } }]) {
        assert.ok(!accepts({ ...good, ...bad }));
    }
});

test('privacy scan detects an invented marker split across chunks and UTF-16LE, reports counts only', t => {
    const { scan } = require('../privacy.cjs');
    const dir = temp(t);
    const marker = 'positive-control-only';
    fs.writeFileSync(path.join(dir, 'empty'), '');
    fs.writeFileSync(path.join(dir, 'partial'), marker.slice(1));
    assert.deepEqual(scan(dir, [marker]), { files: 2, hits: 0 });
    fs.writeFileSync(path.join(dir, 'split'), Buffer.concat([
        Buffer.alloc(256 * 1024 + 28), Buffer.from(marker)
    ]));
    fs.writeFileSync(path.join(dir, 'wide'), Buffer.from(marker, 'utf16le'));
    assert.deepEqual(scan(dir, [marker]), { files: 4, hits: 2 });
});

test('desktop probe is never a browser command and cannot skip the exclusive-session requirement', () => {
    const args = ['desktop', 'HC', root, pin, '--probe-only'];
    assert.throws(() => options(args), /dedicated-test-session-required/);
    assert.ok(options([...args, '--exclusive-lab']).probeOnly);
    for (const mode of ['preflight', 'verify', 'browser']) {
        const input = mode === 'preflight' ? [mode, 'PC'] : [mode, 'PC', root, pin];
        assert.throws(() => options([...input, '--probe-only']), /usage/);
    }
});

test('only an authenticated supervisor startup response enables subsequent UI operations', async () => {
    const desktop = Object.create(Desktop.prototype);
    const reply = async function* (s) { yield s; };
    for (const value of ['READY_HANDLE', 'READY_FULL']) {
        desktop.lines = reply(value);
        assert.equal(await desktop.response('start', 200), value);
    }
    for (const value of ['OK', 'CLOSED', 'READY', 'foreign raw process detail']) {
        desktop.lines = reply(value);
        await assert.rejects(desktop.response('start', 200), err =>
            err.status === 'BLOCKED' && err.point === 'desktop-start-UNAVAILABLE');
    }
    desktop.lines = reply('CHILD_HANDLE');
    await assert.rejects(desktop.response('start', 200), /desktop-start-CHILD_HANDLE/);
    desktop.lines = reply('BUSY');
    await assert.rejects(desktop.response('proxy', 200), /desktop-proxy-UNAVAILABLE/);
});

test('controller-owned objects must retain their identities throughout cleanup', t => {
    const run = createRun({}, temp(t));
    fs.mkdirSync(run.root);
    run.owned.push(bind(run.root, true));
    fs.renameSync(run.root, run.root + '-original');
    fs.mkdirSync(run.root);
    assert.throws(run.remove, /object-replaced/);
    assert.ok(fs.existsSync(run.root));
});

test('a lost supervisor cannot report success, and only idle + authenticated reopening permits cleanup', async () => {
    const stopped = () => Object.assign(Object.create(Desktop.prototype), {
        run: { live: new Set(['desktop']), checkOfficial() {} },
        child: { stdin: { destroyed: true } }, ready: true, clean: false, nonzero: true,
        ended: Promise.resolve({ code: 1, signal: null }), helper(action) {
            assert.equal(action, 'idle');
            return 'OK';
        }, disk(_item, _waiting, authenticated) { this.diskChecked = true; authenticated(); }
    });
    const gone = stopped();
    await assert.rejects(gone.close(), /abnormal-desktop-supervisor-exit/);
    assert.ok(gone.diskChecked);
    assert.equal(gone.run.live.size, 0);
    const missing = stopped();
    missing.disk = () => { throw new Failure('unauthenticated'); };
    await assert.rejects(missing.close(), /unauthenticated/);
    assert.equal(missing.run.live.size, 1);
    const denied = stopped();
    denied.helper = () => { throw new Failure('unknown-occupancy'); };
    await assert.rejects(denied.close(), /unknown-occupancy/);
    assert.equal(denied.run.live.size, 1);
    assert.equal(denied.diskChecked, undefined);
});

test('a CLI-verified UUID is stable across reopen, and changed contents never become a positive result', t => {
    const file = path.join(temp(t), 'test-database');
    fs.writeFileSync(file, 'synthetic file identity only');
    let answer = 'EMPTY';
    const desktop = Object.assign(Object.create(Desktop.prototype), {
        run: { site: { origin: 'http://127.0.0.1:5001' } }, file,
        cli() { return Buffer.from('<offline-control/>'); },
        helper(action) { assert.equal(action, 'disk'); return answer; }
    });
    assert.ok(desktop.disk());
    const item = { username: randomUUID(), password: randomUUID() };
    assert.equal(desktop.disk(item, true), false);
    answer = 'MATCH ' + 'a'.repeat(32);
    assert.equal(desktop.disk(item), true);
    assert.equal(desktop.disk(item), true);
    answer = 'MATCH ' + 'b'.repeat(32);
    let authenticated = false;
    assert.throws(() => desktop.disk(item, false, () => { authenticated = true; }), /disk-entry-difference/);
    assert.equal(authenticated, true);
    answer = 'DIFFERENT';
    assert.throws(() => desktop.disk(item, true), /disk-entry-difference/);
    assert.throws(() => desktop.disk(), /expected-empty-vault/);
});

test('phase and occupancy diagnostics cannot substitute for a bound desktop response', async () => {
    const desktop = Object.create(Desktop.prototype);
    desktop.lines = (async function* () { yield 'PRE_PIPE_OK'; yield 'COUNT 2'; yield 'OWNER_MULTIPLE'; })();
    await assert.rejects(desktop.response('start', 200), /desktop-start-OWNER_MULTIPLE/);
    assert.equal(desktop.ready, false);
    desktop.lines = (async function* () { yield 'PRE_PIPE_OK'; yield 'READY_HANDLE'; })();
    assert.equal(await desktop.response('start', 200), 'READY_HANDLE');
});

test('first-load setup is single-use and readback never repairs drift after restart or upgrade', async () => {
    const origin = 'http://127.0.0.1:15055';
    let writes = 0;
    const stored = { settings: { sitePreferences: [], connectionMethod: 'nativemessaging' } };
    const page = { settings: structuredClone(stored.settings),
        async initSettings() { this.settings = structuredClone(stored.settings); } };
    const chrome = {
        storage: { local: { get: async () => stored, set: async value => {
            writes++;
            stored.settings = structuredClone(value.settings);
        } }, sync: { get: async () => ({}) } },
        action: { getUserSettings: async () => ({ isOnToolbar: true }) },
        extension: { isAllowedIncognitoAccess: cb => cb(true) },
        permissions: { contains: async () => true }, notifications: { getPermissionLevel: async () => 'granted' }
    };
    const browser = {
        run: { at() {}, alive() {}, site: { origin }, samples: [] }, context: { pages: () => [] },
        eval: (fn, arg) => vm.runInNewContext('(' + fn.toString() + ')(arg)', { page, chrome, arg, setTimeout })
    };
    await configuration(browser, { ...custom, name: 'seed' }, true);
    assert.equal(writes, 1);
    await configuration(browser, { ...custom, name: 'seed' });
    await configuration(browser, { ...custom, name: 'candidate' });
    stored.settings.clearCredentialsTimeout = 5;
    await assert.rejects(configuration(browser, custom), /setting-values/);
    await assert.rejects(configuration(browser, { ...custom, name: 'candidate' }, true), /repeat-settings-initialization/);
    assert.equal(writes, 1);
    assert.equal(stored.settings.clearCredentialsTimeout, 5);
});

test('the Qt diagnostic changes only the private override, with no inherited Qt options or session bypass', () => {
    const { privateEnvironment } = require('../desktop.cjs');
    const source = { SystemRoot: root, QT_ACCESSIBILITY: '0', QT_PLUGIN_PATH: 'unrelated' };
    const normal = privateEnvironment(root, false, source);
    const comparison = privateEnvironment(root, true, source);
    assert.equal(normal.QT_ACCESSIBILITY, '1');
    delete normal.QT_ACCESSIBILITY;
    assert.deepEqual(comparison, normal);
    assert.equal(Object.hasOwn(comparison, 'QT_PLUGIN_PATH'), false);
    assert.equal(source.QT_ACCESSIBILITY, '0');
    const args = ['desktop', 'HC', root, pin, '--qt-default', '--probe-only'];
    assert.throws(() => options(args), /dedicated-test-session-required/);
    assert.ok(options([...args, '--exclusive-lab']).qtDefault);
    assert.throws(() => options(['browser', 'HC', root, pin, '--qt-default']), /usage/);
});

test('a transient old worker is only read, then the same live target must remain stable', async t => {
    const stable = temp(t);
    const data = Buffer.from('/* offline readiness control */');
    fs.writeFileSync(path.join(stable, 'worker.js'), data);
    const release = { id: 'read-only-control', name: 'unit', version: '1.0',
        worker: 'worker.js', files: new Map([['worker.js', { data }]]) };
    const url = 'chrome-extension://' + release.id + '/worker.js';
    let reads = 0;
    const current = { url: () => url, evaluate: async () => { ++reads; return true; } };
    let staleReads = 0;
    const previous = { url: () => url, evaluate: async () => { ++staleReads; throw Error(); } };
    let live = previous;
    const browser = Object.assign(Object.create(Chrome.prototype), {
        run: { at() {}, alive() {}, stable },
        only() {}, context: { serviceWorkers: () => [live] },
        async targets() {
            if (staleReads) live = current;
            return [{ targetId: staleReads ? 'after' : 'before', url }];
        }
    });
    await browser.loaded(release);
    assert.equal(staleReads, 1);
    assert.equal(browser.worker, current);
    assert.ok(reads >= 2);
    current.evaluate = async () => false;
    await assert.rejects(browser.loaded(release), /running-version/);
});

// Boundary test for the controller only. Replace all device operations in
// memory and stop at the first post-threshold file check. This never runs a
// monitor, changes a clock, drives a browser or produces device evidence.
async function interruptedClock({ sameProcess = true, eligible = true, finalAt = 84000 } = {}) {
    const script = fs.readFileSync(require.resolve('../journey.cjs'), 'utf8');
    const sample = { serial: 3 }, candidate = { serial: 2 };
    const stream = [
        { at: 100, start: 100 }, { at: 21000, unknown: true },
        { at: 24000, start: 24000 }, { at: 79500, start: 24000 }, { at: finalAt, rollback: true }
    ];
    if (finalAt < 79500) stream.splice(3, 1);
    let entry = { at: 0 };
    const events = [];
    const boundary = new Error('threshold accepted');
    const mocks = {
        '../../m4/updater.cjs': {
            async status() {
                entry = stream.shift();
                assert.ok(entry);
                return { current: sample, switches: 3, rollbacks: 0, ready: false, verifiedAt: null,
                    waiting: !!entry.start, unknown: !!entry.unknown, lastFailure: entry.rollback ? 'timeout' : null,
                    phase: entry.rollback ? 'rollback-pending' : 'awaiting-load', quarantined: entry.rollback ? [sample] : [] };
            }
        },
        '../../m4/engine/store.cjs': {
            transaction(_root, read, readOnly) {
                assert.equal(readOnly, true);
                const key = entry.at === 100 || sameProcess ? 'same' : 'different';
                return read({ runs: entry.start ? [{ start: entry.start, key }] : [] });
            }
        },
        '../../m4/engine/activity.cjs': {
            steady: () => entry.at,
            scan: () => ({ busy: true, guests: [], users: [{ pid: 7, key: 'same', eligible }] })
        },
        '../../m4/integration/device.cjs': { matches: (a, b) => a === b, installed() { throw boundary; } },
        './kit.cjs': {
            ...require('../kit.cjs'), emit: (event, result) => events.push({ event, result }),
            async until(_run, fn) {
                while (stream.length) if (await fn()) return;
                throw Error('incomplete clock');
            }
        }
    };
    const scope = { module: { exports: {} }, require: name => mocks[name] || {} };
    vm.runInNewContext(script + '\nmodule.exports.probe = rollback;', scope);
    const browser = { child: { pid: 7 }, async open() {}, async loaded() {}, async alive() {} };
    try { await scope.module.exports.probe({ browser, releases: { fault: sample, candidate }, at() {} }); }
    catch (error) {
        if (error !== boundary) throw error;
        assert.equal(events[0].event, 'load-interrupted');
        assert.equal(events[0].result.sampleOutcome, 'BLOCKED');
        assert.equal(events[1].event, 'new-load-clock');
        assert.equal(events[1].result.priorTimeCreditedMs, 0);
        return;
    }
    assert.fail('threshold boundary was not checked');
}

test('an interrupted interval contributes zero time, and a different or ineligible browser cannot resume it', async () => {
    await interruptedClock();
    await assert.rejects(interruptedClock({ finalAt: 60100 }), /fault-threshold-or-quarantine/);
    await assert.rejects(interruptedClock({ sameProcess: false }), /new-load-clock/);
    await assert.rejects(interruptedClock({ eligible: false }), /load-interrupted/);
});

test('every reopen requires the original installation to remain disabled, present and worker-free', async t => {
    const dir = temp(t);
    const data = Buffer.from('offline comparison only');
    fs.writeFileSync(path.join(dir, 'control'), data);
    const release = { ...official, version: '1.10.5.1', files: new Map([['control', { data }]]) };
    const row = { id: release.id, type: 'extension', version: release.version, enabled: false, installType: 'development' };
    let records = [row], workers = [];
    const chrome = { management: { getAll: async () => records } };
    const browser = Object.assign(Object.create(Chrome.prototype), {
        run: { at() {}, official: release, officialDir: dir }, launches: 2, officialReloaded: true,
        manager: { evaluate: (fn, arg) => vm.runInNewContext('(' + fn.toString() + ')(arg)', { chrome, arg }) },
        cardState: async (installed, enabled) => {
            assert.equal(installed, release);
            assert.equal(enabled, false);
        },
        targets: async () => workers
    });
    await browser.retainedOfficial('startup');
    for (records of [[], [row, row], [{ ...row, enabled: true }], [{ ...row, version: '1' }],
        [{ ...row, installType: 'normal' }]]) {
        await assert.rejects(browser.retainedOfficial('startup'), /official-missing-or-enabled/);
    }
    records = [row];
    workers = [{}];
    await assert.rejects(browser.retainedOfficial('restore'), /disabled-official-worker/);
    workers = [];
    fs.writeFileSync(path.join(dir, 'control'), 'changed');
    await assert.rejects(browser.retainedOfficial('startup'), /installed-bytes/);
    await assert.rejects(browser.install(release), /official-reinstall/);
    browser.officialReloaded = false;
    await assert.rejects(browser.retainedOfficial('startup'), /missing-official-reload/);
});

test('one manager reload and a binding check must precede disable, recovery only enables the original', async () => {
    const actions = [];
    const scope = {
        module: { exports: {} }, require: name => name === './kit.cjs' ? require('../kit.cjs') : {},
        mark: action => actions.push(action)
    };
    vm.runInNewContext(fs.readFileSync(require.resolve('../forms.cjs'), 'utf8') +
        '\nconfiguration = async (_b, _r, first) => mark(first ? "init" : "read");' +
        '\nsubmit = async b => { ++b.run.site.posts; mark("submit"); };' +
        '\nfill = async () => mark("fill");', scope);
    const browser = {
        run: { at() {}, site: { posts: 0 }, live: new Set(),
            desktop: { associate: async (_b, _r, first) => actions.push(first ? 'pair' : 'recheck') } },
        install: async () => actions.push('install'), loaded: async () => actions.push('loaded'),
        switchEnabled: async (_item, active) => actions.push(active ? 'enable' : 'disable'),
        only: async () => actions.push('only'), reload: async () => actions.push('reload'),
        home: { close: async () => {} }
    };
    await scope.module.exports.officialTransition(browser, official, false);
    assert.deepEqual(actions, ['install', 'loaded', 'init', 'pair', 'submit', 'only', 'reload', 'loaded',
        'read', 'recheck', 'only', 'disable']);
    actions.length = 0;
    browser.run.live.add('watch');
    await assert.rejects(scope.module.exports.officialTransition(browser, official, true), /updater-still-running/);
    assert.deepEqual(actions, []);
    browser.run.live.clear();
    await scope.module.exports.officialTransition(browser, official, true);
    assert.deepEqual(actions, ['enable', 'loaded', 'read', 'recheck', 'fill', 'submit', 'only']);
});

test('a reused label or successful test-associate alone cannot substitute for the original pairing', async () => {
    const hash = randomUUID(), keyRing = {};
    const keepass = {
        databaseHash: hash, keyRing, isConnected: true, isKeePassXCAvailable: true,
        currentKeePassXC: '2.8.0', isAssociated: () => !!keyRing[hash],
        testAssociation: async () => true, associate: async () => 2
    };
    const chrome = { runtime: { id: official.id }, storage: { local: { get: async () => ({ keyRing }) } } };
    const browser = { eval: async (fn, arg) => vm.runInNewContext('(' + fn.toString() + ')(arg)', {
        chrome, arg, keepass, keepassClient: { nativePort: true }, TextEncoder, crypto: globalThis.crypto
    }) };
    const desktop = Object.assign(Object.create(Desktop.prototype), {
        run: { at() {}, alive() {}, inventory: { desktop: '2.8.0.0' } }, labels: {}, bindings: new Map(),
        ensure: async () => {}, request: async (action, label) => {
            assert.equal(action, 'pair');
            keyRing[hash] = { hash, id: label, key: randomUUID(), created: 1234, lastUsed: 1234 };
        }
    });
    await desktop.associate(browser, official, true);
    keyRing[hash].lastUsed++;
    await desktop.associate(browser, official, false);
    await assert.rejects(desktop.associate(browser, official, true), /unplanned-repairing/);
    const prior = keyRing[hash].key;
    keyRing[hash].key = randomUUID();
    await assert.rejects(desktop.associate(browser, official, false), /pairing-replaced/);
    keyRing[hash].key = prior;
    keyRing[hash].created++;
    await assert.rejects(desktop.associate(browser, official, false), /pairing-replaced/);
});

// Exercise the executable's actual browser-only ordering in memory. No
// process, browser, user profile or native host is launched by this fixture.
function browserSequence({ withOfficial = false, failAt, grants = {} } = {}) {
    const events = [];
    const release = { ...custom, name: 'candidate' };
    const step = action => {
        events.push(action);
        if (action === failAt) throw new Failure('stop-' + action);
    };
    const chrome = {
        action: { getUserSettings: async () => ({ isOnToolbar: grants.pinned ?? true }) },
        extension: { isAllowedIncognitoAccess: done => done(grants.incognito ?? true) },
        permissions: { contains: async () => grants.permission ?? true },
        notifications: { getPermissionLevel: async () => grants.level ?? 'granted' }
    };
    const browser = {
        open: async () => step('open'), close: async () => step('close'),
        install: async item => { assert.equal(item, release); step('install'); },
        permissions: async () => step('grant'),
        only: async item => { assert.equal(item, release); step('only'); },
        loaded: async (item, recovery) => {
            assert.equal(item, release);
            assert.equal(recovery, undefined);
            step('loaded');
        },
        eval: async fn => {
            step('grants');
            return vm.runInNewContext('(' + fn.toString() + ')()', { chrome });
        },
        assertEmpty: async item => { assert.equal(item, release); step('empty'); },
        switchEnabled: async (item, enabled) => { assert.equal(enabled, false); step('disable'); }
    };
    const forms = {
        configuration: async (target, item, first) => {
            assert.equal(target, browser);
            assert.equal(item, release);
            step(first ? 'initialize' : 'read-only');
        },
        exerciseSessions: async () => step('three-scenarios'),
        officialTransition: async (_browser, _release, restored) => step(restored ? 'restore' : 'official')
    };
    const scope = {
        module: { exports: {} }, process: { env: {} },
        require: name => name === './forms.cjs' ? forms : name === './kit.cjs' ? require('../kit.cjs') : {}
    };
    vm.runInNewContext(fs.readFileSync(require.resolve('../run.cjs'), 'utf8') +
        '\nmodule.exports.probe = browserRun;', scope);
    const run = { browser, at() {}, official: withOfficial ? official : undefined };
    return { events, execute: () => scope.module.exports.probe(run, release) };
}

test('standalone browser grants finish in a separate process before one settings initialization', async () => {
    const probe = browserSequence();
    await probe.execute();
    assert.deepEqual(probe.events, [
        'open', 'install', 'grant', 'only', 'close',
        'open', 'loaded', 'grants', 'empty', 'initialize', 'close',
        'open', 'loaded', 'read-only', 'empty', 'three-scenarios', 'close'
    ]);
});

test('missing enrollment, incomplete exit, failed script proof, lost grants or residue stop before any write', async () => {
    for (const failAt of ['only', 'close', 'loaded', 'empty']) {
        const probe = browserSequence({ failAt });
        await assert.rejects(probe.execute(), /stop-/);
        assert.equal(probe.events.at(-1), failAt);
        assert.equal(probe.events.filter(x => x === 'install').length, 1);
        assert.equal(probe.events.includes('initialize'), false);
    }
    for (const grants of [{ pinned: false }, { incognito: false }, { permission: false }, { level: 'unknown' }]) {
        const probe = browserSequence({ grants });
        await assert.rejects(probe.execute(), /post-grant-permissions/);
        assert.equal(probe.events.at(-1), 'grants');
        assert.equal(probe.events.filter(x => x === 'grant').length, 1);
        assert.equal(probe.events.includes('initialize'), false);
    }
});

test('standalone browser never reinstalls or repeats settings, reads or submissions after failure', async () => {
    for (const failAt of ['initialize', 'read-only', 'three-scenarios']) {
        const probe = browserSequence({ failAt });
        await assert.rejects(probe.execute(), /stop-/);
        for (const name of ['install', 'grant', 'initialize', failAt]) {
            assert.equal(probe.events.filter(e => e === name).length, 1);
        }
        assert.equal(probe.events.at(-1), failAt);
    }
});

test('browser with an explicit store control retains its original two-launch sequence', async () => {
    const probe = browserSequence({ withOfficial: true });
    await probe.execute();
    assert.deepEqual(probe.events, [
        'open', 'official', 'install', 'grant', 'loaded', 'initialize', 'close',
        'open', 'loaded', 'read-only', 'empty', 'three-scenarios', 'disable', 'restore', 'close'
    ]);
});

// Exercise the actual session openPrivate/submit helpers and the Windows
// controller with in-memory Chrome and loopback responses, never a browser.
function windowSequence(fault) {
    const site = { origin: 'http://127.0.0.1:12345', posts: 0 };
    const run = { site, samples: [], at(step) { this.step = step; } };
    const regular = { windowId: 11, incognito: false, status: 'complete' };
    const manager = { ...regular, id: 21, url: 'chrome://extensions/' };
    const home = { ...regular, id: 22 };
    const signup = { ...regular, id: 23, url: site.origin + '/signup', openerTabId: home.id };
    const privateHome = { id: 25, windowId: 12, incognito: true, status: 'complete', url: site.origin + '/home' };
    const privateForm = { ...privateHome, id: 26, url: signup.url };
    const tabs = [manager, { ...manager, id: 20 }, { ...regular, id: 24, url: site.origin + '/home' }];
    if (fault === 'existing') tabs.push(privateHome);
    const events = [], reports = [], delayed = new Set();
    let data = {}, focused = 11, active = manager.id, nonce = 0;
    const post = (mode, input) => {
        events.push(mode);
        ++site.posts;
        const createdAt = Date.now();
        data['registration.' + mode] = [{ mode, ...input, route: 'pending', phase: 'idle', result: 'unconfirmed',
            origin: site.origin, topOrigin: site.origin, attempts: [{ kind: 'register' }], createdAt,
            expiresAt: createdAt + 600000, extended: false, reminded: false }];
    };
    const win = id => ({ id, incognito: id === 12, type: 'normal', focused: focused === id,
        tabs: tabs.filter(t => t.windowId === id) });
    const chrome = {
        storage: { session: { get: async () => data } }, alarms: { get: async () => undefined },
        windows: {
            create: async opt => {
                assert.ok(opt.incognito && opt.focused && opt.url === privateHome.url);
                tabs.push(privateHome);
                focused = 12;
                events.push('private-home');
                return win(12);
            },
            get: async id => win(id),
            getAll: async opt => {
                const all = [win(11)];
                if (tabs.includes(privateHome)) all.push(win(12));
                if (opt?.populate) {
                    if (fault === 'extra') all[1].tabs.push({ ...privateHome, id: 99 });
                    if (fault === 'swapped') all[1].tabs = [{ ...privateHome, id: 99 }];
                    if (fault === 'another') all.push(win(13), { ...win(14), incognito: true });
                }
                return all;
            },
            remove: async id => {
                assert.equal(id, 12);
                assert.equal(tabs.at(-1), privateHome);
                events.push('private-close');
                if (fault !== 'linger') tabs.pop();
                if (fault === 'moved') home.windowId = 17;
                if (fault === 'manager') manager.id = 31;
                if (fault === 'duplicate') tabs.push({ ...home, id: 27 });
                if (fault === 'opener') signup.openerTabId = 24;
                if (fault === 'lost-on-close') delete data['registration.incognito'];
                if (fault === 'replaced-row') {
                    const [row] = data['registration.incognito'];
                    ++row.createdAt;
                    ++row.expiresAt;
                }
            },
            update: async (id, args) => {
                assert.equal(args.focused, true);
                if (id === 11) {
                    assert.ok(!tabs.includes(privateHome));
                    events.push('focus');
                    if (fault === 'lost') delete data['registration.incognito'];
                }
                if (fault !== 'private' || id !== 11) focused = id;
            },
            getLastFocused: async () => win(focused)
        },
        tabs: {
            create: async opt => {
                const entry = opt.windowId === 12 ? privateForm : home;
                assert.equal(opt.windowId, entry.windowId);
                assert.equal(opt.active, true);
                if (entry === home) assert.match(opt.url, /\/home#private-marker-/);
                else assert.equal(opt.url, signup.url);
                entry.url = opt.url;
                tabs.push(entry);
                active = entry.id;
                events.push(entry === home ? 'home-create' : 'private-form');
                return fault === 'misplaced' ? { ...entry, windowId: 33 } : entry;
            },
            remove: async id => {
                assert.equal(id, privateForm.id);
                assert.equal(tabs.pop(), privateForm);
                events.push('redirect-closed');
            },
            get: async id => {
                const t = tabs.find(t => t.id === id);
                if (!t) throw Error('closed');
                return { ...t, active: active === t.id };
            },
            update: async (id, args) => {
                assert.equal(args.active, true);
                events.push(id);
                active = id;
            },
            query: async filter => {
                if (filter.active) {
                    assert.equal(filter.windowId, 11);
                    const current = tabs.find(t => t.id === active);
                    return [{ ...current, id: fault === 'substitute' ? 29 : current.id, active: true }];
                }
                if (run.step.endsWith('-binding') && !delayed.has(run.step)) {
                    delayed.add(run.step);
                    return tabs.map(t => ({ ...t, status: 'loading', url: '', active: t.id === active }));
                }
                return tabs.map(t => ({ ...t, active: t.id === active }));
            }
        }
    };
    const session = new (require('node:events').EventEmitter)();
    const inputs = [{}, {}, {}];
    const button = { getBoundingClientRect: () => ({ x: 0, y: 0, width: 2, height: 2 }) };
    const document = { readyState: 'complete', hidden: false, hasFocus: () => focused === 12,
        querySelectorAll: selector => selector === 'div' ? [{ style: { all: 'unset' } }] : inputs,
        querySelector: () => button, elementFromPoint: () => button };
    session.send = async (method, args) => {
        if (method === 'Target.getTargets') return { targetInfos: [{ type: 'page', url: signup.url, targetId: 'form' }] };
        if (method === 'Target.attachToTarget') return { sessionId: 'test' };
        assert.equal(method, 'Target.sendMessageToTarget');
        const command = JSON.parse(args.message);
        let result = {};
        if (command.method === 'Runtime.evaluate') {
            result = { result: { value: vm.runInNewContext(command.params.expression, { document }) } };
        } else if (command.params.type === 'mouseReleased') {
            post('incognito', { username: inputs[0].value, password: inputs[1].value });
            privateForm.url = site.origin + '/done';
            for (const input of inputs) delete input.value;
        }
        session.emit('Target.receivedMessageFromTarget', { sessionId: 'test', message: JSON.stringify({ id: command.id, result }) });
    };
    const evaluate = (fn, arg, globals) => vm.runInNewContext('(' + fn.toString() + ')(arg)', { ...globals, arg });
    const noop = async () => {};
    const fields = ['Account', 'New password', 'Repeat'].map(label => ({
        label, waitFor: noop, isEditable: () => true, fill(value) { this.value = value; }
    }));
    const page = entry => ({
        url: () => entry.url, bringToFront: async () => { active = entry.id; },
        evaluate: (fn, arg) => evaluate(fn, arg, { location: { href: entry.url }, document: {
            readyState: 'complete', hidden: false, hasFocus: () => fault !== 'blur', querySelectorAll: () => fields
        } })
    });
    const start = { ...page(home), waitForEvent: async () => popup,
        getByRole: () => ({ click: async () => { tabs.push(signup); } }) };
    const popup = { ...page(signup), opener: async () => start, waitForURL: noop, waitForFunction: noop,
        waitForEvent: noop, getByLabel: label => fields.find(f => f.label === label),
        getByRole: () => ({ click: async () => {
            post('regular', { username: fields[0].value, password: fields[1].value });
            tabs.pop();
        } }) };
    const pendingSession = { count: mode => data['registration.' + mode]?.length || 0 };
    const browser = { run, session, manager: page(manager), context: { pages: () => [start] },
        eval: (fn, arg) => evaluate(fn, arg, { chrome, pendingSession }), reload: noop, switchEnabled: noop,
        open: noop, close: noop, loaded: noop, assertEmpty: async () => { data = {}; } };
    const kit = { ...require('../kit.cjs'), until: async (run, read) => {
        const value = await read() || await read();
        if (!value) throw new Failure(run.step + '-timeout');
        return value;
    }, emit: (event, fields) => {
        assert.doesNotMatch(JSON.stringify(fields), /private-marker|127\.0\.0\.1|chrome:\/\/|[\da-f]{8}-[\da-f]{4}-/);
        reports.push({ event, ...fields });
    } };
    const scope = { module: { exports: {} }, observed: () => events.push('recognized'), require: name => {
        if (name === './kit.cjs') return kit;
        if (name === 'node:crypto') return { randomUUID: () => 'private-marker-' + ++nonce };
        if (name.startsWith('../session/')) return require('../' + name);
        return {};
    } };
    vm.runInNewContext(fs.readFileSync(require.resolve('../forms.cjs'), 'utf8') +
        '\nignoreRules = configuration = async () => {}; recognized = observed;', scope);
    return { events, reports, execute: () => scope.module.exports.exerciseSessions(browser, custom) };
}

const privatePost = ['private-home', 25, 'private-form', 26, 'incognito', 'redirect-closed'];
const pairedPosts = [...privatePost, 'private-close', 'focus', 22, 'focus', 23, 'recognized', 'regular'];

test('delayed manager and page URLs bind once, and the private window vanishes before each regular submission', async () => {
    const probe = windowSequence();
    await probe.execute();
    assert.deepEqual(probe.events, ['home-create', ...Array(3).fill(pairedPosts).flat()]);
    assert.deepEqual(probe.reports.filter(e => e.event === 'accepted').map(e => e.action), ['reload', 'disable', 'exit']);
    assert.equal(probe.reports.filter(e => e.event === 'registration-private-closed' && e.retained === 1).length, 3);
    assert.equal(probe.reports.filter(e => e.event === 'registration-focus' && e.activeTab && e.windowFocused &&
        e.lastFocused && e.documentReady && e.documentFocused && e.visible && e.tabReady).length, 6);
});

test('a conflicting private window, extra tab, replaced home or lingering window prevents a regular submission', async () => {
    for (const fault of ['existing', 'extra', 'swapped', 'another', 'linger']) {
        const probe = windowSequence(fault);
        await assert.rejects(probe.execute(), /registration-private-(conflict|close-owner|gone-timeout)/);
        const expected = fault === 'existing' ? [] : privatePost;
        assert.deepEqual(probe.events, ['home-create', ...expected, ...fault === 'linger' ? ['private-close'] : []]);
    }
});

test('a misplaced or moved home, replaced manager, duplicate URL or wrong opener never authorizes a form', async () => {
    for (const fault of ['misplaced', 'moved', 'manager', 'duplicate', 'opener']) {
        const probe = windowSequence(fault);
        await assert.rejects(probe.execute(), /registration-(home|signup)-(create-owner|owner|ambiguous)/);
        const expected = fault === 'misplaced' ? [] : [...privatePost, 'private-close'];
        assert.deepEqual(probe.events, ['home-create', ...expected, ...fault === 'opener' ? ['focus', 22] : []]);
    }
});

test('same-URL substitution, wrong focused window and real DOM blur fail independently with no replay', async () => {
    for (const [fault, flag] of [['substitute', 'activeTab'], ['private', 'windowFocused'], ['blur', 'documentFocused']]) {
        const probe = windowSequence(fault);
        await assert.rejects(probe.execute(), /registration-home-focus-timeout/);
        assert.deepEqual(probe.events, ['home-create', ...privatePost, 'private-close', 'focus', 22]);
        assert.equal(probe.reports.find(e => e.event === 'registration-focus')[flag], false);
    }
});

test('lost or replaced private candidates fail before reset, without another submit', async () => {
    for (const fault of ['lost-on-close', 'replaced-row', 'lost']) {
        const probe = windowSequence(fault);
        await assert.rejects(probe.execute(), /check-mode-counts-timeout/);
        const expected = fault === 'lost' ? pairedPosts : [...privatePost, 'private-close'];
        assert.deepEqual(probe.events, ['home-create', ...expected]);
        assert.equal(probe.reports.some(e => e.event === 'accepted'), false);
    }
});
