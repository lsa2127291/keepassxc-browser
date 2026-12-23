'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const root = join(__dirname, '../../keepassxc-browser/background');
const worker = new vm.Script([ 'submissionContext', 'pendingState', 'saveDecision', 'pendingRecovery', 'pendingSession', 'pendingController' ]
    .map(name => readFileSync(join(root, name + '.js'), 'utf8')).join('\n') + '\n;({pendingState, pendingSession, pendingController})');
const start = 1700000000000;
const alarm = 'registration-expiry';
const ordinary = { mode: 'regular', origin: 'https://example.invalid:9191' };
const flush = () => new Promise(setImmediate);
const event = () => {
    const listeners = [];
    return {
        addListener(fn) {
            listeners.push(fn);
        },
        fire(...args) {
            for (const fn of listeners) fn(...args);
        },
        get size() {
            return listeners.length;
        }
    };
};

// Worker globals, listeners, alarms and timers are discarded on restart.
// Only completed storage writes and the independent mock OS/host survive.
async function launch(status = 'locked', initialized = Promise.resolve(), integrate = false) {
    const store = {};
    const f = {
        now: start, status, alerts: [], live: new Set(), icons: [], popups: [], calls: [], invalidations: [],
        front: { id: 7, incognito: false, focused: true }, epoch: 1, alarms: new Map(), timers: new Map(),
        items: mode => store['registration.' + mode] || [],
        meta: key => store[key],
        at(ms) {
            f.now = start + ms;
        },
        async fire(ms, both = false) {
            f.at(ms);
            f.alarms.delete(alarm);
            const elapsed = [ ...f.timers ].filter(([ , due ]) => due <= f.now);
            f.events.alarm.fire({ name: alarm });
            if (both) {
                for (const [ callback ] of elapsed) {
                    f.timers.delete(callback);
                    callback();
                }
            }
            await flush();
        },
        async change(next) {
            f.status = next;
            ++f.epoch;
            f.events.host.fire();
            await flush();
        },
        async focus(win) {
            f.front = win;
            f.events.focus.fire(win?.focused ? win.id : -1);
            await flush();
        },
        async add(mode = 'regular', route = 'pending') {
            const id = crypto.randomUUID();
            await f.session.execute(mode, async (items, commit) => {
                const input = { id, mode, route, username: crypto.randomUUID(), password: crypto.randomUUID(),
                    origin: ordinary.origin, topOrigin: ordinary.origin, tabId: 1, frameId: 0, documentId: 'frame' };
                await commit(f.state.accept(items, input, f.now).items);
            });
            await flush();
            return id;
        },
        async clear(mode = 'regular') {
            await f.session.execute(mode, (_items, commit) => commit([]));
            await flush();
        },
        async extend(id) {
            await f.session.execute('regular', (items, commit) => commit(f.state.extend(items, id, f.now)));
        },
        reconnects: () => f.calls.filter(c => c.reconnect).length,
        unlocks: () => f.calls.filter(c => c.unlock).length
    };
    const storage = {
        async setAccessLevel({ accessLevel }) {
            f.access = accessLevel;
        },
        async get(keys) {
            return structuredClone(Object.fromEntries(keys.map(key => [ key, store[key] ])));
        },
        async set(patch) {
            if (f.reject && Object.keys(patch).some(key => key.startsWith(f.reject))) throw new Error('quota');
            if (f.pause && Object.keys(patch).some(key => key.startsWith(f.pause.prefix))) {
                const pause = f.pause;
                delete f.pause;
                pause.started.resolve();
                await pause.resume.promise;
            }
            Object.assign(store, structuredClone(patch));
        },
        async remove(name) {
            delete store[name];
        }
    };
    f.boot = async (barrier = Promise.resolve()) => {
        f.alarms.clear();
        f.timers.clear();
        f.events = { alarm: event(), focus: event(), created: event(), host: event(), clicked: event() };
        const chrome = {
            runtime: { id: 'test', onConnect: event(), getURL: file => 'chrome-extension://test/' + file },
            storage: { session: storage },
            alarms: {
                onAlarm: f.events.alarm,
                async create(key, data) {
                    f.alarms.set(key, data.when);
                },
                async clear(key) {
                    f.alarms.delete(key);
                }
            },
            webNavigation: { onCommitted: event() },
            tabs: { onRemoved: event(), async sendMessage() {} },
            windows: {
                onFocusChanged: f.events.focus, onCreated: f.events.created,
                async getLastFocused() {
                    return structuredClone(f.front);
                },
                async get(id) {
                    if (f.onWindowQuery) await f.onWindowQuery();
                    return f.front?.id === id ? structuredClone(f.front) : undefined;
                }
            },
            action: {
                async openPopup(data) {
                    f.popups.push({ id: data.windowId, at: f.now - start });
                    if (f.rejectPopup) throw new Error('unavailable');
                }
            },
            notifications: {
                onClicked: f.events.clicked,
                async create(id, options) {
                    f.alerts.push({ at: f.now - start, id, options: structuredClone(options) });
                    if (f.rejectAlert) throw new Error('denied');
                    f.live.add(id);
                    return id;
                },
                async clear(id) {
                    return f.live.delete(id);
                }
            }
        };
        f.chrome = chrome;
        const pendingHost = {
            onChange(fn) {
                f.events.host.addListener(fn);
            },
            isCurrent(proof) {
                return proof?.status === 'ready' && f.status === 'ready' && proof.epoch === f.epoch;
            },
            async status({ unlock = false, reconnect = false } = {}) {
                f.calls.push({ at: f.now - start, unlock, reconnect });
                if (f.onRead) await f.onRead({ unlock, reconnect });
                return { status: f.status, epoch: f.epoch };
            }
        };
        f.host = pendingHost;
        const api = worker.runInNewContext({
            chrome, pendingHost, crypto, URL, Date: { now: () => f.now },
            page: { settings: { showLoginNotifications: true } },
            keepass: { isConnected: true, isDatabaseClosed: true, isAssociated: () => false },
            setTimeout(callback, delay) {
                f.timers.set(callback, f.now + delay); return callback;
            },
            clearTimeout(callback) {
                f.timers.delete(callback);
            },
            browserAction: { async refreshPending(mode) {
                f.icons.push(mode);
            } }
        });
        f.session = api.pendingSession;
        f.state = api.pendingState;
        if (integrate) {
            f.controller = api.pendingController;
            f.controller.start(barrier);
            await flush();
            return;
        }
        const init = f.session.start(mode => f.invalidations.push(mode), barrier);
        f.session.start(() => assert.fail('duplicate registration'));
        for (const type of [ 'alarm', 'focus', 'created', 'host' ]) assert.equal(f.events[type].size, 1);
        await init;
        await flush();
    };
    await f.boot(initialized);
    return f;
}

