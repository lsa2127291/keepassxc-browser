'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const bg = join(__dirname, '../../keepassxc-browser/background');
const nacl = require(join(bg, 'nacl.min.js'));
nacl.util = require(join(bg, 'nacl-util.min.js'));
const source = [ '../common/global', 'submissionContext', 'pendingState', 'saveDecision', 'pendingSession', 'pendingController' ]
    .map(file => readFileSync(join(bg, file + '.js'), 'utf8')).join('\n');
const program = new vm.Script(source + '\n;({pendingController,pendingSession})');
const drain = () => new Promise(setImmediate);
const start = 1700000000000;
const extension = 'a'.repeat(32);
const base = 'chrome-extension://' + extension;
const origin = 'https://accounts.kpxc.test';
const sender = { id: extension, documentId: 'submission', documentLifecycle: 'active', frameId: 0,
    origin, url: origin + '/flow?excluded#excluded', tab: { id: 7, windowId: 1, incognito: false, url: origin } };
const privateSender = { ...sender, documentId: 'private', tab: { ...sender.tab, id: 10, windowId: 3, incognito: true } };
const fresh = (patch = {}) => ({ id: crypto.randomUUID(), formId: crypto.randomUUID(), kind: 'login',
    username: crypto.randomUUID(), password: crypto.randomUUID(), ...patch });
const hostEntry = (item, patch = {}) => ({ username: item.username, password: crypto.randomUUID(),
    uuid: crypto.randomUUID(), ...patch });

function event() {
    const list = [];
    return { addListener(fn) { list.push(fn); }, fire(...args) { list.forEach(fn => fn(...args)); } };
}

// Real C-002 / C-003 / C-005 with a controllable native boundary. No original
// tab, browser profile or database is used or recorded.
async function boot(previous, initialized = Promise.resolve()) {
    const store = structuredClone(previous?.store || {});
    const lab = {
        store, now: previous?.now || start, alarms: new Map(), timers: new Map(), queries: 0, writes: [],
        submitted: [], focused: [], panelStatuses: [], held: [], entries: [], hidden: 0,
        storageCalls: 0, preparations: 0, statusChecks: 0,
        association: { name: 'test association', hash: 'a'.repeat(64), epoch: 1, status: 'ready', multiple: false },
        settings: { showLoginNotifications: true, sitePreferences: [] },
        rows: (mode = 'regular') => store['registration.' + mode] || [],
        steps: (mode = 'regular') => store['registration-steps.' + mode] || []
    };
    const session = {
        async setAccessLevel({ accessLevel }) { lab.level = accessLevel; },
        async get(keys) {
            lab.storageCalls++;
            return structuredClone(Object.fromEntries(keys.map(k => [ k, store[k] ])));
        },
        async set(values) {
            lab.storageCalls++;
            if (lab.refuse && Object.hasOwn(values, lab.refuse)) throw new Error('simulated storage refusal');
            if (lab.dropWaiting && values['registration.regular']?.some(x => x.phase === 'waiting')) {
                throw new Error('simulated quota after send');
            }
            Object.assign(store, structuredClone(values));
            if (lab.holdIntent && values['registration.regular']?.some(x => x.phase === 'intent')) {
                await lab.holdIntent.promise;
            }
        },
        async remove(key) {
            lab.storageCalls++;
            delete store[key];
        }
    };
    const runtime = {
        id: extension, getURL: file => base + '/' + file, onConnect: event(),
        async getContexts({ documentUrls: [ url ], contextTypes: [ type ] }) {
            if (type === 'OFFSCREEN_DOCUMENT') return [ { documentId: 'relay' } ];
            const windowId = Number(new URL(url).searchParams.get('window'));
            return [ { contextType: 'POPUP', documentId: 'popup-' + windowId, documentOrigin: base,
                documentUrl: url, windowId, frameId: 0, tabId: -1 } ];
        }
    };
    const chrome = {
        runtime, storage: { session },
        alarms: { onAlarm: event(), async create(name, info) { lab.alarms.set(name, info.when); },
            async clear(name) { lab.alarms.delete(name); } },
        tabs: { onRemoved: event(), async sendMessage(_id, msg) { if (msg.action === 'pending_hide') lab.hidden++; } },
        windows: { async get(id) { return { id, focused: !lab.unfocused, incognito: id === 3 }; } },
        webNavigation: { onCommitted: event() }
    };
    const keepass = { isConnected: false, isDatabaseClosed: false, isAssociated: () => true };
    const pendingHost = {
        onChange(fn) { lab.invalidate = fn; },
        async status() {
            lab.statusChecks++;
            return { ...lab.association };
        },
        isCurrent: proof => proof?.status === 'ready' && lab.association.status === 'ready' &&
            proof.hash === lab.association.hash && proof.epoch === lab.association.epoch &&
            proof.name === lab.association.name && proof.multiple === lab.association.multiple,
        async query(site) {
            lab.queries++;
            const snapshot = { ...lab.association, origin: site, entries: structuredClone(lab.entries),
                needsCheck: Boolean(lab.incomplete) };
            if (lab.deny) return { status: lab.deny };
            if (lab.holdRead) await lab.holdRead.promise;
            return snapshot;
        },
        send(proof, item, uuid, valid, review) {
            const reply = Promise.withResolvers();
            const stored = lab.rows(item.mode).find(x => x.id === item.id);
            lab.writes.push({ uuid, reply, checked: review.desktopChecked, mode: item.mode,
                bound: valid() && proof.origin === item.origin && item.uuid === uuid && stored?.phase === 'intent' &&
                    stored.username === item.username && stored.password === item.password });
            return reply.promise;
        }
    };
    const { pendingController, pendingSession } = program.runInNewContext({
        chrome, crypto, URL, nacl, keepass, pendingHost, page: { settings: lab.settings },
        async ensureOffscreen() { lab.preparations++; },
        Date: { now: () => lab.now },
        setTimeout(fn, delay) { lab.timers.set(fn, lab.now + delay); return fn; },
        clearTimeout(fn) { lab.timers.delete(fn); }
    });
    const startSession = pendingSession.start;
    pendingSession.start = (fn, init) => {
        lab.initialized = init === initialized;
        return startSession(fn, init);
    };
    pendingSession.submitted = async ctx => {
        lab.submitted.push(ctx);
        if (lab.unlock) await lab.unlock.promise;
    };
    pendingSession.focus = async ctx => {
        lab.focused.push(ctx);
        if (lab.rejectFocus) throw new Error('simulated status error');
    };
    pendingSession.panel = async (...args) => lab.panelStatuses.push(args);
    pendingController.start(initialized);
    await drain();
    assert.ok(lab.initialized && lab.level === 'TRUSTED_CONTEXTS');
    lab.online = () => { keepass.isConnected = true; };
    lab.fire = name => { lab.alarms.delete(name); chrome.alarms.onAlarm.fire({ name }); };
    lab.navigate = (documentId, patch = {}) => chrome.webNavigation.onCommitted.fire({
        tabId: 7, frameId: 0, documentId, url: origin + '/next', ...patch
    });
    lab.closeTab = tabId => chrome.tabs.onRemoved.fire(tabId);
    lab.message = (action, args, from = sender) => pendingController.message({ action, args }, from);
    lab.submit = (args, from) => lab.message('pending_submit', args, from);
    lab.verdict = ({ id, formId }, result, from) => lab.message('pending_result', { id, formId, result }, from);
    lab.choice = ({ id }, choice) => lab.message('pending_banner', { id, choice });
    lab.open = async (windowId = 1) => {
        const events = [];
        const port = { name: 'registration-panel', sender: { id: extension, origin: base, url: base + '/popups/popup.html' },
            onMessage: event(), onDisconnect: event(), postMessage(msg) { events.push(structuredClone(msg)); },
            disconnect() { port.disconnected = true; } };
        runtime.onConnect.fire(port);
        assert.equal(events[0].event, 'bind');
        const panel = {
            events, close: () => port.onDisconnect.fire(), disconnected: () => Boolean(port.disconnected),
            post: (action, args = {}) => port.onMessage.fire({ action, ...args }),
            view: () => events.findLast(e => e.event === 'view'),
            rows: () => panel.view().rows, row: () => panel.rows()[0],
            refresh: async () => { panel.post('refresh'); await drain(); },
            confirm: (action, args = {}) => panel.post(action, { token: panel.row().token, checked: true, ...args })
        };
        panel.post('open', { windowId });
        await drain();
        return panel;
    };
    return lab;
}

