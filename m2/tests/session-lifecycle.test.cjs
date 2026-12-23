'use strict';

// Exercise the *runner* with a fake wall clock and a browser double. This is
// not evidence that a real machine slept or a system notification appeared.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const script = new vm.Script(readFileSync(join(__dirname, '../lifecycle.cjs'), 'utf8'));
const begin = 1700000000000;

async function simulate(scenario, { deny = false, noSleep = false, early = false, dropObserver = false } = {}) {
    let now = begin;
    let item;
    let open = false;
    let closed = 0;
    let purged = 0;
    let observedSleep = false;
    const events = [];
    const process = { env: { M1_HEADLESS: '1' }, argv: [ '', '', scenario ], exitCode: 0 };
    const origin = 'https://fixture.invalid';
    const server = { origin, posts: 0, close: () => ++closed };
    const host = { proxy: '/fixture/mock', locked: false, writes: 0, close: async () => ++closed };
    const chrome = {
        extension: { isAllowedIncognitoAccess: cb => cb(true) },
        notifications: { async create() {
            if (deny) throw new Error('refused');
        } },
        runtime: { getURL: path => path },
        storage: { session: { async get() {
            return { 'registration.incognito': item ? [ item ] : [] };
        } } },
        alarms: { onAlarm: { addListener() {} }, get: async () => Boolean(item) },
        action: { async openPopup() {} },
        windows: {
            async create({ incognito }) {
                assert.ok(incognito);
                open = true;
                return { id: 8 };
            },
            async remove() {
                open = false;
            },
            async get() {
                return { id: 8, focused: true, incognito: true };
            },
            async getAll() {
                return [ { incognito: false }, ...open ? [ { incognito: true } ] : [] ];
            }
        },
        tabs: { query: async () => [ { index: 0, id: 5 } ], async update() {} }
    };
    class Lab {
        constructor() {
            this.extension = '/fixture';
            this.server = server;
            this.context = {
                newPage: async () => ({
                    async goto() {}, async reload() {}, async close() {},
                    locator: () => ({ getAttribute: async () => null, async waitFor() {}, async click() {} })
                })
            };
            this.session = {
                async send() {
                    return { targetInfos: [ { type: 'page', url: origin + '/signup', targetId: 9 } ], sessionId: 1 };
                }
            };
        }
        async launch() {}
        async status() {
            return host.locked ? 'locked' : 'unpaired';
        }
        async eval(fn, args) {
            return fn(args);
        }
        async close() {
            ++closed;
        }
    }
    class Toolbar {
        async evaluate(fn) {
            return fn();
        }
        async attach() {
            return this;
        }
        async has() {}
        async close() {}
        async send(method, { type }) {
            assert.equal(method, 'Input.dispatchMouseEvent');
            if (type === 'mouseReleased') {
                ++server.posts;
                item = { createdAt: now, expiresAt: now + 600000, reminded: false, route: 'pending' };
            }
        }
    }

    async function delay(ms) {
        if (!noSleep && !observedSleep && events.at(-1)?.stage === 'SLEEP_READY') {
            observedSleep = true;
            now = events.at(-1).targetWallMs;
        } else {
            now += ms;
        }
        if (now >= begin + 600000) item = undefined;
        if (dropObserver) chrome.notifications.create = async () => {};
        if (item && !item.reminded && now - begin >= (early ? 470000 : 480000)) {
            item.reminded = true;
            await chrome.notifications.create(crypto.randomUUID(), {
                type: 'basic', title: 'KeePassXC-Browser',
                message: '请回到提交时使用的窗口类型，打开扩展处理。', iconUrl: 'icons/keepassxc_64x64.png'
            }).catch(() => {});
        }
    }
    const modules = {
        'node:assert/strict': assert,
        'node:fs': { existsSync: () => true, mkdtempSync: () => '/fixture', rmSync: () => ++purged },
        'node:os': { tmpdir: () => '/mock' }, 'node:path': require('node:path'),
        'node:timers/promises': { setTimeout: delay },
        '../m1/browser.cjs': { Lab, Toolbar, site: async () => server, wait: async fn => assert.ok(await fn()) },
        '../m1/mock.cjs': { createHost: async () => host },
        '../m1/identity.cjs': { id: 'fixture' }
    };
    const context = {
        require: name => modules[name], process, crypto, chrome,
        console: { log(line) {
            events.push(JSON.parse(line));
        } },
        Date: { now: () => now }, performance: { now: () => now - begin },
        pendingSession: { count: mode => Number(Boolean(item) && mode === 'incognito') },
        document: {
            querySelectorAll: selector => selector === 'div' ? [ { style: { all: 'unset' } } ] : [ {}, {}, {} ],
            querySelector: () => ({
                getBoundingClientRect: () => ({ x: 1, y: 1 }), dataset: { deadline: begin + 600000 }
            })
        }
    };
    await script.runInNewContext(context);
    assert.equal(closed, 4);
    assert.equal(purged, 1);
    for (const event of events) {
        assert.match(event.stage, /^[A-Z_]+$/);
        for (const [ key, value ] of Object.entries(event)) {
            if (key !== 'stage') assert.ok(Number.isFinite(value));
        }
    }
    return { events, code: process.exitCode, stage: name => events.find(event => event.stage === name) };
}

test('AC-026 runner • normal, sleep9 and sleep11 use separate wall-clock branches and clean their fixtures', async () => {
    for (const scenario of [ 'normal', 'sleep9', 'sleep11' ]) {
        const f = await simulate(scenario);
        assert.equal(f.code, 0);
        assert.equal(f.stage('CLOSED').elapsedMs, scenario === 'normal' ? 120000 : 0);
        assert.equal(f.stage('EXPIRED').attempts, scenario === 'sleep11' ? 0 : 1);
        assert.equal(f.stage('EXPIRED').count, 0);
        if (scenario === 'sleep11') {
            assert.equal(f.stage('REOPENED'), undefined);
            assert.equal(f.stage('RESUMED').elapsedMs, 660000);
        } else {
            assert.equal(f.stage('ALERT_API').firstMs, scenario === 'normal' ? 480000 : 540000);
            assert.equal(f.stage('REOPENED').remainingMs, 60000);
            assert.equal(f.stage('CHECKED').panelChecks, 1);
        }
    }
});

test('AC-026 runner • denial is distinct from delivery; early alerts, missing observers and no sleep cannot pass', async () => {
    const refused = await simulate('normal', { deny: true });
    assert.equal(refused.code, 2);
    assert.equal(refused.stage('EXPIRED').denied, 1);
    assert.equal(refused.stage('EXPIRED').accepted, 0);
    assert.equal((await simulate('normal', { early: true })).code, 1);
    assert.equal((await simulate('sleep11', { dropObserver: true })).code, 1);
    assert.equal((await simulate('sleep9', { noSleep: true })).code, 1);
});