test('AC-024 • one alarm, two independent neutral notifications at 480s, combined within a mode only', async () => {
    const f = await launch();
    const first = await f.add();
    await f.add('incognito');
    f.at(10000);
    await f.add();
    f.at(30000);
    await f.add();
    assert.deepEqual([ ...f.alarms ], [ [ alarm, start + 480000 ] ]);
    await f.fire(479999);
    assert.equal(f.alerts.length, 0);
    assert.equal(f.alarms.get(alarm), start + 480000);
    await f.fire(480000, true);
    assert.deepEqual(f.alerts.map(x => x.at), [ 480000, 480000 ]);
    assert.equal(f.live.size, 2);
    assert.ok(f.items('regular')[0].reminded && f.items('incognito')[0].reminded);
    for (const { id, options } of f.alerts) {
        assert.match(id, /^[\da-f-]{36}$/);
        assert.ok(id !== first);
        assert.deepEqual(options, { type: 'basic', title: 'KeePassXC-Browser',
            iconUrl: 'chrome-extension://test/icons/keepassxc_64x64.png',
            message: '请回到提交时使用的窗口类型，打开扩展处理。' });
        f.events.clicked.fire(id);
    }
    assert.equal(f.popups.length, 0);
    assert.equal(f.unlocks(), 0);
    await f.fire(480001);
    await f.boot();
    await f.fire(490000);
    await f.fire(510000);
    assert.equal(f.alerts.length, 2);
    assert.ok(f.items('regular').every(item => item.reminded));
    await Promise.all([ f.extend(first), f.extend(first) ]);
    assert.deepEqual(f.items('regular').map(item => item.expiresAt - start), [ 1200000, 610000, 630000 ]);
    await f.fire(600000);
    assert.equal(f.live.size, 1);
    assert.equal(f.session.count('incognito'), 0);
    await f.fire(630000);
    await f.boot();
    assert.equal(f.alarms.get(alarm), start + 1200000);
    await f.fire(1080000);
    assert.equal(f.alerts.length, 2);
    await f.fire(1200000);
    assert.equal(f.alarms.size, 0);
    assert.equal(f.live.size, 0);
    assert.equal(f.timers.size, 0);
    assert.equal(f.meta('registration-notice.regular'), undefined);
});

