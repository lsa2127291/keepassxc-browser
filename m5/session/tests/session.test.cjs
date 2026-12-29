'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { runInNewContext } = require('node:vm');
const { options, archiveData, windowsProof, Issue } = require('../safety.cjs');
const { allowed } = require('../chrome.cjs');
const { observe, correct } = require('../observe.cjs');
const { alerts } = require('../scenario.cjs');

const blocked = fn => assert.throws(fn, err => err instanceof Issue && err.status === 'BLOCKED');
const failed = fn => assert.throws(fn, err => err instanceof Issue && err.status === 'FAIL');

test('Only local absolute inputs, supported devices and fixed clock modes', () => {
    const mac = ['quick', 'MacBook', '/candidate.zip', '/scratch'];
    const win = ['realtime', 'PC', 'C:/test/candidate.zip', 'C:/test/tmp', '--preflight', 'C:/test/result.jsonl'];
    assert.equal(options(mac, 'darwin').mode, 'quick');
    assert.equal(options(win, 'win32').device, 'PC');
    assert.equal(options(['offline', 'HC', ...win.slice(2)], 'win32').device, 'HC');
    blocked(() => options(win.slice(0, 4), 'win32'));
    blocked(() => options(['offline', 'HC', '//remote/file.zip', ...win.slice(3)], 'win32'));
    blocked(() => options([...mac, '--chrome'], 'darwin'));
    blocked(() => options([...mac, '--profile', '/other'], 'darwin'));
    blocked(() => options([...mac, '--clock-rate', '3'], 'darwin'));
    blocked(() => options(['offline', ...mac.slice(1), '--portable'], 'darwin'));
    blocked(() => options(mac, 'win32'));
    blocked(() => options(['quick', 'MacBook', './candidate.zip', '/scratch'], 'darwin'));
});
test('The digest comes from the task and cannot be replaced by an option', () => {
    blocked(() => archiveData(Buffer.alloc(42)));
    blocked(() => options(['quick', 'MacBook', '/zip', '/temp', '--sha256', '0'.repeat(64)], 'darwin'));
});
test('Missing, restricted and policy-controlled developer/incognito settings block loading', () => {
    const input = { canLoadUnpacked: true, isChildAccount: false, isIncognitoAvailable: true,
        isDeveloperModeControlledByPolicy: false };
    assert.ok(allowed(input));
    for (const key of Object.keys(input)) {
        assert.ok(!allowed({ ...input, [key]: !input[key] }));
        assert.ok(!allowed({ ...input, [key]: undefined }));
    }
});
test('Windows requires a recent, complete clean preflight for the right device and channel', () => {
    const events = [
        { event: 'start', platform: 'win32', mode: 'preflight', device: 'HC' },
        { event: 'preflight', channel: 'testing', chrome: '153.0.8010.12', hives: 2, views: 2,
            registryWrites: 0, policyConflicts: 0, checkedHostNames: 2 },
        { event: 'cleanup', removed: true, remainingResources: 0 },
        { event: 'end', mode: 'preflight', outcome: 'PASS' }
    ];
    assert.equal(windowsProof(events, 'HC', 10), events[1].chrome);
    blocked(() => windowsProof(events, 'PC', 10));
    blocked(() => windowsProof(events.slice(0, -1), 'HC', 10));
    blocked(() => windowsProof(events, 'HC', 180000));
    blocked(() => windowsProof(events, 'HC', -10000));
    for (const change of [{ channel: 'chrome' }, { hives: 1 }, { views: 1 }, { registryWrites: 1 },
        { policyConflicts: 1 }, { checkedHostNames: 1 }]) {
        blocked(() => windowsProof([events[0], { ...events[1], ...change }, ...events.slice(2)], 'HC', 10));
    }
});
test('The real API observer passes through the original promise, blocks disclosures and detects detachment', async () => {
    const key = randomUUID();
    const native = Promise.resolve(key);
    const api = { calls: 0, create() { this.calls++; return native; } };
    const action = { setIcon() {} };
    const event = { addListener() {} };
    const world = { chrome: { runtime: { getURL: file => file }, notifications: api,
        alarms: { onAlarm: event }, windows: { onCreated: event } }, browser: { action }, browserActionWrapper: action };
    assert.ok(runInNewContext('(' + observe.toString() + ')()', world));
    const options = { type: 'basic', title: 'KeePassXC-Browser', iconUrl: 'icons/keepassxc_64x64.png',
        message: '请回到提交时使用的窗口类型，打开扩展处理。' };
    assert.equal(api.create(key, options), native);
    await native;
    const snapshot = world.m5Observe({ 'registration-notice.incognito': { id: key } });
    assert.equal(snapshot.calls[0].mode, 'incognito');
    assert.equal(snapshot.calls[0].result, 'accepted');
    assert.equal(JSON.stringify(snapshot).includes(key), false);
    for (const changes of [{ message: '3' }, { title: 'Private' }, { contextMessage: 'Extra field' }]) {
        assert.throws(() => api.create(key, { ...options, ...changes }));
    }
    assert.equal(api.calls, 1);
    api.create = () => native;
    assert.equal(world.m5Observe({}), null);
});
test('The observer keeps a rejected API call separate from acceptance and OS display', async () => {
    const key = randomUUID();
    const api = { create: async () => { throw Error('Denied'); } };
    const action = { setIcon() {} };
    const event = { addListener() {} };
    const world = { chrome: { runtime: { getURL: file => file }, notifications: api,
        alarms: { onAlarm: event }, windows: { onCreated: event } }, browser: { action }, browserActionWrapper: action };
    runInNewContext('(' + observe.toString() + ')()', world);
    await assert.rejects(api.create(key, { type: 'basic', title: 'KeePassXC-Browser',
        iconUrl: 'icons/keepassxc_64x64.png', message: '请回到提交时使用的窗口类型，打开扩展处理。' }));
    const snapshot = world.m5Observe({ 'registration-notice.regular': { id: key } });
    assert.equal(snapshot.calls[0].result, 'denied');
    assert.equal(snapshot.calls[0].mode, 'regular');
});
test('Reminder evidence rejects pre-boundary, missing, duplicate, global and non-anonymous dispatches', () => {
    const rows = ['incognito', 'incognito', 'incognito', 'regular'].map((mode, i) => ({ mode, created: 1000 * i }));
    const first = { mode: 'incognito', at: 480000, result: 'accepted', anonymous: true };
    const second = { ...first, mode: 'regular', at: 483008 };
    assert.deepEqual(alerts([first, second], rows), { incognito: 480000, regular: 480008 });
    for (const change of [{ at: 479999 }, { at: 540000 }, { mode: 'regular' }, { mode: undefined },
        { result: 'pending' }, { anonymous: false }]) {
        failed(() => alerts([{ ...first, ...change }, second], rows));
    }
    failed(() => alerts([first], rows));
    failed(() => alerts([first, second, first], rows));
});
test('Equality checks bind mode, first commit, single extension and independent original deadlines', () => {
    const expected = [{ mode: 'incognito', created: 12, extended: true },
        { mode: 'incognito', created: 43, extended: false }, { mode: 'regular', created: 55, extended: false }];
    const state = { incognito: 2, regular: 1, rows: expected.map((r, index) => ({ ...r, index, valid: true,
        end: [1200012, 600043, 600055][index], reminded: true })) };
    assert.ok(correct(state, expected, true));
    for (const change of [{ mode: 'regular' }, { created: 677 }, { reminded: false },
        { end: 1200013 }, { end: 1800012 }, { index: 0 }, { extended: true }, { valid: false }]) {
        const next = structuredClone(state);
        Object.assign(next.rows[1], change);
        assert.ok(!correct(next, expected, true));
    }
    assert.ok(!correct({ ...state, regular: 3 }, expected, true));
});