test('AC-019/020 • focus only checks, manual bypasses auto-ignore only, accepted submissions schedule exactly once', async () => {
    const lab = await boot();
    lab.online();
    lab.rejectFocus = true;
    await lab.message('pending_focus');
    await drain();
    assert.equal(lab.focused.length, 1);
    assert.equal(lab.submitted.length, 0);
    lab.settings.showLoginNotifications = false;
    const manual = fresh({ kind: 'manual', username: '' });
    assert.equal((await lab.submit(fresh())).ignored, true);
    assert.equal((await lab.submit(manual)).banner, false);
    await lab.message('pending_error', { kind: 'manual' });
    assert.equal(lab.store['registration-error.regular'], true);
    assert.equal(lab.submitted.length, 0);
    lab.settings.showLoginNotifications = true;
    lab.settings.sitePreferences = [ { url: origin + '/*', ignore: 'ignoreNormal' } ];
    assert.equal((await lab.submit(fresh())).ignored, true);
    assert.equal((await lab.submit(fresh({ kind: 'manual' }))).banner, false);
    lab.settings.sitePreferences[0].ignore = 'ignoreFull';
    assert.equal((await lab.submit(fresh({ kind: 'manual' }))).ignored, true);
    assert.equal(lab.submitted.length, 0);
    lab.settings.sitePreferences = [];
    lab.unlock = Promise.withResolvers();
    const ordinary = fresh({ kind: 'change' });
    assert.equal((await lab.submit(ordinary)).banner, false);
    assert.equal((await lab.submit(ordinary)).accepted, true);
    assert.equal(lab.submitted.length, 1);
    assert.ok(!Object.hasOwn(lab.submitted[0], 'password') && !Object.hasOwn(lab.submitted[0], 'username'));
    lab.unlock.reject(new Error('dismissed'));
    await drain();
    assert.equal(lab.rows().length, 3);
    assert.equal(lab.writes.length, 0);
    const panel = await lab.open();
    assert.equal(panel.view().count, 3);
    assert.ok(lab.panelStatuses.some(([ mode, status ]) => mode === 'regular' && status === 'ready'));
});