test('AC-024 • merge window is half-open and begins at actual dispatch, including delayed wake and restart', async () => {
    for (const gap of [ 59999, 60000, 60001 ]) {
        const f = await launch();
        await f.add();
        f.at(10000);
        await f.add();
        f.at(30000);
        await f.add();
        f.at(gap + 15000);
        await f.add();
        await f.fire(495000);
        await f.fire(510000);
        await f.boot();
        await f.fire(495000 + gap);
        assert.deepEqual(f.alerts.map(alert => alert.at), gap < 60000 ? [ 495000 ] : [ 495000, 495000 + gap ]);
        assert.ok(f.items('regular').every(item => item.reminded));
        await f.clear();
        assert.equal(f.live.size, 0);
    }
});

test('AC-026 • incognito outlives its last window, wakes at nine minutes, expires before an eleven-minute wake', async () => {
    for (const ms of [ 540000, 660000 ]) {
        const f = await launch();
        await f.add('incognito');
        f.at(120000);
        await f.focus({ id: 7, incognito: false, focused: true });
        assert.equal(f.session.count('regular'), 0);
        f.at(ms);
        f.status = 'ready';
        f.calls.length = 0;
        await f.boot();
        assert.equal(f.popups.length, 0);
        assert.equal(f.session.count('regular'), 0);
        if (ms === 540000) {
            assert.equal(f.alerts.length, 1);
            assert.equal(f.live.size, 1);
            assert.equal(f.items('incognito')[0].expiresAt - f.now, 60000);
            await f.focus({ id: 9, incognito: true, focused: true });
            assert.deepEqual(f.popups, [ { id: 9, at: ms } ]);
            await f.fire(600000);
        } else {
            assert.equal(f.alerts.length, 0);
            assert.equal(f.calls.length, 0);
        }
        assert.equal(f.alarms.size, 0);
        assert.equal(f.session.count('incognito'), 0);
        assert.equal(f.live.size, 0);
    }
});

test('AC-026 • notification denial consumes the attempt but preserves the icon, view and deadline', async () => {
    const f = await launch();
    f.rejectAlert = true;
    await f.add();
    await f.fire(480000, true);
    await f.boot();
    assert.equal(f.alerts.length, 1);
    assert.equal(f.session.count('regular'), 1);
    assert.equal(f.alarms.get(alarm), start + 600000);
    assert.ok(f.icons.includes('regular'));
    await f.fire(600000);
    assert.equal(f.alarms.size, 0);
});

