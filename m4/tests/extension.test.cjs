'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { id } = require('../../m1/identity.json');
const { report } = require('../host.cjs');
const { version, background } = require('../../dist/manifest_chromium.json');

const read = name => fs.readFileSync(path.join(__dirname, '../../keepassxc-browser/background/' + name + '.js'), 'utf8');
const scripts = ['submissionContext', 'pendingState', 'saveDecision', 'pendingSession', 'pendingController', 'event'].map(read);
const boot = new vm.Script([...scripts, 'pendingController.start(backgroundReady);', read('maintenance'),
    'kpxcEvent.onMessage'].join('\n'));
const origin = 'chrome-extension://' + id;
const account = 'https://fixture.invalid';
const host = 'org.keepassxc.browser_maintenance';
const candidate = () => ({ id: crypto.randomUUID(), username: crypto.randomUUID(), password: crypto.randomUUID() });
const sender = incognito => ({ id, url: account + '/join', origin: account, documentId: crypto.randomUUID(),
    documentLifecycle: 'active', frameId: 0, tab: { id: incognito ? 3 : 6, windowId: incognito ? 2 : 1, incognito, url: account } });
const empty = { checkedAt: null, issues: [] };
const drain = () => new Promise(setImmediate);

function event() {
    const listeners = [];
    return { addListener(fn) { listeners.push(fn); }, fire(...args) { for (const fn of listeners) fn(...args); } };
}

async function launch(options = {}) {
    const now = 1780000000000;
    const f = {
        local: structuredClone(options.local || {}), store: structuredClone(options.store || {}), now,
        messages: [], renders: [], alarms: new Map(), timers: new Map(), failed: options.failed,
        reply: options.reply || empty, notifications: 0, contacts: [], operations: [], contexts: [],
        location: { pathname: options.pathname || '/' + background.service_worker },
        manifest: { version, background: { ...background } }, hostChanged: event()
    };
    const runtime = {
        id, getURL: file => origin + '/' + file, getManifest: () => f.manifest,
        onConnect: event(), onStartup: event(), onInstalled: event(),
        async getContexts(filter) {
            if (filter.contextTypes[0] === 'OFFSCREEN_DOCUMENT') return [{ documentId: 'relay' }];
            return filter.documentUrls ? f.contexts.filter(p => filter.documentUrls.includes(p.documentUrl)) : f.contexts;
        },
        async sendNativeMessage(name, message) {
            f.contacts.push(name);
            f.messages.push(structuredClone(message));
            if (f.failed) throw Error('Host offline');
            if (f.slow) await f.slow.promise;
            return structuredClone(f.reply);
        }
    };
    const session = {
        async setAccessLevel() {},
        async get(keys) {
            return structuredClone(Object.fromEntries(keys.map(key => [key, f.store[key]])));
        },
        async set(values) {
            if (f.holdWrite && Object.keys(values).some(key => key.startsWith('registration.'))) await f.holdWrite.promise;
            Object.assign(f.store, structuredClone(values));
        },
        async remove(key) { delete f.store[key]; },
        async getBytesInUse(keys) {
            if (f.unreadable) throw Error('No access');
            const size = keys.some(key => Object.hasOwn(f.store, key)) ? 1 : 0;
            if (f.slowRead) await f.slowRead.promise;
            return size;
        }
    };
    const local = {
        async setAccessLevel({ accessLevel }) { f.level = accessLevel; },
        async get(key) { return { [key]: f.local[key] }; },
        async set(value) { Object.assign(f.local, structuredClone(value)); }
    };
    const chrome = {
        runtime, storage: { session, local },
        notifications: { async create() { f.notifications++; } },
        alarms: { onAlarm: event(), async create(name, data) { f.alarms.set(name, structuredClone(data)); },
            async clear(name) { f.alarms.delete(name); } },
        windows: { onFocusChanged: event(), async get(id) { return { id, focused: !f.blur, incognito: id === 2 }; },
            async getLastFocused() { return { id: 2, incognito: true, focused: true }; } },
        tabs: { onRemoved: event(), async sendMessage() {},
            async get(id) { return { id, active: !f.inactive, windowId: id === 6 ? 1 : 2, incognito: id !== 6 }; } },
        webNavigation: { onCommitted: event() }
    };
    f.chrome = chrome;
    f.keepass = {
        isConnected: false, isDatabaseClosed: true, isKeePassXCAvailable: false,
        isAssociated() { return Boolean(f.paired); }
    };
    const proof = { status: 'ready', name: 'fixture', hash: 'a'.repeat(64), epoch: 1 };
    const pendingHost = {
        onChange: f.hostChanged.addListener,
        async status() { return proof; },
        async query(site) {
            if (f.holdQuery) await f.holdQuery.promise;
            return { ...proof, origin: site, entries: [] };
        },
        isCurrent: ticket => ticket?.status === 'ready',
        send() { f.receipt = Promise.withResolvers(); return f.receipt.promise; }
    };
    const page = {
        settings: { showLoginNotifications: true },
        getLoginList(tab, basic) { f.operations.push([tab.id, basic]); return ['ok']; },
        fillHttpAuth(tab) { f.operations.push([tab.id, 'fill']); }
    };
    const backgroundReady = options.ready || Promise.resolve();
    f.dispatch = boot.runInNewContext({
        chrome, pendingHost, backgroundReady, keepass: f.keepass, page, crypto, URL, credentials: {},
        browserAction: { async setMaintenance(flags) { f.renders.push(structuredClone(flags)); },
            async refreshPending() {} },
        keepassClient: {}, self: { location: f.location }, tabs: { currentTabId: 3 },
        Date: { now: () => f.now },
        setTimeout(fn, delay) { f.timers.set(fn, delay); return fn; },
        clearTimeout(fn) { f.timers.delete(fn); }
    });
    f.renew = async () => { chrome.alarms.onAlarm.fire({ name: 'maintenance-refresh' }); await drain(); };
    f.submit = (incognito, args = candidate()) => f.dispatch({ action: 'pending_submit', args }, sender(incognito));
    f.allowed = () => f.messages.findLast(msg => msg.type === 'permission')?.allowed;
    f.health = () => f.messages.findLast(msg => msg.type === 'health');
    f.open = async (win = 1, from) => {
        const messages = [];
        const url = runtime.getURL('popups/popup_login.html');
        const port = {
            name: 'registration-panel', sender: from || { id, origin, url, documentId: 'panel' },
            onMessage: event(), onDisconnect: event(), disconnect() {},
            postMessage(message) { messages.push(structuredClone(message)); }
        };
        runtime.onConnect.fire(port);
        if (messages[0]?.event === 'bind') {
            f.contexts = [{ documentId: 'panel', documentOrigin: origin, frameId: 0, windowId: -1, tabId: -1,
                contextType: 'POPUP', documentUrl: url + '?view=' + messages[0].challenge + '&window=' + win }];
            port.onMessage.fire({ action: 'open', windowId: win });
        }
        await drain();
        return { messages, post: message => port.onMessage.fire(message),
            row: () => messages.findLast(message => message.event === 'view')?.rows?.[0] };
    };
    await drain();
    return f;
}