test('AC-019 • relay steps survive a worker restart, expire on the original deadline, and are consumed once', async () => {
    let lab = await boot();
    const username = crypto.randomUUID();
    const relay = { id: extension, url: base + '/offscreen/offscreen.html', documentId: 'relay' };
    const step = { action: 'pending_step', args: { username }, sender };
    assert.equal((await lab.message('pending_relay', step, sender)).ignored, true);
    assert.equal((await lab.message('pending_relay', step, relay)).accepted, true);
    assert.equal(lab.rows().length, 0);
    assert.equal(lab.steps().length, 1);
    assert.ok(!JSON.stringify(lab.store).includes('excluded'));
    assert.equal(lab.alarms.get('credential-step-expiry'), start + 120000);
    lab.now += 30000;
    lab = await boot(lab);
    assert.equal(lab.alarms.get('credential-step-expiry'), start + 120000);
    lab.navigate('two');
    await drain();
    const doc = { ...sender, documentId: 'two' };
    const attempt = fresh({ username: '' });
    await lab.submit(attempt, doc);
    await lab.submit(attempt, doc);
    assert.equal(lab.steps().length, 0);
    assert.ok(lab.rows()[0].username === username && lab.rows()[0].attempts[0].fromStep);
    assert.equal(lab.rows()[0].attempts.length, 1);
    assert.equal(lab.alarms.has('credential-step-expiry'), false);
    await lab.submit(fresh({ username: '' }), doc);
    assert.ok(!lab.rows()[1].username);
    await lab.message('pending_step', { username }, privateSender);
    await lab.message('pending_step', { username: crypto.randomUUID() }, doc);
    lab.now += 120000;
    lab.fire('credential-step-expiry');
    await drain();
    assert.equal(lab.steps().length + lab.steps('incognito').length, 0);
    assert.equal(lab.rows().length, 2);
    assert.equal(lab.alarms.has('credential-step-expiry'), false);
});

test('AC-019 • ambiguous, expired, abandoned and wrong-site steps never attach to later attempts', async () => {
    for (const cause of [ 'two', 'expired', 'foreign', 'closed', 'private', 'manual', 'explicit', 'error' ]) {
        const lab = await boot();
        const username = crypto.randomUUID();
        await lab.message('pending_step', { username });
        if (cause === 'two') await lab.message('pending_step', { username: crypto.randomUUID() });
        if (cause === 'expired') lab.now += 120000;
        if (cause === 'foreign') lab.navigate('other', { url: 'https://other.invalid/' });
        if (cause === 'closed') lab.closeTab(7);
        if (cause === 'manual') await lab.submit(fresh({ kind: 'manual', username: '' }));
        if (cause === 'explicit') await lab.submit(fresh());
        if (cause === 'error') await lab.message('pending_error');
        await drain();
        const other = cause === 'private';
        await lab.submit(fresh({ username: '' }), other ? privateSender : sender);
        assert.ok(!lab.rows(other ? 'incognito' : 'regular').at(-1).username, cause);
        assert.equal(lab.steps().length, other ? 1 : 0, cause);
        if (!other) assert.ok(!JSON.stringify(lab.store).includes(username), cause);
    }
});

test('AC-021/023 • original prompt is exclusive, fresh matches vanish, updates and manual saves always need the panel', async () => {
    for (const situation of [ 'new', 'duplicate', 'namesake', 'manual', 'multiple', 'change', 'reset' ]) {
        const lab = await boot();
        lab.online();
        const operation = fresh({ kind: [ 'manual', 'change', 'reset' ].includes(situation) ? situation : 'login' });
        if (situation === 'duplicate') lab.entries.push(hostEntry(operation, { password: operation.password }));
        if ([ 'namesake', 'change', 'reset' ].includes(situation)) lab.entries.push(hostEntry(operation));
        if (situation === 'multiple') lab.association.multiple = true;
        const ack = await lab.submit(operation);
        assert.ok(ack.accepted && !JSON.stringify(ack).includes(operation.password));
        const shown = await lab.choice(operation, 'shown');
        assert.equal(shown.ok, situation === 'new', situation);
        assert.equal(lab.writes.length, 0);
        assert.equal(lab.rows().length, situation === 'duplicate' ? 0 : 1, situation);
        if (situation === 'new') {
            assert.equal(lab.rows()[0].route, 'banner');
            assert.ok((await lab.choice(operation, 'add')).ok);
            assert.equal(lab.writes.length, 1);
            assert.ok(lab.writes[0].bound && lab.writes[0].uuid === null);
        } else {
            assert.equal((await lab.choice(operation, 'add')).ok, false);
            if (lab.rows().length) assert.equal(lab.rows()[0].route, 'pending');
            assert.equal(lab.writes.length, 0);
        }
    }
});

