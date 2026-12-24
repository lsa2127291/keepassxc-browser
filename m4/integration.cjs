'use strict';

// No traces, recordings, screenshots, user profile, global registration or
// private release authority. The only CLI output is a bounded public report.
delete process.env.DEBUG;
delete process.env.PWDEBUG;
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { ROOT, read, contains } = require('../m3/release/contract.cjs');
const { check, sha256, inspect, MAX_BYTES } = require('../m3/release/archive.cjs');
const { createHost } = require('../m1/mock.cjs');
const { wait } = require('../m1/browser.cjs');
const { Browser, site } = require('./integration/browser.cjs');
const { series, verified } = require('./integration/fixtures.cjs');
const { start, stage, matches, active, installed, switched } = require('./integration/device.cjs');
const { install } = require('./integration/relay.cjs');
const { repository, branch, fixtureFetch } = require('./integration/public.cjs');
const u = require('./updater.cjs');

let step = 'input';
let diagnostic;
const mark = name => { step = name; };

function input(dir, args) {
    const version = require('../package.json').version;
    const name = 'keepassxc-browser_' + version + '_chromium.zip';
    let archive, trusted, commit = null, tree = null;
    if (args[0] === '--gate') {
        const [ , expected, digest, trial, root ] = args;
        check(args.length === 5 && version === expected && [ trial, root ].every(value =>
            typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)) && trial !== root &&
            path.isAbsolute(process.env.M1_OUTPUT), 'gate binding');
        archive = path.join(process.env.M1_OUTPUT, name);
        check(sha256(read(archive, MAX_BYTES)) === digest, 'gate digest');
        commit = trial;
        tree = root;
    } else if (args[0] === '--verified') {
        check(args.length === 5, 'verified arguments');
        trusted = verified(...args.slice(1));
        archive = path.join(trusted.bundle, 'extension.zip');
        commit = trusted.commit;
        tree = JSON.parse(read(trusted.anchor)).tree;
    } else if (args.length === 1) {
        archive = args[0];
    } else {
        check(args.length === 0, 'arguments');
        const output = process.env.M1_OUTPUT || dir;
        if (!process.env.M1_OUTPUT) execFileSync(process.execPath, [ 'build.js', '--skip-translations' ], {
            cwd: ROOT, stdio: 'pipe', timeout: 90000, env: {
                PATH: process.env.PATH, M1_OUTPUT: dir, HOME: dir, TMPDIR: dir
            }
        });
        archive = path.join(output, name);
    }
    check(path.isAbsolute(archive), 'absolute archive');
    const bytes = read(archive, MAX_BYTES);
    const { archiveSha256 } = inspect(bytes, version);
    if (args[0] === '--gate') check(archiveSha256 === args[2], 'gate digest changed');
    check(!trusted || trusted.archiveSha256 === archiveSha256, 'candidate changed');
    const releases = series(dir, bytes, trusted);
    return { releases, evidence: { kind: 'm4-isolated-browser-v1',
        source: trusted ? 'verified-m3-rehearsal' : 'test-issuer', version, archiveSha256, commit, tree } };
}

async function confirm(root, browser, monitor, relay, release, recovery = false) {
    const { page, equal } = await browser.verify();
    const offset = relay.events().length;
    const popup = await browser.popup(await browser.create('/wake'));
    try {
        await wait(() => popup.evaluate(version => {
            const element = document.getElementById('maintenance');
            return !element?.hidden && element.querySelector('header span')?.textContent.includes(version) &&
                !!element.querySelector('[data-code="conflict"]');
        }, release.version));
        await wait(() => relay.events().slice(offset).includes('ready-ok'));
        await wait(() => relay.events().slice(offset).includes('allow'));
    } finally { await popup.close(); }
    const before = await monitor.until(s => s.ready && !s.unknown);
    check(before.phase === (recovery ? 'recovery' : 'awaiting-verification') && !before.verifiedAt &&
        matches(before.current, release), 'premature verification');
    const after = await u.verifyLoaded(root, browser.context, page, equal);
    check(after.phase === 'verified' && after.verifiedAt && matches(after.verified[0], release) &&
        !after.view.issues.some(i => [ 'recovery', 'repair' ].includes(i.code)), 'unverified');
    await browser.counts(0, 0);
    await page.close();
    return after;
}