function audit(f) {
    assert.ok(f.messages.length > 0);
    for (const [i, msg] of f.messages.entries()) {
        assert.equal(f.contacts[i], host);
        assert.deepEqual(msg, report(msg));
    }
    assert.equal(f.notifications, 0);
}

test('AC-038 • no startup receipt before initialization, same-version restart sends independent fresh health and permission', async () => {
    const waiting = Promise.withResolvers();
    const f = await launch({ ready: waiting.promise });
    f.chrome.runtime.onStartup.fire();
    await drain();
    assert.equal(f.messages.length, 0);
    waiting.resolve();
    await drain();
    assert.deepEqual(f.messages, [
        { type: 'health', version, ready: true, desktop: 'unavailable' }, { type: 'permission', allowed: true }
    ]);
    assert.equal(f.level, 'TRUSTED_CONTEXTS');
    assert.deepEqual(f.alarms.get('maintenance-refresh'), { periodInMinutes: 0.5 });
    f.chrome.runtime.onStartup.fire();
    await drain();
    assert.equal(f.messages.filter(m => m.type === 'health').length, 2);
    const again = await launch({ store: f.store, local: f.local });
    assert.equal(again.health().ready, true);
    assert.equal(again.allowed(), true);
    audit(f);
    audit(again);
});

