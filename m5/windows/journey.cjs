'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: pause } = require('node:timers/promises');
const { verify } = require('../../m3/verify.cjs');
const u = require('../../m4/updater.cjs');
const { transaction } = require('../../m4/engine/store.cjs');
const { steady, scan } = require('../../m4/engine/activity.cjs');
const { stage, matches, installed } = require('../../m4/integration/device.cjs');
const { check, need, emit, until, within, fileId } = require('./kit.cjs');
const { Desktop } = require('./desktop.cjs');
const { register } = require('./windows.cjs');
const { configuration, createEntry, officialTransition, fill } = require('./forms.cjs');

// Link watch's lifetime to an anonymous pipe. No PID file, scheduled job,
// background service or killing by image name (not even for this test).
async function watch(run) {
    run.at('start-watch');
    const child = spawn(process.execPath, ['--no-warnings', __filename], {
        cwd: run.dir, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true
    });
    run.live.add('watch');
    let stopping = false;
    child.stdin.on('error', () => {});
    const ended = new Promise(resolve => {
        child.once('error', () => resolve(null));
        child.once('close', (code, signal) => {
            if (!stopping) run.lost = true;
            resolve({ code, signal });
        });
    });
    run.stopWatch = async () => {
        stopping = true;
        child.stdin.end();
        const exit = await within(ended, 25000, 'watch-exit');
        need(exit?.code === 0 && !exit.signal && !child.killed, 'watch-interrupted');
        run.live.delete('watch');
        run.stopWatch = null;
        emit('watch-stopped', { exitCode: 0 });
    };
    const [ready] = await within(once(child.stdout, 'data'), 15000, 'watch-start');
    need(ready.toString().trim() === 'READY', 'watch-unavailable');
    emit('watch-started', { independentProcess: true, networkEnabled: false });
}

async function monitor() {
    const dir = process.cwd();
    need(/^kpxc-m5-[a-f0-9]{24}-[a-zA-Z0-9]{6}$/.test(path.basename(dir)) &&
        fs.lstatSync(path.join(dir, '.owner')).isFile() && process.argv.length === 2, 'watch-root');
    const root = path.join(dir, 'device');
    need(transaction(root, state => !state.repository && !state.source && state.profiles.length === 1 &&
        state.profiles[0].path === path.join(dir, 'test profile'), true), 'watch-scope');
    const control = new AbortController();
    process.stdin.once('end', () => control.abort());
    process.stdin.once('error', () => control.abort());
    process.stdin.resume();
    process.stdout.write('READY\n');
    await u.watch(root, { signal: control.signal });
}
if (require.main === module) monitor().catch(() => { process.exitCode = 2; process.stdin.destroy(); });

function confirmed(state, release, switches, releases) {
    const history = switches === 1 ? [releases.seed] : [releases.candidate, releases.seed];
    return state.phase === 'verified' && state.ready && !state.unknown && !!state.verifiedAt &&
        state.switches === switches && state.rollbacks === Number(switches === 4) &&
        !state.pending && matches(state.current, release) && state.verified.length === history.length &&
        history.every((item, i) => matches(state.verified[i], item));
}

function retained(run, state) {
    const history = state.switches === 1 ? [run.releases.seed] : [run.releases.candidate, run.releases.seed];
    check(state.verified.length === history.length, 'history-count');
    for (const [index, release] of history.entries()) {
        const dir = path.join(run.root, 'release-' + release.serial);
        const report = verify(dir, release.anchor, release.pin, 0);
        check(matches(state.verified[index], release) && matches(report, release), 'retained-package');
    }
}