async function busy(root, browser, relay, seed, candidate, inode) {
    mark('stage-upgrade');
    const before = await stage(root, candidate);
    check(before.phase === 'verified' && matches(before.current, seed), 'candidate replaced active version');
    const stillRunning = () => active(root, browser.stable, seed, inode, 1);
    await stillRunning();
    mark('missing-permission');
    // Drop a real exchange after staging, while the last sample was true.
    relay.disconnect();
    const unavailable = await browser.popup(await browser.create('/wake'));
    try {
        await wait(() => relay.events().includes('disconnected'));
        await stillRunning();
    } finally {
        await unavailable.close();
        relay.reconnect();
    }
    mark('private-submission');
    const from = relay.events().length;
    browser.host.entries.push(browser.entry());
    const incognito = await browser.submit(true, 1);
    const privatePanel = await browser.popup(incognito);
    try {
        await privatePanel.has('待保存 · 1');
        await wait(() => relay.events().slice(from).includes('hold'));
        await stillRunning();
    } finally { await privatePanel.close(); }
    const busyFrom = relay.events().lastIndexOf('hold');
    mark('regular-submissions');
    await browser.submit(false, 12);
    await stillRunning();
    mark('maintenance');
    const tab = await browser.create('/login');
    const toolbar = await browser.toolbar(tab, seed.version);
    mark('clear-regular');
    await browser.clear(tab, 12);
    await stillRunning();
    await browser.counts(0, 1);
    check(busyFrom >= from && !relay.events().slice(busyFrom).includes('allow'), 'private submission lost');
    mark('clear-private');
    const marker = relay.events().length;
    await browser.clear(incognito, 1);
    await wait(() => relay.events().slice(marker).includes('allow'));
    await stillRunning();
    browser.host.entries.pop();
    check(browser.host.writes === 0 && browser.context.browser().isConnected(), 'browser interference');
    return [ { name: 'permission', privatePending: 1, regularPending: 12,
        runningSwitches: 0, missingSwitches: 0 }, toolbar ];
}

async function failure(root, browser, monitor, relay, fault, candidate, candidateInode) {
    mark('stage-fault');
    await stage(root, fault);
    await active(root, browser.stable, candidate, candidateInode, 2);
    await browser.close();
    const bad = await switched(monitor, browser.stable, fault, 3);
    mark('load-fault');
    const offset = relay.events().length;
    const start = performance.now();
    await browser.launch(fault, true);
    await monitor.until(s => s.waiting && !s.ready && !s.unknown);
    mark('timeout');
    const rollback = await monitor.until(s => {
        check(!s.ready && s.switches === 3 && s.rollbacks === 0 && !s.verifiedAt, 'unexpected fault progress');
        return s.phase === 'rollback-pending';
    }, 100000);
    const elapsedMs = Math.floor(performance.now() - start);
    check(elapsedMs >= 60000 && rollback.lastFailure === 'timeout' && rollback.quarantined.some(q => matches(q, fault)) &&
        !relay.events().slice(offset).some(name => name.startsWith('ready-') || name === 'failed') &&
        browser.context.browser().isConnected() && installed(browser.stable, fault) === bad, 'early rollback');
    mark('file-rollback');
    await browser.close();
    await switched(monitor, browser.stable, candidate, 4, true);
    const filesOnly = await u.status(root);
    check(filesOnly.rollbacks === 1 && filesOnly.view.issues.some(v => v.code === 'recovery') &&
        fs.lstatSync(path.join(root, 'RECOVERY.md')).isFile(), 'missing recovery instructions');
    return elapsedMs;
}