test('AC-038 • locked, unavailable and unpaired desktops remain distinct from explicit background failure', async () => {
    const f = await launch();
    f.keepass.isConnected = f.keepass.isKeePassXCAvailable = true;
    for (const [locked, paired, expected] of [[true, false, 'locked'], [false, false, 'unpaired'], [false, true, 'ok']]) {
        f.keepass.isDatabaseClosed = locked;
        f.paired = paired;
        f.hostChanged.fire();
        await drain();
        assert.deepEqual(f.health(), { type: 'health', version, ready: true, desktop: expected });
    }
    f.keepass.isConnected = false;
    f.hostChanged.fire();
    await drain();
    assert.equal(f.health().desktop, 'unavailable');
    assert.ok(f.messages.every(msg => msg.ready !== false));
    const failed = await launch({ ready: Promise.reject(Error('startup')) });
    assert.equal(failed.health().ready, false);
    assert.equal(failed.allowed(), false);
    audit(failed);
    audit(f);
});

test('AC-038 • stale executed entry is silent even with a fresh manifest, including explicit import failure', async () => {
    const old = '/background/older.js';
    const f = await launch({ pathname: old });
    f.chrome.runtime.onInstalled.fire();
    await drain();
    assert.equal(f.messages.length, 0);
    const g = await launch();
    const initial = g.messages.length;
    g.manifest.background.service_worker = 'background/replacement.js';
    await g.renew();
    assert.equal(g.messages.length, initial);
    const messages = [];
    for (const pathname of [old, '/' + background.service_worker]) {
        vm.runInNewContext(read('background_service'), {
            self: { location: { pathname } }, importScripts() { throw Error('import failed'); },
            chrome: { runtime: { getManifest: () => ({ version, background }),
                async sendNativeMessage(name, data) { messages.push([name, structuredClone(data)]); } } }
        });
    }
    assert.deepEqual(messages, [[host, { type: 'health', version, ready: false, desktop: 'unavailable' }]]);
});

test('AC-037 • the veto starts before acceptance, spans regular and private work and releases only after both clear', async () => {
    const f = await launch();
    assert.equal(f.allowed(), true);
    const a = candidate(), b = candidate();
    f.holdWrite = Promise.withResolvers();
    const accepting = f.submit(false, a);
    await drain();
    assert.equal(f.allowed(), false);
    assert.ok(!f.store['registration.regular']);
    f.holdWrite.resolve();
    assert.equal((await accepting).accepted, true);
    const before = f.messages.length;
    assert.equal((await f.submit(true, b)).accepted, true);
    await drain();
    assert.equal(f.messages.length, before);
    for (const win of [1, 2]) {
        const panel = await f.open(win);
        panel.post({ action: 'discard', token: panel.row().token });
        await drain();
        assert.equal(f.allowed(), win === 2);
    }
    assert.equal(f.store['registration.regular'], undefined);
    assert.equal(f.store['registration.incognito'], undefined);
    const outside = JSON.stringify([f.messages, f.local, f.renders]);
    for (const marker of [a.username, a.password, b.username, b.password, account, 'regular', 'incognito']) {
        assert.equal(outside.includes(marker), false);
    }
    audit(f);
});

test('AC-037 • a submission during an asynchronous clear-state check invalidates the stale affirmative result', async () => {
    const f = await launch();
    const start = f.messages.length;
    f.slowRead = Promise.withResolvers();
    const checking = f.renew();
    await drain();
    const accepted = await f.submit(true);
    assert.equal(accepted.accepted, true);
    f.slowRead.resolve();
    await checking;
    await drain();
    const messages = f.messages.slice(start).filter(msg => msg.type === 'permission');
    assert.ok(messages.length && messages.every(msg => msg.allowed === false));
    const restored = await launch({ store: f.store });
    assert.equal(restored.allowed(), false);
    f.unreadable = true;
    delete f.store['registration.incognito'];
    await f.renew();
    assert.equal(f.allowed(), false);
    audit(f);
    audit(restored);
});

test('AC-037 • no blocking on a slow maintenance response and no affirmative receipt while a desktop write outlives expiry', async () => {
    const f = await launch();
    f.slow = Promise.withResolvers();
    const submission = f.submit(false);
    await drain();
    assert.equal(f.allowed(), false);
    assert.equal(f.store['registration.regular']?.length, 1);
    f.slow.resolve();
    assert.equal((await submission).accepted, true);
    const panel = await f.open(1);
    panel.post({ action: 'add', token: panel.row().token, checked: true });
    await drain();
    assert.equal(f.store['registration.regular'][0].phase, 'waiting');
    assert.ok(f.receipt);
    f.now += 600000;
    f.chrome.alarms.onAlarm.fire({ name: 'registration-expiry' });
    await drain();
    assert.equal(f.store['registration.regular'], undefined);
    await f.renew();
    assert.equal(f.allowed(), false);
    assert.equal(f.store['registration-delivery'], true);
    const cold = await launch({ store: f.store });
    assert.equal(cold.allowed(), false);
    assert.equal(cold.store['registration.regular'], undefined);
    audit(cold);
    f.receipt.resolve('success');
    await drain();
    assert.equal(f.allowed(), true);
    assert.equal(f.store['registration-delivery'], undefined);
    assert.equal(f.store['registration.regular'], undefined);
    audit(f);
});

