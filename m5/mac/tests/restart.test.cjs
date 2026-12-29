'use strict';

// In-memory lifecycle only. No application, browser, socket or database.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { parse, upgradeDesktop } = require('../run.cjs');

const restart = '--run-isolated-macos-with-desktop-restart';
const standard = '--run-isolated-macos';
const inputs = ['build', 'fixtures', 'store', 'former', 'current'].map(name => path.resolve(name));

function fixture(mode = restart) {
    const steps = [], evidence = [];
    const apps = [{ version: '2.7.12' }, { version: '2.8.0' }];
    const seed = {}, worker = {}, original = { pid: 10, exitCode: null, signalCode: null };
    const stats = { reads: 1, writes: 0, associations: 0 };
    const run = {
        mode: parse([mode, ...inputs]).mode, apps, desktop: apps[0], appId: {}, releases: { seed },
        child: original, lockId: {}, socketId: {}, chromeOpen: true, expected: {},
        primary: { rootUuid: 'test-root' }, entry: { uuid: 'test-entry' },
        emit(stage, counts) { evidence.push({ stage, ...counts }); },
        readDatabase(first) {
            assert.equal(first, false);
            assert.ok(!run.child && !run.chromeOpen);
            steps.push('reopen');
        },
        checkPeer() { steps.push('peer'); },
        d: {
            mark() {},
            stopDesktop() {
                assert.equal(run.chromeOpen, false);
                steps.push('quit ' + run.child.pid);
                run.child.exitCode = 0;
                for (const key of ['child', 'socketId', 'lockId']) delete run[key];
            },
            proxyCheck(r, expected, uuid) {
                assert.equal(r, run);
                assert.equal(expected, run.expected);
                assert.equal(uuid, 'test-entry');
                steps.push('proxy ' + run.child.pid);
                ++stats.reads;
                return { count: 1, match: true };
            }
        }
    };
    const desktop = {
        installDesktop(r, index) {
            assert.equal(index, 1);
            assert.ok(!r.child && !r.chromeOpen);
            steps.push('upgrade');
            r.desktop = apps[index];
        },
        start(r) {
            assert.ok(!r.child && !r.chromeOpen);
            steps.push('start ' + r.desktop.version);
            r.child = { pid: r.desktop === apps[0] ? 11 : 12, exitCode: null, signalCode: null };
            r.socketId = {};
            r.lockId = {};
        }
    };
    const browser = {
        close(r) { steps.push('close'); r.chromeOpen = false; },
        open(r, item) { assert.equal(item, seed); steps.push('open'); r.chromeOpen = true; }
    };
    const credentials = {
        custom(r, item, options) {
            assert.equal(item, seed);
            assert.equal(r.chromeOpen, true);
            assert.deepEqual(options, { certify: true });
            steps.push('verify ' + r.child.pid);
            return worker;
        },
        counters(w) { assert.equal(w, worker); return { ...stats }; }
    };
    return { run, steps, evidence, desktop, original, credentials, stats,
        execute: () => upgradeDesktop(run, desktop, browser, credentials) };
}

const initialExit = ['close', 'quit 10', 'reopen'];
const upgrade = ['upgrade', 'start 2.8.0', 'open', 'verify 12'];

test('only the explicit new mode exercises the same-version restart before the complete upgrade', async () => {
    const base = fixture(standard);
    await base.execute();
    assert.deepEqual(base.steps, [...initialExit, ...upgrade]);
    assert.deepEqual(base.evidence.map(row => row.stage), ['DESKTOP_UPGRADE']);
    const lab = fixture();
    await lab.execute();
    assert.deepEqual(lab.steps, [...initialExit, 'start 2.7.12', 'open', 'verify 11', 'proxy 11', 'peer',
        'close', 'quit 11', 'reopen', ...upgrade]);
    assert.deepEqual(lab.evidence, [
        { stage: 'DESKTOP_RESTART_BEGIN', version: '2.7.12' },
        { stage: 'DESKTOP_SAME_VERSION_RESTART', version: '2.7.12', normalExit: true, newProcess: true,
            originalBinding: true, originalUuid: true, freshFill: true, proxyEntries: 1, newPairings: 0, writes: 0 },
        ...base.evidence
    ]);
    for (const mode of ['--offline-check', '--preflight']) {
        const denied = fixture(mode);
        await assert.rejects(denied.execute(), /desktop-mode/);
        assert.deepEqual(denied.steps, []);
    }
    for (const args of [[restart, ...inputs, '--profile'], [standard, restart, ...inputs],
        [restart, ...inputs.slice(1)], [restart, ...inputs.with(0, 'relative')]]) assert.equal(parse(args), null);
});

async function blocked(lab, error) {
    await assert.rejects(lab.execute(), error);
    assert.ok(!lab.steps.includes('upgrade'));
    assert.deepEqual(lab.evidence.map(row => row.stage), ['DESKTOP_RESTART_BEGIN']);
}

test('an abnormal exit, retained lock or stale socket blocks a second launch or upgrade', async () => {
    for (const mutate of [lab => { lab.original.exitCode = 1; }, lab => { lab.original.signalCode = 'SIGABRT'; },
        lab => { lab.run.lockId = {}; }, lab => { lab.run.socketId = {}; }]) {
        const lab = fixture();
        const stop = lab.run.d.stopDesktop;
        lab.run.d.stopDesktop = () => { stop(); mutate(lab); };
        await blocked(lab, /restart-exit/);
        assert.deepEqual(lab.steps, initialExit);
    }
    const second = fixture();
    const stop = second.run.d.stopDesktop;
    second.run.d.stopDesktop = () => {
        const { child } = second.run;
        stop();
        if (child !== second.original) child.signalCode = 'SIGABRT';
    };
    await blocked(second, /restart-exit/);
    assert.ok(second.steps.includes('quit 11'));
});

test('a reused process, changed bundle or missing peer proof cannot open Chrome', async () => {
    for (const mutate of [r => { r.child.pid = 10; }, r => { r.desktop = r.apps[1]; }, r => { r.desktop.version = '2.8.0'; },
        r => { r.appId = {}; }, r => { delete r.socketId; }, r => { delete r.lockId; }]) {
        const lab = fixture();
        const start = lab.desktop.start;
        lab.desktop.start = r => { start(r); mutate(r); };
        await blocked(lab, /restart-instance/);
        assert.ok(!lab.steps.includes('open'));
    }
});

test('failed live checks, stale reads, new pairing, writes and identity changes cannot count as a restart', async () => {
    const failed = fixture();
    failed.credentials.custom = async () => { throw Error('verification-failed'); };
    await blocked(failed, /verification-failed/);
    for (const change of [{ match: false }, { count: 2 }, { stale: true }, { writes: 1 }, { associations: 1 }]) {
        const lab = fixture();
        lab.run.d.proxyCheck = () => {
            if (!change.stale) ++lab.stats.reads;
            Object.assign(lab.stats, change);
            return { match: true, count: 1, ...change };
        };
        await blocked(lab, /restart-proxy/);
    }
    for (const mutate of [r => { r.entry.uuid = 'other'; }, r => { r.primary.rootUuid = 'other'; }]) {
        const lab = fixture();
        lab.run.readDatabase = () => mutate(lab.run);
        await blocked(lab, /restart-database/);
        assert.ok(!lab.steps.includes('start 2.7.12'));
    }
});