test('AC-022/023/041 • two documents, shared content, conflict, interrupted challenge and newest-success-first projection', async () => {
    const lab = await boot();
    const other = { ...sender, documentId: 'second', tab: { ...sender.tab, id: 8 } };
    const register = fresh({ kind: 'register' });
    const later = fresh({ username: register.username, password: register.password });
    const candidates = [ fresh(), fresh(), fresh() ];
    const correct = fresh();
    const challenge = fresh();
    await lab.submit(register);
    lab.now += 2000;
    await lab.submit(later, other);
    await lab.verdict(later, 'rejected', sender);
    assert.equal(lab.rows()[0].attempts.length, 2);
    await lab.verdict(later, 'rejected', other);
    assert.equal(lab.rows()[0].attempts.length, 1);
    assert.equal(lab.rows()[0].expiresAt, start + 600000);
    for (const item of [ ...candidates, correct, challenge ]) {
        lab.now++;
        await lab.submit(item);
    }
    await lab.verdict(correct, 'success');
    await lab.verdict(register, 'success');
    await lab.verdict(challenge, 'challenge');
    await lab.verdict(candidates[1], 'conflict');
    await lab.verdict(candidates[1], 'rejected');
    await lab.verdict({ ...correct, formId: register.formId }, 'rejected');
    await lab.verdict(candidates[2], 'rejected', privateSender);
    lab.entries.push(hostEntry(correct));
    const panel = await lab.open();
    const order = [ correct, register, challenge, ...candidates.slice().reverse() ];
    assert.equal(panel.rows().length, order.length);
    assert.ok(order.every((a, i) => panel.rows()[i].id === a.id));
    assert.equal(panel.rows()[0].suggestion, 'update');
    assert.equal(panel.rows()[1].suggestion, 'add');
    assert.equal(panel.rows()[2].result, 'challenge');
    assert.ok(panel.rows()[4].conflict && panel.rows()[4].result === 'unconfirmed');
    assert.ok(panel.rows().every(row => !row.selected && !row.targets.some(entry => entry.selected)));
    assert.ok(!order.some(a => JSON.stringify(panel.events).includes(a.password)));
    lab.closeTab(7);
    await drain();
    await lab.verdict(challenge, 'success');
    await panel.refresh();
    assert.equal(panel.rows()[2].result, 'unconfirmed');
    assert.equal(panel.rows()[0].result, 'success');
    panel.post('discard', { token: panel.rows()[4].token });
    await drain();
    assert.equal(lab.rows().length, order.length - 1);
    assert.ok(!lab.rows().some(row => row.id === candidates[1].id));
    assert.equal(lab.writes.length, 0);
});

test('AC-027/029 • scoped view, expiry extension, credential-free locked view, stale actions and per-mode clear', async () => {
    const lab = await boot();
    const normal = Array.from({ length: 12 }, () => fresh());
    for (const item of normal) await lab.submit(item);
    const other = fresh();
    await lab.submit(other, privateSender);
    const regular = await lab.open();
    const incognito = await lab.open(3);
    assert.equal(regular.view().count, 12);
    assert.equal(incognito.view().count, 1);
    assert.ok(!JSON.stringify(regular.events).includes(other.username));
    assert.ok(!normal.some(a => JSON.stringify(incognito.events).includes(a.username)));
    const stale = regular.row().token;
    regular.post('extend', { token: incognito.row().token });
    regular.post('clear', { token: incognito.view().clearToken, checked: true });
    regular.post('discard', { token: incognito.row().token });
    await drain();
    assert.equal(lab.rows('incognito').length, 1);
    assert.equal(lab.rows('incognito')[0].expiresAt, start + 600000);
    assert.equal(lab.rows().length, 12);
    regular.post('extend', { token: stale });
    regular.post('extend', { token: stale });
    await drain();
    assert.equal(lab.rows().filter(x => x.expiresAt === start + 1200000).length, 1);
    assert.equal(lab.rows().filter(x => x.expiresAt === start + 600000).length, 11);
    await regular.refresh();
    const freshToken = regular.view().clearToken;
    lab.association.status = 'locked';
    lab.invalidate();
    assert.equal(regular.events.at(-1).event, 'refresh');
    await regular.refresh();
    assert.equal(regular.view().status, 'locked');
    assert.equal(regular.view().count, 12);
    assert.ok(!Object.hasOwn(regular.view(), 'rows') && !Object.hasOwn(regular.view(), 'name'));
    regular.post('clear', { token: freshToken, checked: true });
    regular.post('add', { token: stale, checked: true });
    await drain();
    assert.equal(lab.rows().length, 12);
    lab.association.status = 'ready';
    await regular.refresh();
    regular.post('clear', { token: regular.view().clearToken, checked: true });
    await drain();
    assert.equal(lab.rows().length, 0);
    assert.equal(lab.rows('incognito').length, 1);
    assert.equal(lab.writes.length, 0);
});

