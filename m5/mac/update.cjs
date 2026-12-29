'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ROOT } = require('../../m3/release/contract.cjs');
const { read, write, exists, identity } = require('../../m4/engine/store.cjs');
const { checkTree } = require('../../m4/engine/releases.cjs');
const { verifyLoaded } = require('../../m4/tests/updater-lab.cjs');
const { mark, until, within, emit, check } = require('./common.cjs');
const c = require('./browser.cjs');

const matches = (actual, item) => !!actual && !!item && ['serial', 'version', 'commit', 'worker', 'archiveSha256']
    .every(key => actual[key] !== undefined && actual[key] === item[key]);
const issue = (snapshot, code) => snapshot.view.issues.some(i => i.code === code);
const retained = (state, ...items) => state.verified.length === items.length &&
    items.every((item, i) => matches(state.verified[i], item));
const quarantined = (state, fault) => state.quarantined.length === 1 && matches(state.quarantined[0], fault);
const recovery = (s, { seed, candidate, fault }) => s.phase === 'recovery' && matches(s.current, candidate) &&
    !s.pending && s.rollbacks === 1 && s.switches === 4 && s.lastFailure === 'timeout' &&
    !s.verifiedAt && issue(s, 'recovery') && !issue(s, 'install') && !s.unknown &&
    retained(s, candidate, seed) && quarantined(s, fault);

// Chrome's child can be denied access to Documents by macOS. Use a private
// source-only snapshot for the native host and watcher. The independent
// Playwright witness stays in the test driver. Never copy a prebuilt observer.
async function init(run) {
    mark(run, 'CREATE_TEST_UPDATER');
    const names = ['.github/workflows/m3-release.yml', 'dist/manifest_chromium.json',
        'keepassxc-browser/background/client.js', 'm1/identity.cjs', 'm1/identity.json', 'm3/verify.cjs',
        'm3/gate.cjs', 'm3/release/archive.cjs', 'm3/release/contract.cjs', 'm3/release/worker.cjs',
        'm4/engine/mac.c', 'm4/updater.cjs', 'm4/host.cjs'];
    for (const dir of ['m4/engine', 'm3/gate']) {
        for (const entry of fs.readdirSync(path.join(ROOT, dir))) {
            if (/^[\w-]+\.cjs$/.test(entry)) names.push(dir + '/' + entry);
        }
    }
    const runtime = path.join(run.root, 'runtime');
    run.runtime = new Map();
    for (const name of names) {
        const source = path.join(ROOT, name), target = path.join(runtime, name);
        check(fs.realpathSync.native(source) === source, 'runtime-source');
        const bytes = read(source, 1024 * 1024);
        fs.mkdirSync(path.dirname(target), { mode: 0o700, recursive: true });
        write(target, bytes);
        run.runtime.set(target, bytes);
    }
    run.program = path.join(runtime, 'm4', 'updater.cjs');
    run.api = require(run.program);
    run.device = path.join(run.root, 'device');
    check(!exists(run.device), 'device');
    const { stable } = await run.api.init(run.device, { profiles: [run.lab.profile] });
    check(stable === path.join(run.device, 'stable') && !exists(stable) && exists(path.join(run.device, 'mac-observe')),
        'observer');
    run.deviceId = identity(fs.statSync(run.device));
    run.lab.extension = stable;
    attestRuntime(run);
}

function attestRuntime(run) {
    check(run.device === path.join(run.root, 'device') && fs.realpathSync.native(run.device) === run.device &&
        identity(fs.statSync(run.device)) === run.deviceId, 'device-replaced');
    for (const [file, bytes] of run.runtime) check(read(file, 1024 * 1024).equals(bytes), 'runtime-changed');
}