async function confirm(run, release, switches, initial = false) {
    const browser = run.browser;
    if (!initial) {
        await browser.open();
        await browser.loaded(release, switches === 4);
        await browser.assertEmpty(release);
    }
    await configuration(browser, release);
    if (initial) await createEntry(browser);
    else await run.desktop.associate(browser, release, false);
    run.at('maintenance-receipt-' + release.name);
    await until(run, async () => {
        const s = await u.status(run.root);
        check(matches(s.current, release) && !s.quarantined.some(q => q.serial === release.serial),
            'unexpected-generation');
        if (switches === 4) check(s.phase === 'recovery' && !s.verifiedAt, 'premature-recovery');
        else if (initial || switches === 2) {
            check(!s.verifiedAt && s.phase !== 'verified', 'verified-before-real-fill');
        }
        return s.ready && !s.unknown && !s.view.issues.some(i => i.code === 'repair');
    }, 44000);
    await fill(browser, release, async (tab, equal) => {
        run.at('m4-attest-' + release.name);
        let matched = 0, rejected = 0;
        const compare = async target => {
            const result = await equal(target);
            if (target === tab && result) ++matched;
            if (target !== tab && !result) ++rejected;
            return result;
        };
        const start = steady();
        try {
            await within(u.verifyLoaded(run.root, browser.context, tab, compare), 45000, 'verify-loaded');
            check(matched >= 2 && rejected === 1, 'missing-fill-control');
        } catch (error) {
            const state = await u.status(run.root);
            emit('attest-incomplete', { name: release.name, durationMs: steady() - start,
                matched, rejected, expectedPageStillEqual: await equal(tab).catch(() => false),
                workerPresent: browser.context.serviceWorkers().includes(browser.worker),
                ready: state.ready, unknown: state.unknown, repair: state.view.issues.some(i => i.code === 'repair') });
            throw error;
        }
    });
    const state = await u.status(run.root);
    check(confirmed(state, release, switches, run.releases) &&
        !state.view.issues.some(i => ['repair', 'recovery', 'install'].includes(i.code)) &&
        !fs.existsSync(path.join(run.root, 'RECOVERY.md')), 'unverified-after-fill');
    retained(run, state);
    emit('verified-load', { name: release.name, version: release.version, switches, rollbacks: state.rollbacks,
        retained: state.verified.length, retainedSignatures: true, freshNativeAndFill: true, negativeControl: true });
}

async function afterExit(run, next, count, recovery = false) {
    const r = run;
    await r.browser.close();
    r.at(recovery ? 'file-rollback' : 'wait-for-switch-' + next.name);
    const s = await until(r, async () => {
        const now = await u.status(r.root);
        return now.switches >= count && now;
    }, 65000, 250);
    check(s.switches === count && !s.ready && !s.verifiedAt && !s.pending && matches(s.current, next) &&
        s.rollbacks === Number(recovery) && s.phase === (recovery ? 'recovery' : 'awaiting-load'),
    'incorrect-switch-or-early-verification');
    installed(r.stable, next);
    emit('file-switch', { name: next.name, version: next.version, switches: count, rollbacks: s.rollbacks,
        verified: false, phase: s.phase });
}

async function upgrade(run, current, next, count) {
    run.at('stage-' + next.name);
    const old = fileId(run.stable);
    await stage(run.root, next);
    const start = steady();
    do {
        await run.browser.alive();
        const s = await u.status(run.root);
        check(matches(s.current, current) && matches(s.pending, next) && s.switches === count - 1 &&
            !s.rollbacks && fileId(run.stable) === old, 'switch-while-active');
        await pause(400);
    } while (steady() - start < 6500);
    installed(run.stable, current);
    emit('deferred-while-active', { name: next.name, switchesWhileActive: 0, observedMs: steady() - start });
    await afterExit(run, next, count);
}