test('AC-028 • account correction requires a fresh review; blank and changed identities cannot inherit consent', async () => {
    const lab = await boot();
    const item = fresh({ kind: 'manual', username: '' });
    const appropriate = hostEntry(fresh());
    lab.entries = [ appropriate ];
    await lab.submit(item);
    const panel = await lab.open();
    assert.equal(panel.row().targets.length, 0);
    panel.confirm('add');
    await drain();
    assert.equal(lab.writes.length, 0);
    await panel.refresh();
    const stale = panel.row().token;
    panel.post('correct', { token: stale, username: appropriate.username });
    await drain();
    await panel.refresh();
    assert.ok(panel.row().corrected && panel.row().username === appropriate.username);
    assert.equal(panel.row().result, 'unconfirmed');
    assert.equal(panel.row().targets.length, 1);
    assert.ok(panel.row().targets[0].uuid === appropriate.uuid);
    assert.equal(panel.row().expiresAt, start + 600000);
    panel.post('add', { token: stale, checked: true, blankChecked: true });
    await drain();
    assert.equal(lab.writes.length, 0);
    panel.confirm('update', { uuid: appropriate.uuid });
    await drain();
    assert.equal(lab.writes.length, 1);
    assert.ok(lab.writes[0].bound && lab.writes[0].uuid === appropriate.uuid);
});

test('AC-028/030 • update targets cannot disappear, mutate, switch database, or be replaced by a same-name sibling', async () => {
    for (const cause of [ 'missing', 'deleted', 'password', 'group', 'version', 'database', 'locked', 'denied', 'multiple' ]) {
        const lab = await boot();
        const item = fresh({ kind: 'reset' });
        const first = hostEntry(item);
        const second = hostEntry(item);
        lab.entries = [ first, second ];
        await lab.submit(item);
        const panel = await lab.open();
        assert.equal(panel.row().targets.length, 2);
        if (cause === 'deleted') lab.entries.pop();
        if (cause === 'password') second.password = crypto.randomUUID();
        if (cause === 'group') second.group = 'changed';
        if (cause === 'version') second.version = 'other';
        if (cause === 'database') lab.association.hash = 'b'.repeat(64);
        if (cause === 'locked') lab.association.status = 'locked';
        if (cause === 'denied') lab.deny = 'denied';
        if (cause === 'multiple') lab.association.multiple = true;
        panel.confirm('update', cause === 'missing' ? {} : { uuid: second.uuid });
        await drain();
        assert.equal(lab.writes.length, 0, cause);
        assert.equal(lab.rows()[0].phase, 'idle', cause);
        assert.ok(!JSON.stringify(lab.store).includes(first.password));
        assert.ok(!JSON.stringify(panel.events).includes(second.password));
    }
});

test('AC-028 • changing a selection during a delayed read revokes it; a stale callback cannot reset the new choice', async () => {
    const lab = await boot();
    const item = fresh({ kind: 'change' });
    const first = hostEntry(item);
    const second = hostEntry(item);
    lab.entries = [ first, second ];
    await lab.submit(item);
    const panel = await lab.open();
    const token = panel.row().token;
    panel.post('select', { token, uuid: first.uuid });
    lab.holdRead = Promise.withResolvers();
    panel.confirm('update', { uuid: first.uuid });
    await drain();
    assert.equal(lab.writes.length, 0);
    panel.post('select', { token, uuid: second.uuid });
    await drain();
    const before = panel.events.length;
    const old = lab.holdRead;
    lab.holdRead = null;
    panel.confirm('update', { uuid: second.uuid });
    await drain();
    assert.equal(lab.writes.length, 1);
    assert.ok(lab.writes[0].uuid === second.uuid && lab.writes[0].bound);
    assert.ok(panel.events.length > before);
    const after = panel.events.length;
    old.resolve();
    await drain();
    assert.equal(lab.writes.length, 1);
    assert.equal(panel.events.length, after);
});

test('AC-028/030 • multi-database, 2.8.0 metadata, fresh UUID-bound manual verification and stale readback', async () => {
    const lab = await boot();
    lab.association.multiple = lab.incomplete = true;
    const item = fresh({ kind: 'reset' });
    const original = hostEntry(item);
    const sibling = hostEntry(item);
    lab.entries = [ sibling, original ];
    await lab.submit(item);
    const panel = await lab.open();
    const flags = { uuid: original.uuid, databaseChecked: true, desktopChecked: true };
    for (const missing of [ 'databaseChecked', 'desktopChecked', 'checked' ]) {
        assert.ok(panel.row().multiple && panel.row().needsCheck && !panel.row().canAdd);
        panel.confirm('update', { ...flags, [missing]: false });
        await drain();
        assert.equal(lab.writes.length, 0, missing);
        await panel.refresh();
    }
    const old = original.password;
    panel.confirm('update', flags);
    panel.confirm('update', flags);
    await drain();
    assert.equal(lab.writes.length, 1);
    assert.ok(lab.writes[0].checked && lab.writes[0].uuid === original.uuid && lab.writes[0].bound);
    assert.ok(![ old, sibling.password ].some(p => JSON.stringify(lab.store).includes(p)));
    assert.ok(![ old, item.password ].some(p => JSON.stringify(panel.events).includes(p)));
    assert.equal(lab.rows()[0].phase, 'waiting');
    sibling.password = item.password;
    lab.writes[0].reply.resolve('success');
    await drain();
    await panel.refresh();
    assert.equal(panel.row().phase, 'unknown');
    assert.equal(panel.row().manual, false);
    panel.confirm('verify', { ...flags, uuid: sibling.uuid });
    await drain();
    assert.equal(lab.rows().length, 1);
    original.password = item.password;
    await panel.refresh();
    assert.equal(panel.row().manual, true);
    original.version = 'changed';
    panel.confirm('verify', flags);
    await drain();
    assert.equal(lab.rows().length, 1);
    await panel.refresh();
    panel.confirm('verify', flags);
    await drain();
    assert.equal(lab.rows().length, 0);
    assert.equal(lab.writes.length, 1);
});