function assertWatch(run) {
    const { monitor } = run;
    check(monitor && monitor.pid > 1 && monitor.spawnfile === process.execPath && !monitor.killed &&
        !run.watchExit && !run.watchError && monitor.exitCode === null && monitor.signalCode === null &&
        monitor.spawnargs.length === 4 && monitor.spawnargs[1] === run.program &&
        monitor.spawnargs[2] === 'watch' && monitor.spawnargs[3] === run.device, 'watcher');
    if (run.d) {
        const proc = run.d.processIdentity(monitor.pid);
        check(proc.parent === process.pid && proc.command === monitor.spawnargs.join(' '), 'watch-parent');
    }
}
function watch(run) {
    mark(run, 'START_WATCH');
    attestRuntime(run);
    check(!run.monitor && !run.watchStopped, 'watch-duplicate');
    const child = spawn(process.execPath, [run.program, 'watch', run.device], {
        cwd: run.root, env: { ...run.env, NODE_NO_WARNINGS: '1' }, stdio: 'ignore', detached: false
    });
    run.monitor = child;
    child.once('error', () => { run.watchError = true; });
    child.once('exit', (code, signal) => { run.watchExit = { child, code, signal }; });
    assertWatch(run);
    emit('UPDATER_STARTED', { independent: true, remote: false });
}
async function stop(run) {
    if (!run.monitor) return;
    mark(run, 'STOP_WATCH');
    const child = run.monitor;
    try {
        if (!run.stopRequested) {
            assertWatch(run);
            run.stopRequested = true;
            check(child.kill('SIGTERM'), 'watch-stop');
        }
        await until(run, () => run.watchExit, 18000);
        check(run.watchExit.child === child && run.watchExit.code === 0 && !run.watchExit.signal &&
            !run.watchError && run.stopRequested, 'watch-exit');
        delete run.monitor;
        run.watchStopped = true;
        emit('UPDATER_STOPPED', { normal: true });
    } finally { if (run.monitor) run.monitor.unref(); }
}
async function sample(run, test, timeout = 40000, interval = 350) {
    return until(run, async () => {
        if (run.monitor) assertWatch(run);
        const state = await run.api.status(run.device);
        return test(state) && state;
    }, timeout, interval);
}