async function run(dir, args) {
    const { evidence, releases: { seed, candidate, fault } } = input(dir, args);
    const root = path.join(dir, 'device');
    const profile = path.join(dir, 'profile');
    fs.mkdirSync(profile, { mode: 0o700 });
    let host, server, browser, monitor, relay;
    try {
        mark('first-install');
        const { stable, manifest } = await u.init(root, { profiles: [ profile ], repository, branch });
        check(stable === path.join(root, 'stable'), 'unexpected stable directory');
        await stage(root, seed);
        const first = await u.tick(root);
        check(first.phase === 'awaiting-load' && first.switches === 1 && matches(first.current, seed), 'first install');
        const initial = installed(stable, seed);
        const observed = await u.observe(root, { online: true, fetch: fixtureFetch });
        check(observed.view.checkedAt && [ 'conflict', 'checks', 'stopped', 'approval' ].every(code =>
            observed.view.issues.some(i => i.code === code)), 'missing observer issues');
        host = await createHost(dir);
        server = await site();
        relay = install(dir, profile, host.proxy, manifest);
        browser = new Browser(profile, stable, host, server.origin);
        mark('seed-browser');
        await browser.setup(seed);
        monitor = await start(root);
        mark('seed-verify');
        await confirm(root, browser, monitor, relay, seed);
        const cases = [ { name: 'seed', paired: true, filled: true } ];
        cases.push(...await busy(root, browser, relay, seed, candidate, initial));
        mark('exit-upgrade');
        await browser.close();
        const upgraded = await switched(monitor, stable, candidate, 2);
        check(upgraded !== initial, 'no directory replacement');
        mark('candidate-browser');
        await browser.launch(candidate);
        mark('candidate-verify');
        await confirm(root, browser, monitor, relay, candidate);
        cases.push({ name: 'upgrade', paired: true, filled: true, settings: true, switches: 1 });
        const elapsedMs = await failure(root, browser, monitor, relay, fault, candidate, upgraded);
        cases.push({ name: 'fault', receipts: 0, earlyRollback: false, fileOnlyVerified: false });
        mark('recovery-browser');
        await browser.launch(candidate);
        mark('recovery-verify');
        const restored = await confirm(root, browser, monitor, relay, candidate, true);
        check(restored.verified.length === 2 && matches(restored.verified[1], seed) && restored.rollbacks === 1 &&
            !fs.existsSync(path.join(root, 'RECOVERY.md')), 'wrong backup set');
        mark('quarantine');
        await browser.close();
        let rejected = false;
        try { await u.stage(root, fault.bundle); } catch { rejected = true; }
        const end = await u.tick(root);
        check(rejected && end.phase === 'verified' && end.quarantined.some(q => matches(q, fault)) &&
            end.switches === 4 && end.rollbacks === 1 && !end.pending && matches(end.current, candidate), 'fault replay');
        installed(stable, candidate);
        cases.push({ name: 'recovery', paired: true, filled: true, settings: true, retained: 2, reinstalled: 0 });
        mark('privacy');
        const events = relay.events();
        const health = events.filter(name => name === 'ready-ok').length;
        const permissions = events.filter(name => [ 'allow', 'hold' ].includes(name)).length;
        check(health >= 3 && permissions >= 3 && !events.includes('invalid') && !events.includes('failed') &&
            !host.writes && !browser.leaks && !browser.errors, 'privacy failure');
        for (const file of fs.readdirSync(root, { recursive: true })) {
            const name = path.join(root, file);
            if (!fs.lstatSync(name).isFile()) continue;
            const data = fs.readFileSync(name);
            check(!browser.samples.some(value => data.includes(value)), 'unexpected test value');
        }
        cases.push({ name: 'privacy', unexpectedFields: 0, writes: host.writes, leaks: browser.leaks });
        return { ...evidence, chrome: browser.chrome, versions: browser.versions, elapsedMs, health, permissions, cases };
    } catch (error) {
        const events = relay?.events() || [];
        diagnostic = { ...browser?.diagnostic(), held: events.filter(v => v === 'hold').length,
            allowed: events.filter(v => v === 'allow').length, invalid: events.filter(v => v === 'invalid').length,
            disconnected: events.filter(v => v === 'disconnected').length };
        throw error;
    } finally {
        try { await browser?.close(); } finally {
            try { await monitor?.stop(); } finally {
                try { await host?.close(); } finally { await server?.close(); }
            }
        }
    }
}

async function main(args) {
    check([ 'darwin', 'linux' ].includes(process.platform) && !contains(ROOT, fs.realpathSync(os.tmpdir())),
        'isolated native hosts required');
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'm4-browser-')));
    try {
        return await run(dir, args);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
}

module.exports = { main };
if (require.main === module) {
    main(process.argv.slice(2)).then(report => console.log(JSON.stringify(report)), () => {
        console.error(JSON.stringify({ stage: step, pass: false, ...diagnostic }));
        process.exitCode = 1;
    });
}