test('AC-030 • retry only the original UUID after explicit failure and two new checks; never trust a sibling read', async () => {
    const lab = await boot();
    const item = fresh({ kind: 'change' });
    const original = hostEntry(item);
    const sibling = hostEntry(item);
    lab.entries = [ sibling, original ];
    await lab.submit(item);
    const panel = await lab.open();
    panel.confirm('update', { uuid: original.uuid });
    await drain();
    assert.equal(lab.writes.length, 1);
    lab.writes[0].reply.resolve('failed');
    await drain();
    const flags = { uuid: original.uuid, resolved: true, notWritten: true };
    for (const patch of [ { uuid: sibling.uuid }, { resolved: false }, { notWritten: false } ]) {
        await panel.refresh();
        assert.equal(panel.row().phase, 'failed');
        panel.confirm('update', { ...flags, ...patch });
        await drain();
        assert.equal(lab.writes.length, 1);
    }
    await panel.refresh();
    panel.confirm('update', flags);
    await drain();
    assert.equal(lab.writes.length, 2);
    assert.ok(lab.writes.every(write => write.uuid === original.uuid && write.bound));
    sibling.password = item.password;
    lab.writes[1].reply.resolve('success');
    await drain();
    await panel.refresh();
    assert.equal(panel.row().phase, 'unknown');
    panel.confirm('update', flags);
    await drain();
    assert.equal(lab.writes.length, 2);
    original.password = item.password;
    await panel.refresh();
    assert.equal(lab.rows().length, 0);
});

test('AC-030 • cancel, reject, lose focus or lock before dispatch; stale callbacks and cross-window races cannot write', async () => {
    for (const cause of [ 'clear', 'reject', 'lock', 'close', 'unfocused', 'refresh', 'expire' ]) {
        const lab = await boot();
        const item = fresh();
        const entry = hostEntry(item);
        lab.entries = [ entry ];
        await lab.submit(item);
        const panel = await lab.open();
        const second = await lab.open(2);
        if (cause === 'unfocused' || cause === 'refresh') lab.holdRead = Promise.withResolvers();
        else lab.holdIntent = Promise.withResolvers();
        panel.confirm('update', { uuid: entry.uuid });
        await drain();
        if (lab.holdIntent) assert.equal(lab.rows()[0].phase, 'intent', cause);
        if (cause === 'clear') second.post('clear', { token: second.view().clearToken, checked: true });
        if (cause === 'reject') lab.verdict(item, 'rejected').catch(() => assert.fail('rejection failed'));
        if (cause === 'lock') { lab.association.status = 'locked'; lab.invalidate(); }
        if (cause === 'close') panel.close();
        if (cause === 'unfocused') lab.unfocused = true;
        if (cause === 'refresh') panel.post('refresh');
        if (cause === 'expire') lab.now += 600000;
        await drain();
        (lab.holdIntent || lab.holdRead).resolve();
        await drain();
        assert.equal(lab.writes.length, 0, cause);
        assert.equal(lab.rows().length, [ 'clear', 'reject', 'expire' ].includes(cause) ? 0 : 1, cause);
    }
});

test('AC-030 • quota loss after a physical send leaves an unreplayable intent, even before restart', async () => {
    const lab = await boot();
    const item = fresh();
    await lab.submit(item);
    const panel = await lab.open();
    lab.dropWaiting = true;
    panel.confirm('add');
    await drain();
    assert.equal(lab.writes.length, 1);
    assert.equal(lab.rows()[0].phase, 'intent');
    lab.dropWaiting = false;
    await panel.refresh();
    await panel.refresh();
    assert.equal(panel.row().phase, 'unknown');
    panel.confirm('add', { resolved: true, notWritten: true });
    await drain();
    assert.equal(lab.writes.length, 1);
    assert.equal(lab.rows().length, 1);
});

test('AC-021/023 • the original document may vanish before shown; a fresh exact match is still eliminated', async () => {
    for (const scenario of [ 'same', 'similar', 'incomplete' ]) {
        const lab = await boot();
        lab.online();
        const item = fresh();
        lab.holdRead = Promise.withResolvers();
        lab.incomplete = scenario === 'incomplete';
        lab.entries.push(hostEntry(item, { password: scenario === 'similar' ? crypto.randomUUID() : item.password }));
        const result = await lab.submit(item);
        assert.equal(result.accepted, true);
        assert.equal(lab.queries, 1);
        lab.closeTab(7);
        await drain();
        assert.equal(lab.rows()[0].route, 'pending');
        lab.holdRead.resolve();
        await drain();
        assert.equal(lab.rows().length, scenario === 'same' ? 0 : 1, scenario);
        assert.equal((await lab.choice(item, 'add')).ok, false);
        assert.equal(lab.writes.length, 0);
    }
});

