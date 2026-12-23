'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const nacl = require('../../keepassxc-browser/background/nacl.min.js');
nacl.util = require('../../keepassxc-browser/background/nacl-util.min.js');

const scripts = [ 'submissionContext', 'pendingState', 'saveDecision', 'pendingSession', 'pendingController' ]
    .map(name => readFileSync(join(__dirname, '../../keepassxc-browser/background', name + '.js'), 'utf8'));
const source = new vm.Script(scripts.join('\n') + '\n;pendingController');
const drain = () => new Promise(setImmediate); // flush event handlers, not a clock delay
const origin = 'https://registration.invalid:8443';
const key = 'registration.regular';
const id = 'a'.repeat(32);
const extension = 'chrome-extension://' + id;
const begin = 1700000000000;
const retry = { resolved: true, notWritten: true };
const event = () => ({ addListener(fn) { this.fire = fn; } });

// Reload a fresh VM with only the last completed storage writes. A suspended
// worker never resumes; database changes are controlled independently of ACKs.
async function launch(previous, banner = false) {
    const store = structuredClone(previous?.store || {});
    const input = previous?.input || { id: crypto.randomUUID(), username: crypto.randomUUID(), password: crypto.randomUUID() };
    const ledger = previous?.ledger || { writes: 0, queries: 0, db: [] };
    const f = {
        store, ledger, input, now: previous?.now || begin, rows: () => store[key] || [],
        target: { hash: 'a'.repeat(64), epoch: crypto.randomUUID(), name: 'fixture', status: 'ready' },
        insert() { ledger.db.push({ username: input.username, password: input.password, uuid: crypto.randomUUID() }); },
        alarms: new Map(), hidden: 0
    };
    const session = {
        async setAccessLevel({ accessLevel }) { f.access = accessLevel; },
        async get(keys) { return structuredClone(Object.fromEntries(keys.map(k => [ k, store[k] ]))); },
        async remove(k) { delete store[k]; },
        async set(values) {
            const phase = values[key]?.[0]?.phase;
            if (phase === 'waiting' && f.stopBeforeWaiting) return new Promise(() => {});
            Object.assign(store, structuredClone(values));
            if (phase === 'intent' && f.intent) return f.intent.promise;
        }
    };
    const runtime = {
        id, getURL: path => extension + '/' + path, onConnect: event(),
        async getContexts({ documentUrls: [ url ] }) {
            const windowId = Number(new URL(url).searchParams.get('window'));
            return [ {
                documentUrl: url, documentOrigin: extension, documentId: 'popup-' + windowId,
                contextType: 'POPUP', windowId, frameId: 0, tabId: -1
            } ];
        }
    };
    const chrome = {
        runtime, storage: { session },
        tabs: { onRemoved: event(), sendMessage: async (tab, message, target) => {
            if (tab === 9 && message.action === 'pending_hide' && message.args.id === input.id &&
                target.documentId === 'submission') f.hidden++;
        } },
        windows: { get: async id => ({ id, focused: true, incognito: id === 3 }) },
        webNavigation: { onCommitted: event() },
        alarms: {
            onAlarm: event(), create: async (key, alarm) => f.alarms.set(key, alarm.when),
            clear: async key => f.alarms.delete(key)
        }
    };
    const pendingHost = {
        onChange(callback) { f.notify = callback; },
        status: async options => {
            f.lastOptions = options;
            return { ...f.target };
        },
        isCurrent: proof => proof?.status === 'ready' && f.target.status === 'ready' &&
            proof.hash === f.target.hash && proof.epoch === f.target.epoch,
        async query(site) {
            ledger.queries++;
            if (site !== origin) throw new Error('unexpected origin');
            const proof = { ...f.target, origin: site, entries: structuredClone(ledger.db), needsCheck: f.manual };
            if (f.holdRead) await f.holdRead.promise;
            return proof;
        },
        send(proof, item) {
            // Count every physical call, even if the controller failed to check its grant.
            ledger.writes++;
            f.correct = f.rows()[0]?.phase === 'intent' && proof.hash === f.target.hash &&
                item.origin === origin && item.password === input.password && item.username === input.username;
            f.reply = Promise.withResolvers();
            return f.reply.promise;
        }
    };
    const controller = source.runInNewContext({
        chrome, pendingHost, crypto, nacl, URL, Date: { now: () => f.now },
        setTimeout(callback, delay) { if (delay === 1500) f.unshown = callback; },
        clearTimeout() {}, page: { settings: { showLoginNotifications: true } },
        keepass: { isConnected: banner, isDatabaseClosed: !banner, isAssociated: () => banner }
    });
    controller.start(Promise.resolve());
    if (!previous) {
        const sender = {
            id, documentId: 'submission', documentLifecycle: 'active', frameId: 0, origin, url: origin + '/join',
            tab: { id: 9, windowId: 1, incognito: false, url: origin }
        };
        const ack = await controller.message({ action: 'pending_submit', args: input }, sender);
        assert.ok(ack.accepted && Boolean(ack.banner) === banner && !JSON.stringify(ack).includes(input.password));
        f.choice = (choice, changes = {}) => controller.message({
            action: 'pending_banner', args: { id: input.id, choice }
        }, { ...sender, ...changes });
        f.closeTab = () => chrome.tabs.onRemoved.fire(sender.tab.id);
        f.navigate = () => chrome.webNavigation.onCommitted.fire({ tabId: sender.tab.id, frameId: 0, documentId: 'next' });
    }
    await drain();
    assert.equal(f.access, 'TRUSTED_CONTEXTS');
    f.wake = () => chrome.alarms.onAlarm.fire({ name: 'registration-expiry' });
    f.open = async (windowId = 1) => {
        const messages = [];
        const port = {
            name: 'registration-panel', onMessage: event(), onDisconnect: event(),
            sender: { id, origin: extension, url: extension + '/popups/popup.html' },
            postMessage: msg => messages.push(structuredClone(msg)), disconnect() {}
        };
        runtime.onConnect.fire(port);
        assert.equal(messages[0].event, 'bind');
        const panel = {
            messages, close: () => port.onDisconnect.fire(),
            view: () => messages.findLast(m => m.event === 'view'),
            post: (action, data = {}) => port.onMessage.fire({ action, windowId, ...data }),
            row: () => panel.view().rows[0],
            add: (flags = {}) => panel.post('add', { checked: true, token: panel.row().token, ...flags }),
            async refresh() { panel.post('refresh'); await drain(); }
        };
        panel.post('open');
        await drain();
        return panel;
    };
    return f;
}