test('AC-037 • the official banner, split-step and offscreen relay are covered even with zero displayed pending items', async () => {
    const f = await launch();
    f.keepass.isConnected = f.paired = true;
    f.keepass.isDatabaseClosed = false;
    f.holdQuery = Promise.withResolvers();
    const person = sender(true);
    const item = candidate();
    const result = await f.dispatch({ action: 'pending_relay',
        args: { action: 'pending_submit', args: item, sender: person } },
    { id, url: origin + '/offscreen/offscreen.html', documentId: 'relay' });
    assert.equal(result.banner, true);
    assert.equal(f.store['registration.incognito'][0].route, 'banner');
    assert.equal(f.allowed(), false);
    await f.dispatch({ action: 'pending_banner', args: { id: item.id, choice: 'discard' } }, person);
    f.holdQuery.resolve();
    await drain();
    assert.equal(f.allowed(), true);
    await f.dispatch({ action: 'pending_step', args: { username: crypto.randomUUID() } }, sender(false));
    await drain();
    assert.equal(f.allowed(), false);
    f.now += 120000;
    f.chrome.alarms.onAlarm.fire({ name: 'credential-step-expiry' });
    await drain();
    assert.equal(f.allowed(), true);
    audit(f);
});

test('AC-035 • a private cache retains all issues on cold restart, malformed replies and loss of the host', async () => {
    const reply = { checkedAt: 1000, issues: [
        { code: 'conflict', url: 'https://github.com/example/project/pull/2' },
        { code: 'checks' }, { code: 'recovery' }, { code: 'stopped' }, { code: 'approval' }, { code: 'installable' }
    ] };
    const a = await launch({ reply });
    const f = await launch({ local: a.local, failed: true });
    assert.deepEqual(f.renders.at(-1), { red: true, orange: true, blue: true });
    assert.equal(f.alarms.size, 0);
    assert.equal(f.timers.size, 1);
    const panel = await f.open();
    const latest = () => panel.messages.findLast(message => message.event === 'maintenance')?.view;
    assert.deepEqual(latest(), reply);
    f.failed = false;
    for (const bad of [{ checkedAt: null, issues: [{ code: 'sync', url: 'https://bad.invalid/' }] },
        { ...empty, local: 1 }, { ...empty, issues: [{ code: 'offline', detail: 'invalid' }] },
        { ...empty, issues: [{ code: 'other' }] }]) {
        f.reply = bad;
        f.chrome.windows.onFocusChanged.fire(1);
        await drain();
        assert.deepEqual(latest(), reply);
        assert.deepEqual(f.local, a.local);
    }
    f.reply = { ...empty, issues: [{ code: 'unreachable' }, { code: 'approval' }, { code: 'installable' }] };
    f.chrome.windows.onFocusChanged.fire(1);
    await drain();
    assert.deepEqual(f.renders.at(-1), { orange: true, blue: true });
    assert.equal(f.timers.size, 0);
    f.reply = { ...empty, issues: [{ code: 'installable' }] };
    await f.renew();
    assert.deepEqual(f.renders.at(-1), { blue: true });
    f.reply = empty;
    await f.renew();
    assert.deepEqual(f.renders.at(-1), {});
    assert.deepEqual(latest(), empty);
    audit(f);
});