test('AC-021/041 • a positive receipt after show keeps the one original confirmation; a contradiction revokes it', async () => {
    for (const status of [ 'success', 'conflict', 'challenge', 'rejected' ]) {
        const lab = await boot();
        lab.online();
        const item = fresh();
        await lab.submit(item);
        assert.ok((await lab.choice(item, 'shown')).ok);
        await lab.verdict(item, status);
        assert.equal((await lab.choice(item, 'add')).ok, status === 'success');
        assert.equal(lab.writes.length, Number(status === 'success'));
        if (status === 'rejected') assert.equal(lab.rows().length, 0);
        else assert.equal(lab.rows()[0].route, 'pending');
    }
});

test('AC-019 • live step timer removes its wakeup and does not let a new password borrow a stale account', async () => {
    const lab = await boot();
    await lab.message('pending_step', { username: crypto.randomUUID() });
    lab.now += 120000;
    const timer = Array.from(lab.timers).find(([, at]) => at === lab.now);
    assert.ok(timer);
    timer[0]();
    await drain();
    assert.equal(lab.steps().length, 0);
    assert.equal(lab.alarms.size, 0);
    await lab.submit(fresh({ username: '' }));
    assert.ok(!lab.rows()[0].username);
});

test('AC-021/030 • explicit banner discard during intent persistence overrides handoff without a physical write', async () => {
    const lab = await boot();
    lab.online();
    const item = fresh();
    await lab.submit(item);
    assert.ok((await lab.choice(item, 'shown')).ok);
    lab.holdIntent = Promise.withResolvers();
    const add = lab.choice(item, 'add');
    await drain();
    assert.equal(lab.rows()[0].phase, 'intent');
    const discard = lab.choice(item, 'discard');
    await drain();
    lab.holdIntent.resolve();
    assert.equal((await add).ok, false);
    assert.equal((await discard).ok, true);
    assert.equal(lab.rows().length, 0);
    assert.equal(lab.writes.length, 0);
});

test('AC-019 • rejecting a step or ambiguity marker cannot make the previous account usable again', async () => {
    for (const first of [ false, true ]) {
        const lab = await boot();
        const previous = crypto.randomUUID();
        const rejected = crypto.randomUUID();
        if (first) await lab.message('pending_step', { username: previous });
        lab.refuse = 'registration-steps.regular';
        const reply = await lab.message('pending_step', { username: rejected });
        assert.equal(reply.accepted, false);
        assert.equal(lab.store['registration-error.regular'], true);
        assert.ok(![ previous, rejected ].some(value => JSON.stringify(lab.store).includes(value)));
        assert.equal(lab.steps().length, 0);
        assert.equal(lab.alarms.size, 0);
        lab.refuse = null;
        await lab.submit(fresh({ username: '' }));
        assert.ok(!lab.rows()[0].username);
    }
});

test('AC-028 • manual metadata verification requires the explicitly reviewed UUID even for a single M2 target', async () => {
    const lab = await boot();
    const item = fresh();
    lab.incomplete = true;
    lab.entries = [ hostEntry(item, { password: item.password }) ];
    await lab.submit(item);
    const panel = await lab.open();
    assert.equal(panel.row().manual, true);
    panel.confirm('verify');
    await drain();
    assert.equal(lab.rows().length, 1);
    await panel.refresh();
    panel.confirm('verify', { uuid: lab.entries[0].uuid });
    await drain();
    assert.equal(lab.rows().length, 0);
    assert.equal(lab.writes.length, 0);
});

const embedder = 'https://outer.kpxc.test';
const child = { ...sender, frameId: 3, documentId: 'embedded', tab: { ...sender.tab, url: embedder + '/start' } };
const grantFrame = () => ({ url: embedder + '/*', allowIframes: true, ignore: 'ignoreNothing' });
const ignored = result => result?.ignored === true && Object.keys(result).length === 1;
const policy = (result, automatic) => result?.manual === true && result.automatic === automatic &&
    Object.keys(result).length === 2;

test('B-01 • an authorized frame with automation off can still save manually without preparing a channel', async () => {
    for (const disabled of [ 'global', 'outer', 'inner' ]) {
        const lab = await boot();
        const grant = grantFrame();
        lab.settings.sitePreferences = [ grant ];
        if (disabled === 'global') lab.settings.showLoginNotifications = false;
        if (disabled === 'outer') grant.ignore = 'ignoreNormal';
        if (disabled === 'inner') lab.settings.sitePreferences.push({ url: origin + '/*', ignore: 'ignoreNormal' });
        assert.ok(ignored(await lab.message('pending_prepare', undefined, child)), disabled);
        assert.ok(policy(await lab.message('pending_frame_policy', undefined, child), false), disabled);
        assert.ok(ignored(await lab.submit(fresh(), child)), disabled);
        const manual = fresh({ kind: 'manual' });
        const reply = await lab.submit(manual, child);
        assert.ok(reply.accepted && !reply.banner, disabled);
        assert.equal(lab.rows().length, 1);
        const [ item ] = lab.rows();
        assert.ok(item.topOrigin === embedder && item.origin === origin && item.password === manual.password &&
            item.attempts[0].frameId === child.frameId && item.attempts[0].kind === 'manual');
        assert.equal(lab.submitted.length + lab.focused.length + lab.writes.length, 0);
    }
});