test('AC-025 • disconnected pending items alone schedule the 30s poll; simultaneous callbacks share one reconnect', async () => {
    const f = await launch('disconnected');
    await f.focus(f.front);
    assert.equal(f.alarms.size, 0);
    assert.equal(f.calls.length, 0);
    f.onRead = ({ reconnect }) => {
        if (reconnect) f.events.host.fire();
    };
    await f.add();
    assert.deepEqual([ ...f.alarms ], [ [ alarm, start + 30000 ] ]);
    assert.equal(f.reconnects(), 1);
    await f.fire(29999);
    assert.equal(f.reconnects(), 1);
    await f.fire(30000, true);
    assert.equal(f.reconnects(), 2);
    assert.equal(f.alarms.get(alarm), start + 60000);
    f.at(31000);
    await f.boot();
    assert.deepEqual([ ...f.alarms ], [ [ alarm, start + 61000 ] ]);
    f.status = 'ready';
    await f.fire(61000, true);
    assert.deepEqual(f.popups, [ { id: 7, at: 61000 } ]);
    assert.equal(f.alarms.get(alarm), start + 480000);
    assert.equal(f.unlocks(), 0);
    await f.change('disconnected');
    assert.equal(f.alarms.get(alarm), start + 91000);
    await f.clear();
    assert.equal(f.alarms.size, 0);
    assert.equal(f.timers.size, 0);
    const before = f.calls.length;
    await f.fire(91000);
    await f.focus(f.front);
    assert.equal(f.calls.length, before);
});

test('AC-025 • denied, locked, unpaired and uncertain are not polled; panel status cannot trigger its own refresh', async () => {
    const f = await launch();
    await f.add();
    for (const status of [ 'locked', 'denied', 'unpaired', 'uncertain', 'disconnected', 'ready' ]) {
        f.status = status;
        const before = f.invalidations.length;
        const reads = f.calls.length;
        await f.session.panel('regular', status);
        await f.session.panel('regular', status);
        await flush();
        assert.equal(f.alarms.get(alarm), start + (status === 'disconnected' ? 30000 : 480000));
        assert.equal(f.invalidations.length, before);
        assert.equal(f.calls.length, reads);
    }
    await f.focus(f.front);
    assert.equal(f.popups.length, 0);
    assert.equal(f.unlocks(), 0);
});

test('AC-025/042 • popup refusal, repeat broadcasts, focus and worker restarts never re-offer a recovery', async () => {
    const f = await launch();
    f.rejectPopup = true;
    await f.add();
    await f.add('incognito');
    await f.focus({ id: 7, incognito: false, focused: false });
    await f.change('ready');
    await f.focus({ id: 8, focused: true });
    assert.equal(f.popups.length, 0);
    await f.focus({ id: 7, incognito: false, focused: true });
    await f.change('ready');
    await f.focus(f.front);
    await f.boot();
    assert.deepEqual(f.popups, [ { id: 7, at: 0 } ]);
    assert.equal(f.session.count('regular'), 1);
    assert.equal(f.session.count('incognito'), 1);
    f.front = { id: 8, incognito: true, focused: true };
    f.events.created.fire(f.front);
    f.events.focus.fire(8);
    await flush();
    assert.deepEqual(f.popups.map(p => p.id), [ 7, 8 ]);
    await f.change('locked');
    await f.change('ready');
    assert.deepEqual(f.popups.map(p => p.id), [ 7, 8, 8 ]);
    assert.equal(f.unlocks(), 0);
});

test('AC-025/042 • losing focus or expiring during popup preparation cannot open a background window', async () => {
    const f = await launch();
    await f.add();
    f.onWindowQuery = () => {
        f.front.focused = false;
        f.events.focus.fire(-1);
    };
    await f.change('ready');
    assert.equal(f.popups.length, 0);
    f.onWindowQuery = () => f.at(600000);
    await f.focus({ id: 9, incognito: false, focused: true });
    assert.equal(f.popups.length, 0);
    assert.equal(f.session.count('regular'), 0);
    await f.fire(610000);
    assert.equal(f.alarms.size, 0);
});

test('AC-025 • cold listeners are synchronous; a stale poll after sleep does no native work', async () => {
    const barrier = Promise.withResolvers();
    const f = await launch('disconnected', barrier.promise);
    await f.add();
    f.events.focus.fire(7);
    f.events.host.fire();
    await flush();
    assert.equal(f.calls.length, 0);
    barrier.resolve();
    await flush();
    assert.equal(f.reconnects(), 1);
    const before = f.calls.length;
    await f.fire(660000);
    assert.equal(f.calls.length, before);
    assert.equal(f.alarms.size, 0);
    assert.equal(f.alerts.length, 0);
});