test('AC-013 original banner needs shown on the issuing document and consumes one add despite a double click', async () => {
    const f = await launch(null, true);
    assert.equal((await f.open()).view().count, 0);
    assert.equal((await f.choice('add')).ok, false);
    assert.equal((await f.choice('shown', { documentId: 'other' })).ok, false);
    const shown = await f.choice('shown');
    assert.ok(shown.ok && shown.name === f.target.name && shown.fingerprint === f.target.hash.slice(0, 12));
    assert.equal((await f.choice('shown')).ok, false);
    f.unshown();
    await drain();
    assert.equal(f.rows()[0].route, 'banner');
    assert.equal(f.ledger.writes, 0);
    assert.equal((await f.choice('add', { documentId: 'other' })).ok, false);
    const replies = await Promise.all([ f.choice('add'), f.choice('add') ]);
    assert.equal(replies.filter(reply => reply.ok).length, 1);
    assert.equal(f.ledger.writes, 1);
    assert.ok(f.correct);
    assert.equal(f.hidden, 1);
    assert.equal(f.rows()[0].route, 'pending');
    assert.equal((await f.choice('discard')).ok, false);
    f.insert();
    f.reply.resolve('success');
    await drain();
    assert.equal(f.rows().length, 0);
    assert.equal(f.ledger.db.length, 1);
    assert.equal(f.ledger.writes, 1);
});

test('AC-013 only the panel keeps authority after deferral, missing banner, navigation, close or host change', async () => {
    for (const cause of [ 'defer', 'unshown', 'navigation', 'close', 'disconnect', 'locked-before-show', 'discard' ]) {
        const f = await launch(null, true);
        f.now += 1500;
        if (![ 'unshown', 'locked-before-show' ].includes(cause)) assert.ok((await f.choice('shown')).ok);
        if (cause === 'defer' || cause === 'discard') assert.ok((await f.choice(cause)).ok);
        if (cause === 'unshown') f.unshown();
        if (cause === 'navigation') f.navigate();
        if (cause === 'close') f.closeTab();
        if (cause === 'disconnect') { f.target.status = 'disconnected'; f.notify(); }
        if (cause === 'locked-before-show') {
            f.target.status = 'locked';
            assert.equal((await f.choice('shown')).ok, false);
        }
        await drain();
        f.target.status = 'ready';
        assert.equal(f.hidden, 1, cause);
        for (const stale of [ 'shown', 'add', 'discard', 'defer' ]) {
            assert.equal((await f.choice(stale)).ok, false, cause);
        }
        assert.equal(f.ledger.writes, 0, cause);
        const panel = await f.open();
        if (cause === 'discard') {
            assert.equal(panel.view().count, 0);
        } else {
            assert.equal(panel.view().count, 1, cause);
            assert.equal(panel.row().expiresAt, begin + 600000, cause);
            panel.add();
            await drain();
            assert.equal(f.ledger.writes, 1, cause);
            assert.equal((await f.choice('add')).ok, false, cause);
            assert.equal(f.ledger.writes, 1, cause);
        }
    }
});