async function stage(run, item) {
    mark(run, 'STAGE_' + item.name.toUpperCase());
    attestRuntime(run);
    const trust = await run.api.trust(run.device, item.anchor, item.pin);
    check(trust.serial === item.serial && trust.fingerprint === item.pin, 'pin');
    const received = await run.api.stage(run.device, item.bundle);
    check(matches(received.pending, item) && !received.sensitive.length && !received.reviewKey &&
        issue(received, 'installable') && !issue(received, 'approval') && !issue(received, 'install'), 'stage');
    emit('STAGED_' + item.name.toUpperCase(), { serial: item.serial, approvalsGranted: 0, signatureVerified: true });
}
function awaiting(s, item, switches) {
    return matches(s.current, item) && !s.pending && !s.ready && !s.verifiedAt && !s.rollbacks &&
        !s.quarantined.length && s.switches === switches && s.phase === 'awaiting-load' &&
        !s.unknown && !issue(s, 'install');
}
async function seed(run) {
    const { seed } = run.releases;
    check(!run.chromeOpen, 'active');
    await stage(run, seed);
    const s = await run.api.tick(run.device);
    check(awaiting(s, seed, 1) && retained(s), 'initial');
    checkTree(run.lab.extension, seed.files);
}
async function certify(run, item, tab, restored = false) {
    mark(run, 'NATIVE_HEALTH');
    const { seed, candidate, fault } = run.releases;
    const panel = await run.lab.panel();
    try {
        await sample(run, s => {
            check(matches(s.current, item) && !s.pending && !s.unknown && !issue(s, 'install') &&
                (restored ? recovery(s, run.releases) : !s.rollbacks && !s.quarantined.length), 'before-proof');
            return s.ready && !issue(s, 'repair');
        });
    } finally { await panel.close(); }
    mark(run, 'INDEPENDENT_FILL_VERIFICATION');
    await tab.bringToFront();
    let correct = 0, rejected = 0;
    await within(verifyLoaded(run.device, run.context, tab, async page => {
        const fields = await page.evaluate(() => Array.from(document.forms[0].querySelectorAll('input'), i => i.value));
        const match = fields.length === 2 && !!run.expected.username && !!run.expected.password &&
            fields[0] === run.expected.username && fields[1] === run.expected.password;
        if (match) ++correct;
        else ++rejected;
        return match;
    }), 45000);
    const after = await run.api.status(run.device);
    check(correct >= 2 && rejected >= 1 && after.phase === 'verified' && after.verifiedAt && after.ready &&
        !after.unknown && !issue(after, 'recovery') && !issue(after, 'repair') && !issue(after, 'install') &&
        !exists(path.join(run.device, 'RECOVERY.md')) && matches(after.current, item) &&
        (item === seed ? retained(after, seed) : retained(after, candidate, seed)) &&
        (restored ? after.rollbacks === 1 && quarantined(after, fault) : !after.rollbacks), 'fill-witness');
    emit(restored ? 'ROLLBACK_VERIFIED' : 'ACTUAL_LOAD_VERIFIED', { version: item.version, serial: item.serial,
        correct, rejected, retained: after.verified.length, ready: true, verified: true, rollbacks: after.rollbacks });
}
async function upgrade(run, current, next, count) {
    const old = identity(fs.statSync(run.lab.extension));
    await stage(run, next);
    mark(run, 'VETO_WHILE_RUNNING');
    const started = performance.now();
    let samples = 0;
    await sample(run, s => {
        c.own(run);
        check(s.phase === 'verified' && matches(s.current, current) && matches(s.pending, next) &&
            s.switches === count - 1 && !s.unknown && s.ready && !issue(s, 'install'), 'unsafe-switch');
        return ++samples >= 3 && performance.now() - started >= 1800;
    }, 15000);
    checkTree(run.lab.extension, current.files);
    check(identity(fs.statSync(run.lab.extension)) === old, 'stable-moved');
    emit('ACTIVE_PROFILE_PROTECTED', { samples, activeSwitches: 0 });
    await c.close(run);
    mark(run, 'WAIT_FOR_AUTOMATIC_SWITCH');
    const state = await sample(run, s => {
        check(s.switches <= count && !issue(s, 'install'), 'switch');
        return awaiting(s, next, count);
    });
    checkTree(run.lab.extension, next.files);
    check(count === 2 ? retained(state, run.releases.seed) : retained(state, current, run.releases.seed), 'history');
    emit('AUTOMATIC_SWITCH', { version: next.version, switches: count, verified: false, afterExit: true });
}
async function rollback(run) {
    const { fault, seed, candidate } = run.releases;
    await c.open(run, fault);
    await c.loaded(run, fault);
    mark(run, 'WAIT_FOR_MISSING_RECEIPT');
    let first, last, samples = 0;
    await sample(run, s => {
        const elapsed = Math.floor(performance.now() - run.launchedAt);
        check(matches(s.current, fault) && !s.ready && !s.verifiedAt && s.switches === 3 && !s.rollbacks &&
            !s.pending && retained(s, candidate, seed) && !issue(s, 'install'), 'premature-rollback');
        c.own(run);
        if (run.child && samples % 8 === 0) run.d.owner(run);
        ++samples;
        if (s.phase === 'rollback-pending') {
            check(first !== undefined && elapsed >= 60000 && s.lastFailure === 'timeout' && quarantined(s, fault) &&
                issue(s, 'recovery') && !s.unknown, 'timeout');
            emit('ROLLBACK_PENDING', { firstMs: first, lastMs: last, elapsedMs: elapsed, samples, browserActive: true });
            return true;
        }
        check(s.phase === 'awaiting-load' && !s.quarantined.length, 'premature-failure');
        if (s.waiting && !s.unknown) { first ??= elapsed; last = elapsed; }
        return false;
    }, 100000, 430);
    checkTree(run.lab.extension, fault.files);
    await c.close(run);
    run.faultExited = true;
    mark(run, 'FILES_RESTORED_ONLY');
    await sample(run, s => recovery(s, run.releases) && !s.ready);
    checkTree(run.lab.extension, candidate.files);
    check(read(path.join(run.device, 'RECOVERY.md')).length > 0, 'recovery-instructions');
    emit('FILES_RESTORED', { rollbacks: 1, retained: 2, loaded: false, verified: false, pending: true });
}
async function replay(run) {
    mark(run, 'QUARANTINE_REPLAY');
    const { fault, candidate, seed } = run.releases;
    let refused = false;
    try { await run.api.stage(run.device, fault.bundle); }
    catch (error) { check(error.message === 'release-rejected', 'unexpected-refusal'); refused = true; }
    check(refused, 'reinstalled');
    await c.close(run);
    const at = performance.now();
    let samples = 0;
    await sample(run, s => {
        check(s.phase === 'verified' && !s.pending && matches(s.current, candidate) &&
            s.switches === 4 && s.rollbacks === 1 && quarantined(s, fault) && retained(s, candidate, seed), 'replay');
        return ++samples >= 3 && !s.ready && !s.unknown && performance.now() - at > 1800;
    });
    checkTree(run.lab.extension, candidate.files);
    emit('REPLAY_REFUSED', { rejected: true, samples, newInstalls: 0 });
}
module.exports = { init, attestRuntime, watch, stop, seed, certify, upgrade, rollback, replay,
    matches, awaiting, recovery, retained };