test('AC-020 • password focus never unlocks; independent actual-origin/mode limits survive cancellation and restart', async () => {
    for (const ms of [ 299999, 300000, 300001 ]) {
        const f = await launch();
        await f.session.focus(ordinary);
        assert.equal(f.calls.length, 1);
        assert.equal(f.unlocks(), 0);
        await Promise.all(Array.from({ length: 8 }, () => f.session.submitted(ordinary)));
        assert.equal(f.unlocks(), 1);
        assert.equal(f.calls.length, 3); // focus, one shared status, one prompt
        assert.ok(!JSON.stringify(f.meta('registration-unlock.regular')).includes(ordinary.origin));
        f.at(15000);
        await f.boot();
        f.at(ms);
        await f.session.submitted(ordinary);
        assert.equal(f.unlocks(), ms < 300000 ? 1 : 2);
        const before = f.unlocks();
        for (const change of [ { mode: 'incognito' }, { origin: 'https://example.invalid:8181' },
            { origin: 'http://example.invalid:9191' }, { origin: 'https://frame.invalid:9191' } ]) {
            await f.session.submitted({ ...ordinary, ...change });
        }
        assert.equal(f.unlocks(), before + 4);
        await f.host.status({ unlock: true });
        await f.host.status({ unlock: true });
        assert.equal(f.unlocks(), before + 6);
        f.at(650000);
        await f.boot();
        assert.equal(f.meta('registration-unlock.regular'), undefined);
        assert.equal(f.meta('registration-unlock.incognito'), undefined);
    }
});

test('AC-020 • only a locked status can consume the automatic request; the clock starts after the storage wait', async () => {
    const f = await launch('ready');
    for (const status of [ 'ready', 'denied', 'disconnected', 'unpaired', 'uncertain' ]) {
        await f.change(status);
        await f.session.submitted(ordinary);
    }
    await f.change('locked');
    for (const ctx of [ {}, { ...ordinary, mode: 'other' }, { ...ordinary, origin: ordinary.origin + '/path' } ]) {
        await f.session.submitted(ctx);
    }
    assert.equal(f.unlocks(), 0);
    const started = Promise.withResolvers();
    const resume = Promise.withResolvers();
    f.pause = { prefix: 'registration-unlock.', started, resume };
    const result = f.session.submitted(ordinary);
    await started.promise;
    f.at(4000);
    resume.resolve();
    await result;
    assert.equal(f.unlocks(), 1);
    f.at(300000);
    await f.boot();
    await f.session.submitted(ordinary);
    assert.equal(f.unlocks(), 1);
    f.at(304000);
    await f.session.submitted(ordinary);
    assert.equal(f.unlocks(), 2);
});

test('AC-024 • notification metadata rejected at quota backs off without losing a committed item or spinning', async () => {
    const f = await launch();
    await f.add();
    f.reject = 'registration-notice.';
    await f.fire(480000, true);
    assert.equal(f.alerts.length, 0);
    assert.equal(f.session.count('regular'), 1);
    assert.equal(f.items('regular')[0].expiresAt, start + 600000);
    assert.deepEqual([ ...f.alarms ], [ [ alarm, start + 510000 ] ]);
    assert.deepEqual([ ...f.timers.values() ], [ start + 510000 ]);
    f.reject = undefined;
    await f.fire(510000);
    assert.deepEqual(f.alerts.map(a => a.at), [ 510000 ]);
    await f.clear();
    assert.equal(f.alarms.size + f.live.size + f.timers.size, 0);
});

test('AC-020 • a host change during the reservation revokes the prompt without consuming the next real request', async () => {
    const f = await launch();
    const started = Promise.withResolvers();
    const resume = Promise.withResolvers();
    f.pause = { prefix: 'registration-unlock.', started, resume };
    const pending = f.session.submitted(ordinary);
    await started.promise;
    await f.change('ready');
    resume.resolve();
    await pending;
    assert.equal(f.unlocks(), 0);
    assert.equal(f.meta('registration-unlock.regular'), undefined);
    await f.change('locked');
    await f.session.submitted(ordinary);
    assert.equal(f.unlocks(), 1);
});