test('AC-013 a deferred banner loses an in-flight authorization before the native handoff', async () => {
    const f = await launch(null, true);
    assert.ok((await f.choice('shown')).ok);
    f.holdRead = Promise.withResolvers();
    const pending = f.choice('add');
    await drain();
    assert.ok((await f.choice('defer')).ok);
    f.holdRead.resolve();
    assert.equal((await pending).ok, false);
    assert.equal(f.ledger.writes, 0);
    assert.equal(f.rows()[0].route, 'pending');
    assert.equal(f.hidden, 1);
});

test('AC-014 simultaneous confirmations and repeated click issue one intent; only fresh matching read removes it', async () => {
    const f = await launch();
    const [ a, b ] = await Promise.all([ f.open(), f.open(2) ]);
    assert.equal(f.ledger.writes, 0);
    a.add(); a.add(); b.add();
    await drain();
    assert.equal(f.ledger.writes, 1);
    assert.ok(f.correct);
    assert.equal(f.rows()[0].phase, 'waiting');
    const queries = f.ledger.queries;
    f.insert();
    f.reply.resolve('success');
    await drain();
    assert.ok(f.ledger.queries > queries);
    assert.equal(f.ledger.db.length, 1);
    assert.equal(f.rows().length, 0);
    assert.equal(f.alarms.size, 0);
    assert.equal((await f.open()).view().count, 0);
    assert.equal(f.ledger.writes, 1);
});

test('AC-014 cancellation reaches the final dispatch boundary even while intent storage is in flight', async () => {
    for (const cause of [ 'lock', 'switch', 'discard', 'expire', 'close' ]) {
        const f = await launch();
        const a = await f.open();
        const b = await f.open(2);
        f.intent = Promise.withResolvers();
        a.add();
        await drain();
        assert.equal(f.rows()[0].phase, 'intent');
        if (cause === 'lock') { f.target.status = 'locked'; f.notify(); }
        if (cause === 'switch') f.target.hash = 'b'.repeat(64);
        if (cause === 'discard') b.post('discard', { token: b.row().token });
        if (cause === 'expire') f.now += 600000;
        if (cause === 'close') a.close();
        await drain();
        f.intent.resolve();
        await drain();
        assert.equal(f.ledger.writes, 0, cause);
        assert.equal(f.rows().length, [ 'expire', 'discard' ].includes(cause) ? 0 : 1, cause);
    }
});

test('AC-014 a changed association or newly visible account invalidates an earlier add choice', async () => {
    for (const change of [ 'epoch', 'account' ]) {
        const f = await launch();
        const panel = await f.open();
        assert.equal(panel.row().canAdd, true);
        if (change === 'account') f.ledger.db.push({ username: f.input.username, password: crypto.randomUUID(), uuid: crypto.randomUUID() });
        else f.target.epoch = crypto.randomUUID();
        panel.add();
        await drain();
        assert.equal(f.ledger.writes, 0, change);
        assert.equal(f.rows()[0].phase, 'idle', change);
    }
});

test('AC-014 expiry or discard after dispatch never revives the record on late success', async () => {
    for (const cause of [ 'expiry', 'discard' ]) {
        const f = await launch();
        const panel = await f.open();
        panel.add();
        await drain();
        await panel.refresh();
        if (cause === 'expiry') { f.now += 600000; f.wake(); }
        else panel.post('discard', { token: panel.row().token });
        await drain();
        assert.equal(f.rows().length, 0);
        f.insert();
        f.reply.resolve('success');
        await drain();
        assert.equal(f.ledger.writes, 1);
        assert.equal(f.rows().length, 0);
    }
});

test('AC-015 worker loss at four boundaries never replays an intent or trusts a missing receipt', async () => {
    for (const point of [ 'intent', 'sent', 'written', 'reading' ]) {
        const f = await launch();
        const panel = await f.open();
        if (point === 'intent') f.intent = Promise.withResolvers();
        if (point === 'sent') f.stopBeforeWaiting = true;
        panel.add();
        await drain();
        const writes = point === 'intent' ? 0 : 1;
        assert.equal(f.ledger.writes, writes, point);
        const committed = [ 'written', 'reading' ].includes(point);
        if (committed) f.insert();
        if (point === 'reading') {
            f.holdRead = Promise.withResolvers();
            f.reply.resolve('success');
            await drain();
            assert.equal(f.rows()[0].phase, 'unknown');
        }
        const restarted = await launch(f);
        assert.equal(restarted.rows()[0].phase, 'unknown', point);
        assert.equal(restarted.rows()[0].expiresAt, begin + 600000);
        const restored = await restarted.open();
        if (!committed) {
            assert.equal(restored.row().canAdd, false);
            restored.add(retry);
            await drain();
        }
        assert.equal(restarted.rows().length, committed ? 0 : 1, point);
        assert.equal(f.ledger.writes, writes, point);
    }
});