test('C-008 • the content script has no maintenance command, no panel binding and no cross-window chooser', async () => {
    const f = await launch({ reply: { ...empty, issues: [{ code: 'conflict' }] } });
    const caller = sender(false);
    const initial = f.messages.length;
    for (const action of ['maintenance', 'maintenance_view', 'permission', 'health', 'pending_maintenance']) {
        const response = await f.dispatch({ action, args: { allowed: true } }, caller);
        assert.equal(response, undefined);
    }
    const panel = await f.open(1, caller);
    assert.deepEqual(panel.messages, []);
    assert.equal(f.messages.length, initial);
    const request = { action: 'get_login_list', tabId: 6, args: false };
    assert.deepEqual(structuredClone(await f.dispatch(request, caller)), []);
    assert.equal(f.operations.length, 0);
    const bound = await f.open();
    assert.deepEqual(bound.messages.find(message => message.event === 'maintenance')?.view, f.reply);
    const popup = { id, origin, documentId: 'panel', url: f.contexts[0].documentUrl };
    // This window is focused even though Chrome's last-focused cache still
    // points at the other window after the simulated worker restart.
    assert.deepEqual(await f.dispatch(request, popup), ['ok']);
    assert.deepEqual(f.operations, [[6, false]]);
    f.blur = true;
    assert.deepEqual(structuredClone(await f.dispatch(request, popup)), []);
    f.blur = false;
    f.inactive = true;
    assert.deepEqual(structuredClone(await f.dispatch(request, popup)), []);
    f.inactive = false;
    f.contexts[0].contextType = 'TAB';
    assert.deepEqual(structuredClone(await f.dispatch(request, popup)), []);
    assert.equal(f.operations.length, 1);
    audit(f);
});

test('AC-038 • document-start and idle recover missing receivers without retrying a submit, unlock, write or passkey', async () => {
    const counts = new Map(), once = [], delays = [], warnings = [];
    let inject = 0, registration = 0, denied = false;
    const error = () => new Error('Could not establish connection. Receiving end does not exist.');
    const settings = { passkeys: true, sitePreferences: [], clearCredentialsTimeout: 317 };
    const context = {
        chrome: { runtime: { id, getURL: file => origin + '/' + file, async sendMessage(request) {
            const count = (counts.get(request.action) || 0) + 1;
            counts.set(request.action, count);
            if (count === 1 || denied) throw error();
            if (request.action === 'load_settings') return settings;
            if (request.action === 'is_site_ignored' || request.action === 'is_firefox') return false;
            if (request.action === 'get_status' && request.args.length === 1 && request.args[0] === true) {
                return { keePassXCAvailable: true, databaseClosed: false };
            }
            throw new Error('Unexpected request');
        } } },
        browser: { runtime: { onMessage: event(), async sendMessage({ action }) { once.push(action); throw error(); } } },
        document: { readyState: 'loading', addEventListener() {}, forms: [], createElement: () => ({ remove() {} }),
            documentElement: { ownerDocument: { contentType: 'text/html' }, appendChild() { ++inject; } } },
        console: { warn(value) { warnings.push(value); } }, location: new URL(account), kpxcPasskeysUtils: {},
        kpxcFields: { discoverOverlays() {}, isCustomLoginFieldsUsed: () => false, getAllPageInputs: () => [] },
        kpxcForm: { listenForRegistrations() { ++registration; } },
        kpxcIcons: { switchIcons() {} }, DatabaseState: { UNLOCKED: 2 }, IGNORE_FULL: 1,
        isFirefox: () => false, logError: value => warnings.push(value),
        setTimeout(fn, duration) { delays.push(duration); queueMicrotask(fn); }
    };
    context.self = context.top = context.window = context;
    const api = vm.runInNewContext([read('../content/passkeys-inject'), read('../content/keepassxc-browser'),
        '({ kpxc, initContentScript, sendMessage, initContent })'].join('\n'), context);
    await drain();
    assert.equal(inject, 1);
    assert.equal(counts.get('is_site_ignored'), 2);
    counts.clear();
    await api.initContentScript();
    await drain();
    assert.equal(api.kpxc.settings.clearCredentialsTimeout, 317);
    assert.equal(api.kpxc.databaseState, 2);
    assert.equal(registration, 1);
    assert.equal(counts.get('load_settings'), 2);
    assert.equal(counts.get('is_firefox'), 2);
    assert.equal(counts.get('get_status'), 2);
    assert.deepEqual(warnings, []);
    assert.ok(delays.includes(50));
    for (const action of ['pending_submit', 'pending_relay', 'add_credentials', 'update_credentials',
        'passkeys_register', 'passkeys_get', 'reconnect', 'get_status']) {
        await assert.rejects(() => api.sendMessage(action, [false, true]));
        assert.equal(once.filter(value => value === action).length, 1);
    }
    await assert.rejects(() => context.kpxcStartupRead('pending_submit'));
    denied = true;
    counts.clear();
    await assert.rejects(() => api.initContent());
    assert.equal(counts.get('load_settings'), 8);
    assert.equal(inject, 1);
});