test('AC-020 • an outstanding desktop unlock cannot stall other session writes or duplicate a prompt', async () => {
    const f = await launch();
    await f.add();
    const started = Promise.withResolvers();
    const resume = Promise.withResolvers();
    f.onRead = async ({ unlock }) => {
        if (unlock) {
            started.resolve();
            await resume.promise;
        }
    };
    const pending = f.session.submitted(ordinary);
    await started.promise;
    await f.clear();
    await f.session.submitted(ordinary);
    await f.add('incognito');
    assert.equal(f.unlocks(), 1);
    assert.equal(f.session.count('incognito'), 1);
    resume.resolve();
    await pending;
    assert.equal(f.session.count('regular'), 0);
});

test('AC-025 • a live panel or unavailable popup API leaves the toolbar usable without another attempt', async () => {
    const f = await launch();
    await f.add();
    f.chrome.runtime.getContexts = async () => [ { contextType: 'POPUP' } ];
    await f.change('ready');
    assert.equal(f.popups.length, 0);
    await f.session.panel('regular', 'ready');
    f.chrome.runtime.getContexts = async () => [];
    await f.focus(f.front);
    assert.equal(f.popups.length, 0);
    await f.change('locked');
    delete f.chrome.action.openPopup;
    await f.change('ready');
    await f.focus(f.front);
    assert.equal(f.popups.length, 0);
    assert.equal(f.session.count('regular'), 1);
    assert.ok(f.icons.includes('regular'));
});

test('AC-025 • a worker lost between the submission commit and its first native check offers exactly once after restart', async () => {
    const barrier = Promise.withResolvers();
    const f = await launch('locked', barrier.promise);
    await f.add();
    assert.equal(f.calls.length, 0);
    f.status = 'ready';
    await f.boot();
    await f.boot();
    await f.focus(f.front);
    assert.deepEqual(f.popups, [ { id: 7, at: 0 } ]);
    await f.clear();
    assert.equal(f.meta('registration-recover.regular'), undefined);
});

test('AC-025 • an available connection and a still-owned official banner do not cause a recovery popup', async () => {
    const f = await launch('ready');
    await f.add('regular', 'banner');
    assert.equal(f.session.count('regular'), 0);
    assert.equal(f.alarms.get(alarm), start + 600000);
    assert.equal(f.calls.length, 0);
    await f.fire(480000);
    assert.equal(f.alerts.length, 0);
    await f.clear();
    await f.add();
    await f.boot();
    await f.focus(f.front);
    assert.equal(f.popups.length, 0);
    assert.equal(f.alarms.get(alarm), start + 960000);
});