test('AC-015 pending desktop dialog, unknown outcome and cancelled selection disallow blind retry', async () => {
    for (const result of [ 'timeout', 'unknown', 'success' ]) {
        const f = await launch();
        const panel = await f.open();
        panel.add();
        await drain();
        if (result === 'timeout') {
            f.now = begin + 29999;
            await panel.refresh();
            assert.equal(panel.row().phase, 'waiting');
            f.now++; f.wake();
        } else f.reply.resolve(result);
        await drain();
        await panel.refresh();
        assert.equal(panel.row().phase, 'unknown');
        assert.equal(panel.row().canAdd, false);
        panel.add(retry);
        await drain();
        assert.equal(f.ledger.writes, 1);
        assert.equal(f.rows().length, 1);
        assert.equal(f.ledger.db.length, 0);
    }
});

test('AC-015 an explicit failure needs fresh two-part retry confirmation and a new proof', async () => {
    const f = await launch();
    const panel = await f.open();
    panel.add();
    await drain();
    f.reply.resolve('failed');
    await drain();
    for (const flags of [ { resolved: true }, { notWritten: true } ]) {
        await panel.refresh();
        assert.equal(panel.row().phase, 'failed');
        panel.add(flags);
        await drain();
        assert.equal(f.ledger.writes, 1);
    }
    await panel.refresh();
    const queries = f.ledger.queries;
    panel.add(retry);
    await drain();
    assert.ok(f.ledger.queries > queries);
    assert.equal(f.ledger.writes, 2);
    f.insert();
    f.reply.resolve('success');
    await drain();
    assert.equal(f.rows().length, 0);
    assert.equal(f.ledger.db.length, 1);
});

test('AC-016 mode, unavailable states, closure and relock cannot disclose fields or authorize', async () => {
    const f = await launch();
    assert.equal((await f.open(3)).view().count, 0);
    for (const state of [ 'unpaired', 'denied', 'disconnected', 'locked', 'uncertain' ]) {
        f.target.status = state;
        const panel = await f.open();
        assert.equal(f.lastOptions.reconnect, true);
        assert.equal(panel.view().status, state);
        assert.equal(panel.view().count, 1);
        const saved = JSON.stringify(panel.messages);
        assert.ok(![ origin, f.input.username, f.input.password, f.target.name, f.target.hash ].some(value => saved.includes(value)));
        panel.close();
    }
    f.target.status = 'ready';
    const panel = await f.open();
    assert.ok(panel.row().username === f.input.username && !JSON.stringify(panel.messages).includes(f.input.password));
    const token = panel.row().token;
    f.target.status = 'locked'; f.notify();
    await drain();
    assert.equal(panel.messages.at(-1).event, 'refresh');
    panel.post('add', { token, checked: true });
    await panel.refresh();
    assert.equal(panel.view().status, 'locked');
    assert.equal(f.ledger.writes, 0);
    assert.equal(f.rows().length, 1);
});

test('AC-016 automatic panel sync never reconnects; manual recheck and reconnect do, and only unlock prompts', async () => {
    const f = await launch();
    f.target.status = 'denied';
    const panel = await f.open();
    for (const [ action, reconnect, unlock ] of [
        [ 'sync', false, false ], [ 'refresh', true, false ], [ 'reconnect', true, false ], [ 'unlock', false, true ]
    ]) {
        f.lastOptions = null;
        panel.post(action);
        await drain();
        assert.equal(f.lastOptions.reconnect, reconnect, action);
        assert.equal(f.lastOptions.unlock, unlock, action);
    }
    assert.equal(f.ledger.writes, 0);
});

test('AC-016 exact duplicate clears on fresh query; broad match waits for explicit desktop verification', async () => {
    for (const manual of [ true, false ]) {
        const f = await launch();
        f.manual = manual;
        f.insert();
        const panel = await f.open();
        assert.equal(f.rows().length, manual ? 1 : 0);
        if (manual) {
            assert.ok(panel.row().manual && !panel.row().canAdd);
            panel.post('verify', { checked: true, token: panel.row().token });
            await drain();
            assert.ok(f.ledger.queries >= 2);
        }
        assert.equal(f.rows().length, 0);
        assert.equal(f.ledger.writes, 0);
    }
});

test('AC-016 a late query must not replace a newer locked projection', async () => {
    const f = await launch();
    const panel = await f.open();
    f.holdRead = Promise.withResolvers();
    await panel.refresh();
    assert.equal(panel.view().status, 'checking');
    f.target.status = 'locked';
    f.notify();
    await panel.refresh();
    assert.equal(panel.view().status, 'locked');
    const before = panel.messages.length;
    f.holdRead.resolve();
    await drain();
    assert.equal(panel.messages.length, before);
    assert.equal(f.ledger.writes, 0);
});