async function rollback(run) {
    const { fault, candidate } = run.releases;
    const opened = steady();
    await run.browser.open();
    await run.browser.loaded(fault);
    run.at('eligible-without-health');
    await until(run, async () => {
        const s = await u.status(run.root);
        check(!s.ready && !s.verifiedAt && s.phase === 'awaiting-load' && matches(s.current, fault),
            'wrong-fault-activation');
        return s.waiting && !s.unknown;
    }, 30000);
    const clock = () => transaction(run.root, s => s.runs.length === 1 ? s.runs[0] : null, true);
    const initial = clock();
    let first = initial?.start;
    need(Number.isSafeInteger(first) && first >= opened && first <= steady(), 'fault-clock');
    run.at('fault-threshold');
    let prior = -1, elapsed, interruptedAt = null, interruptions = 0;
    await until(run, async () => {
        const s = await u.status(run.root);
        elapsed = steady() - first;
        check(matches(s.current, fault) && !s.ready && !s.verifiedAt && s.switches === 3 && !s.rollbacks,
            'fault-switched-early');
        await run.browser.alive();
        if (interruptedAt !== null) {
            // Only M4 can start another eligible interval. Never add time
            // across a gap, tick the updater here, or restart the browser.
            check(s.phase === 'awaiting-load' && !s.quarantined.length && !s.lastFailure,
                'rollback-during-interruption');
            if (s.unknown || !s.waiting) return false;
            const fresh = clock();
            need(fresh?.key === initial.key && !fresh.ready && Number.isSafeInteger(fresh.start) &&
                fresh.start >= interruptedAt && fresh.start <= steady(), 'new-load-clock');
            first = fresh.start;
            interruptedAt = null;
            prior = -1;
            emit('new-load-clock', { sameBrowser: true, priorTimeCreditedMs: 0, interruptions });
            return false;
        }
        if (s.phase !== 'rollback-pending') {
            const currentClock = clock();
            const sameClock = elapsed > 59000 || (currentClock?.key === initial.key && currentClock.start === first);
            if (!(s.waiting && !s.unknown && s.phase === 'awaiting-load' && sameClock)) {
                const state = transaction(run.root, snapshot => snapshot, true);
                const current = scan(state);
                const diagnostic = {
                    runCount: state.runs.length, intervalMs: elapsed, priorMs: prior,
                    sameClock, clockPresent: state.runs.length === 1, phase: s.phase,
                    waiting: s.waiting, unknown: s.unknown, chromeAlive: true,
                    liveUnknown: current.unknown, busy: current.busy, users: current.users.length,
                    matchingBrowser: current.users.some(user => user.pid === run.browser.child.pid),
                    eligible: current.users.filter(user => user.eligible).length,
                    disabled: current.users.filter(user => user.disabled).length, guests: current.guests.length
                };
                emit('load-interrupted', { ...diagnostic, sampleOutcome: 'BLOCKED' });
                need(s.phase === 'awaiting-load' && s.unknown && !s.waiting && !state.runs.length &&
                    !s.quarantined.length && !s.lastFailure && !current.unknown && current.busy &&
                    current.users.length === 1 && current.users[0].key === initial.key &&
                    diagnostic.matchingBrowser && diagnostic.eligible === 1 && !diagnostic.disabled &&
                    !diagnostic.guests, 'load-interrupted');
                interruptedAt = first + elapsed;
                ++interruptions;
                return false;
            }
            if (elapsed < 60000) prior = elapsed;
            return false;
        }
        check(elapsed >= 60000 && s.lastFailure === 'timeout' && s.quarantined.length === 1 &&
            matches(s.quarantined[0], fault), 'fault-threshold-or-quarantine');
        need(prior >= 55000, 'missing-pre-threshold-sample');
        return true;
    }, 180000, 250);
    installed(run.stable, fault);
    emit('timeout', { lastBeforeMs: prior, detectedMs: elapsed, interruptions,
        continuousThresholdMs: 60000, quarantined: 1, rollbacks: 0 });
    await afterExit(run, candidate, 4, true);
    await pause(3500);
    const waiting = await u.status(run.root);
    check(waiting.phase === 'recovery' && !waiting.verifiedAt && !waiting.ready && !waiting.unknown &&
        waiting.view.issues.some(i => i.code === 'recovery') && waiting.quarantined.length === 1 &&
        matches(waiting.quarantined[0], fault) &&
        fs.lstatSync(path.join(run.root, 'RECOVERY.md')).isFile(), 'file-only-recovery');
    retained(run, waiting);
    emit('recovery-pending', { instructions: true, reportedRestored: false });
    await confirm(run, candidate, 4);
    run.at('quarantine-repeat');
    let rejected = false;
    try { await u.stage(run.root, fault.bundle); }
    catch (err) { rejected = err.message === 'release-rejected'; }
    const final = await u.status(run.root);
    check(rejected && confirmed(final, candidate, 4, run.releases) && final.quarantined.length === 1 &&
        matches(final.quarantined[0], fault), 'reinstalled-fault');
    emit('quarantine', { refused: true, automaticReinstalls: 0 });
}

async function journey(run) {
    const { seed, candidate, fault } = run.releases;
    const browser = run.browser;
    const desktop = run.desktop = new Desktop(run);
    await desktop.start();
    await register(run, desktop.proxy());
    await browser.open();
    if (run.official) await officialTransition(browser, run.official, false);
    await browser.install(seed);
    await browser.permissions();
    await browser.loaded(seed);
    await configuration(browser, seed, true);
    await browser.close();
    await watch(run);
    await browser.open();
    await browser.loaded(seed);
    await browser.assertEmpty(seed);
    await confirm(run, seed, 1, true);
    for (const bin of [run.bin, run.input.upgrade].filter(Boolean)) {
        await browser.close();
        await desktop.close();
        await desktop.start(bin);
        await confirm(run, seed, 1);
    }
    await upgrade(run, seed, candidate, 2);
    await confirm(run, candidate, 2);
    await upgrade(run, candidate, fault, 3);
    await rollback(run);
    await run.stopWatch();
    await browser.switchEnabled(candidate, false);
    await run.release();
    if (run.official) {
        run.checkOfficial();
        await officialTransition(browser, run.official, true);
        run.checkOfficial();
    }
    await browser.close();
    await desktop.close();
    emit('desktop-evidence', { officialRestored: !!run.official, desktopUpgrade: !!run.input.upgrade,
        switches: 4, rollbacks: 1, temporaryHosts: 0, recheckedDatabase: true });
}

module.exports = { journey, confirmed };