test('B-01 • the policy is read-only, considers only the actual sender and waits for current settings', async () => {
    const initialized = Promise.withResolvers();
    const lab = await boot(undefined, initialized.promise);
    let replied = false;
    const early = lab.message('pending_frame_policy', undefined, child).then(result => {
        replied = true;
        return result;
    });
    await drain();
    assert.equal(replied, false);
    lab.settings.sitePreferences = [ grantFrame() ];
    initialized.resolve();
    assert.ok(policy(await early, true));

    await lab.submit(fresh(), sender);
    await lab.submit(fresh(), privateSender);
    lab.online();
    const effects = () => [ lab.storageCalls, lab.preparations, lab.statusChecks, lab.queries, lab.writes.length,
        lab.submitted.length, lab.focused.length, lab.panelStatuses.length, lab.hidden, lab.alarms.size, lab.timers.size ];
    const initial = effects();
    const snapshot = JSON.stringify(lab.store);
    const forged = { sender: privateSender, origin: embedder, frameId: 0, mode: 'incognito', allowIframes: false,
        automatic: false, manual: false, kind: 'manual' };
    assert.ok(policy(await lab.message('pending_frame_policy', forged, child), true));
    lab.settings.showLoginNotifications = false;
    assert.ok(policy(await lab.message('pending_frame_policy', { automatic: true }, child), false));
    assert.ok(policy(await lab.message('pending_frame_policy', undefined, sender), false));
    lab.settings.showLoginNotifications = true;
    assert.ok(policy(await lab.message('pending_frame_policy', undefined, sender), true));
    await drain();
    assert.deepEqual(effects(), initial);
    assert.ok(JSON.stringify(lab.store) === snapshot);

    // Positive control: the original top-level prepare still creates the
    // channel and an ordinary allowed submission still schedules a check.
    assert.equal(await lab.message('pending_prepare'), true);
    assert.equal(lab.preparations, 1);
    const before = lab.submitted.length;
    assert.ok((await lab.submit(fresh(), child)).accepted);
    await drain();
    assert.equal(lab.submitted.length, before + 1);
});

test('B-01 • stale, forged and unauthorized frames get only ignored, including the offscreen route', async () => {
    const lab = await boot();
    const forged = { ...child, manual: true, automatic: true, allowIframes: true, kind: 'manual' };
    const deny = async from => assert.ok(ignored(await lab.message('pending_frame_policy', forged, from)));
    const before = lab.storageCalls;
    await deny(child);
    for (const url of [ origin + '/*', embedder + '/*' ]) {
        lab.settings.sitePreferences = [ grantFrame(), { url, ignore: 'ignoreFull' } ];
        await deny(child);
    }
    lab.settings.sitePreferences = [ grantFrame() ];
    for (const patch of [ { id: 'foreign' }, { tab: undefined }, { frameId: 0 }, { frameId: -1 },
        { origin: embedder }, { documentId: '' }, { documentLifecycle: 'cached' },
        { documentLifecycle: 'prerender' }, { documentLifecycle: 'pending_deletion' },
        { tab: { ...child.tab, incognito: undefined } }, { tab: { ...child.tab, url: embedder + '.invalid/' } } ]) {
        await deny({ ...child, ...patch });
    }
    const relay = { id: extension, url: base + '/offscreen/offscreen.html', documentId: 'relay' };
    assert.ok(ignored(await lab.message('pending_relay', { action: 'pending_frame_policy', sender: child }, relay)));
    await drain();
    assert.equal(lab.storageCalls, before);
    assert.equal(lab.preparations + lab.statusChecks + lab.queries + lab.writes.length, 0);
    assert.equal(lab.submitted.length + lab.focused.length + lab.panelStatuses.length, 0);
});

test('B-01 • policy never grants future access after a preference change or document replacement', async () => {
    const lab = await boot();
    const permission = grantFrame();
    lab.settings.sitePreferences = [ permission ];
    assert.ok(policy(await lab.message('pending_frame_policy', undefined, child), true));
    permission.allowIframes = false;
    const manual = fresh({ kind: 'manual' });
    assert.ok(ignored(await lab.submit(manual, child)));
    assert.ok(ignored(await lab.submit(fresh(), child)));
    assert.ok(ignored(await lab.message('pending_error', { kind: 'manual' }, child)));
    permission.allowIframes = true;
    permission.ignore = 'ignoreNormal';
    assert.ok(policy(await lab.message('pending_frame_policy', undefined, child), false));
    assert.ok(ignored(await lab.submit(manual, { ...child, documentLifecycle: 'cached' })));
    permission.ignore = 'ignoreFull';
    assert.ok(ignored(await lab.submit(manual, child)));
    assert.equal(lab.rows().length + lab.rows('incognito').length, 0);
    assert.equal(lab.store['registration-error.regular'], false);
    assert.equal(lab.preparations + lab.statusChecks + lab.queries + lab.writes.length, 0);
});