test('AC-020/025 • controller dispatch, repeated events, right-click and a live panel use the production scheduler', { timeout: 3000 }, async () => {
    const f = await launch('locked', Promise.resolve(), true);
    const sender = {
        id: 'test', frameId: 0, documentId: 'source', documentLifecycle: 'active', origin: ordinary.origin,
        url: ordinary.origin, tab: { id: 2, windowId: 7, incognito: false, url: ordinary.origin }
    };
    const input = () => ({ id: crypto.randomUUID(), formId: crypto.randomUUID(),
        username: crypto.randomUUID(), password: crypto.randomUUID() });
    await f.controller.message({ action: 'pending_focus' }, sender);
    await flush();
    assert.equal(f.calls.length, 1);
    assert.equal(f.unlocks(), 0);
    await f.controller.message({ action: 'pending_submit', args: { ...input(), kind: 'manual' } }, sender);
    await flush();
    assert.equal(f.session.count('regular'), 1);
    assert.equal(f.unlocks(), 0);
    const prompted = Promise.withResolvers();
    f.onRead = ({ unlock }) => {
        if (unlock) prompted.resolve();
    };
    const submit = { action: 'pending_submit', args: { ...input(), kind: 'login' } };
    const answers = await Promise.all([ f.controller.message(submit, sender), f.controller.message(submit, sender) ]);
    await prompted.promise;
    await flush();
    assert.ok(answers.every(reply => reply.accepted && !reply.banner));
    assert.equal(f.session.count('regular'), 2);
    assert.equal(f.session.count('incognito'), 0);
    assert.equal(f.unlocks(), 1);

    const extension = 'chrome-extension://test';
    const port = {
        name: 'registration-panel', sender: { id: 'test', origin: extension, url: extension + '/popups/popup.html' },
        onMessage: event(), onDisconnect: event(), disconnect() {},
        postMessage(msg) {
            if (msg.event === 'refresh') {
                ++refreshes;
                if (refreshes < 6) port.onMessage.fire({ action: 'sync' });
            }
            if (msg.event === 'view') last = msg.status;
        }
    };
    let last, refreshes = 0;
    f.chrome.runtime.getContexts = async ({ documentUrls }) => [ { contextType: 'POPUP', documentOrigin: extension,
        documentId: 'panel', documentUrl: documentUrls?.[0], frameId: 0, tabId: -1, windowId: 7 } ];
    f.chrome.runtime.onConnect.fire(port);
    port.onMessage.fire({ action: 'open', windowId: 7 });
    await flush();
    assert.equal(last, 'locked');
    for (let i = 0; i < 2; i++) {
        port.onMessage.fire({ action: 'unlock' });
        await flush();
    }
    assert.equal(f.unlocks(), 3);
    const before = f.reconnects();
    await f.change('disconnected');
    await flush();
    assert.equal(last, 'disconnected');
    assert.ok(refreshes > 0 && refreshes <= 2);
    assert.equal(f.reconnects(), before);
    assert.deepEqual([ ...f.alarms ], [ [ alarm, start + 30000 ] ]);
});

test('AC-025 • an unlock during a slow session marker must not be lost or recursively reconnect', async () => {
    const f = await launch();
    const started = Promise.withResolvers();
    const resume = Promise.withResolvers();
    f.pause = { prefix: 'registration-recover.', started, resume };
    const first = f.add();
    await started.promise;
    await f.change('ready');
    resume.resolve();
    await first;
    await flush();
    assert.deepEqual(f.popups, [ { id: 7, at: 0 } ]);
    assert.equal(f.reconnects(), 1);
});

test('AC-026 • a late notification API completion cannot revive an alert after user discard', async () => {
    const f = await launch();
    await f.add();
    const resume = Promise.withResolvers();
    f.chrome.notifications.create = async id => {
        await resume.promise;
        f.live.add(id);
        return id;
    };
    await f.fire(480000);
    await f.clear();
    resume.resolve();
    await flush();
    assert.equal(f.live.size, 0);
    assert.equal(f.alarms.size, 0);
});

test('AC-025 • a passive submission check cannot swallow the initial reconnect on a disconnected ordinary submission', async () => {
    const f = await launch('disconnected', Promise.resolve(), true);
    const sender = {
        id: 'test', frameId: 0, documentId: 'source', documentLifecycle: 'active', origin: ordinary.origin,
        url: ordinary.origin, tab: { id: 2, windowId: 7, incognito: false, url: ordinary.origin }
    };
    const args = { id: crypto.randomUUID(), formId: crypto.randomUUID(), kind: 'login',
        username: crypto.randomUUID(), password: crypto.randomUUID() };
    const reply = await f.controller.message({ action: 'pending_submit', args }, sender);
    await flush();
    assert.ok(reply.accepted);
    assert.equal(f.reconnects(), 1);
    assert.equal(f.unlocks(), 0);
    assert.deepEqual([ ...f.alarms ], [ [ alarm, start + 30000 ] ]);
});

test('AC-025 • a candidate arriving during a slow password-focus read still gets exactly one reconnect', async () => {
    const f = await launch('disconnected');
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    f.onRead = async ({ reconnect }) => {
        if (!reconnect) {
            entered.resolve();
            await resume.promise;
        }
    };
    const passive = f.session.focus(ordinary);
    await entered.promise;
    await f.add();
    resume.resolve();
    await passive;
    await flush();
    assert.equal(f.reconnects(), 1);
    assert.equal(f.unlocks(), 0);
    assert.equal(f.alarms.get(alarm), start + 30000);
});
