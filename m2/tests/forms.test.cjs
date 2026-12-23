'use strict';

// Deterministic dispatch, ordering and privacy checks. The companion
// m2/forms.cjs drives the packaged extension with actual browser events.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, webcrypto } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const code = file => readFileSync(join(__dirname, '../../keepassxc-browser', file + '.js'), 'utf8');
const scripts = [ 'common/global', 'content/form', 'content/keepassxc-browser' ].map(code).join('\n');
const tick = () => new Promise(resolve => setImmediate(resolve));
const account = () => ({ name: 'account', autocomplete: 'username' });
const password = (name, autocomplete) => ({ type: 'password', name, autocomplete });
const current = () => password('currentPassword', 'current-password');
const fresh = () => password('newPassword', 'new-password');
const confirm = () => password('confirmPassword', 'new-password');
const site = 'https://accounts.kpxc.test';
const transaction = () => randomUUID().replaceAll('-', '');

class Element {
    constructor(args = {}) {
        Object.assign(this, { isConnected: true, offsetWidth: 160, offsetHeight: 24, form: null,
            type: 'text', name: '', id: '', autocomplete: '', labels: [] }, args);
    }
    checkVisibility() { return !this.hidden; }
    matches(selector) { return selector === ':invalid' ? !!this.invalid : !!this.disabled; }
    getAttribute(name) { return this[name] || null; }
    hasAttribute(name) { return name in this; }
    getRootNode() { return this.ownerDocument; }
    closest(selector) {
        if (selector.startsWith('form,')) return this.group || this.form;
        return null;
    }
}
class HTMLInputElement extends Element {}
class HTMLButtonElement extends Element {}
class HTMLIFrameElement extends Element {}
class HTMLFormElement extends Element {
    querySelectorAll() { return this.elements; }
    querySelector() { return this.elements[0]; }
}
class PerformanceResourceTiming {
    constructor(url, result, options = {}) {
        const verdicts = Array.isArray(result) ? result : [ result ];
        Object.assign(this, {
            entryType: 'resource', name: url, startTime: 21, responseEnd: 22,
            workerStart: 0, redirectStart: 0, redirectEnd: 0, transferSize: 312,
            initiatorType: 'fetch', responseStatus: 200,
            serverTiming: [
                { name: 'auth-transaction', description: url.split('/')[4] },
                ...verdicts.map(description => ({ name: 'auth-status', description }))
            ]
        }, options);
    }
}

async function page({ origin = 'https://forms.test', settings = {}, pause = false, port = false,
    banner = false, transport, frame } = {}) {
    const actions = [];
    const events = {};
    const warnings = [];
    const timers = new Set();
    const channels = [];
    let receive;
    let resourceObserver;
    let release;
    const document = {
        addEventListener() {},
        readyState: 'loading',
        querySelector: () => port ? {} : null,
        hasFocus: () => true
    };
    const location = new URL(origin + '/session');
    const browser = {
        runtime: {
            id: 'fixture',
            onMessage: { addListener(fn) { receive = fn; } },
            sendMessage({ action, args }) {
                actions.push({ action, args: structuredClone(args) });
                if (transport) return transport({ action, args });
                if (action === 'pending_prepare') return true;
                if (action === 'pending_submit') {
                    if (pause) return new Promise(resolve => { release = resolve; });
                    return { accepted: true, banner };
                }
                if (action === 'pending_step') return { accepted: true };
            }
        }
    };
    if (port) {
        browser.runtime.connect = ({ name }) => {
            const channel = {
                name, sent: [], postMessage(message) { this.sent.push(structuredClone(message)); },
                onDisconnect: { addListener(fn) { channel.disconnect = fn; } },
                onMessage: { addListener(fn) { channel.reply = fn; } }
            };
            channels.push(channel);
            return channel;
        };
    }
    const env = {
        document, location, origin, browser, URL, crypto: webcrypto, Event: { NONE: 0 },
        Element, HTMLInputElement, HTMLButtonElement, HTMLIFrameElement, HTMLFormElement, PerformanceResourceTiming,
        PerformanceObserver: class {
            constructor(callback) { this.callback = callback; }
            observe() { resourceObserver = this.callback; }
            disconnect() { resourceObserver = undefined; }
        },
        performance: { now: () => 20, getEntriesByName: () => [] },
        setTimeout(fn) { timers.add(fn); return fn; },
        clearTimeout(fn) { timers.delete(fn); },
        addEventListener(name, listener) { events[name] = listener; },
        logDebug() {},
        DatabaseState: { LOCKED: 1, DISCONNECTED: 0 },
        kpxcBanner: {
            offerRegistration() { actions.push({ action: 'prompt' }); },
            closeRegistration() {}
        },
        kpxcUI: {
            createNotification(_type, text) { warnings.push(text); }
        }
    };
    env.window = env.self = env.top = env;
    if (frame) {
        if (frame.sandbox) env.origin = 'null';
        env.top = { get location() {
            if (env.origin !== frame.topOrigin) throw Error('Cross-origin frame');
            return new URL(frame.topOrigin + '/session');
        } };
    }
    const { api, app } = vm.runInNewContext(scripts + '\n({api:kpxcForm, app:kpxc})', env);
    app.settings = { showLoginNotifications: true, sitePreferences: [], ...settings };
    await api.listenForRegistrations();
    await tick();

    function form(specs, title = 'Log in', options = {}) {
        const { standalone, intent = 'login', token = transaction(), type = standalone ? 'button' : 'submit' } = options;
        const root = standalone ? new Element() : new HTMLFormElement();
        Object.assign(root, { method: 'post', action: origin + '/session/' + token + '/' + intent, ownerDocument: document });
        const attrs = { form: standalone ? null : root, group: standalone ? root : null,
            ownerDocument: document, parentElement: root, parentNode: root };
        const fields = specs.map(spec => new HTMLInputElement({ value: randomUUID(), ...attrs, ...spec }));
        const button = new HTMLButtonElement({ ...attrs, textContent: title, type });
        root.elements = [ ...fields, button ];
        root.querySelectorAll = () => root.elements;
        return { root, button, fields };
    }

    function fire(type, target, args = {}) {
        const event = { isTrusted: true, type, target, eventPhase: 0, button: 0, composedPath: () => [ target ], ...args };
        events[type](event);
        return event;
    }

    function submit(form) {
        fire('click', form.button);
        if (form.button.type === 'submit') fire('submit', form.root, { submitter: form.button });
    }

    return {
        actions, events, document, form, fire, submit, api, app, warnings, channels, env,
        names: () => actions.map(item => item.action),
        sent: () => actions.filter(item => item.action === 'pending_submit').map(item => item.args),
        results: () => actions.filter(item => item.action === 'pending_result').map(item => item.args),
        menu: (source = 'contextmenu', sender = { id: 'fixture' }) =>
            receive({ action: 'save_credentials', args: { source } }, sender),
        resolve: result => release(result),
        signal(url, result, opts) {
            const entry = new PerformanceResourceTiming(url, result, opts);
            resourceObserver?.({ getEntries: () => [ entry ] });
        }
    };
}

function verify(actual, kind, expected, username = '') {
    assert.ok(actual && actual.username === username && actual.password === expected);
    assert.equal(actual.kind, kind);
    assert.deepEqual(Object.keys(actual).sort(), [ 'formId', 'id', 'kind', 'password', 'username' ]);
    const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
    assert.ok(uuid.test(actual.id) && uuid.test(actual.formId));
    assert.ok(new Set([ actual.formId, actual.id, expected, username ]).size === 4);
}

const outer = 'https://outer.kpxc.test';
const allowFrame = { url: outer + '/*', allowIframes: true, ignore: 'ignoreNothing' };
const ignore = (origin, level = 'ignoreNormal') => ({ url: origin + '/session', ignore: level, allowIframes: false });

// Exercise content -> event router -> submissionContext -> pendingController
// -> pendingState. Only Chrome APIs, the session writer and native host are
// doubles. Make the upstream fill cache disagree with the sender policy.
async function linkedFrame({ preferences = [ allowFrame ], show = true, topOrigin = outer,
    cache = false, sandbox = false, policy } = {}) {
    const listener = { addListener() {} };
    const chrome = {
        runtime: { id: 'fixture', getURL: path => 'chrome-extension://fixture/' + path, onConnect: listener },
        tabs: { onRemoved: listener }, webNavigation: { onCommitted: listener }
    };
    const settings = { showLoginNotifications: show, sitePreferences: structuredClone(preferences) };
    const sender = { id: 'fixture', tab: { id: 4, incognito: false, windowId: 9, url: topOrigin + '/session' },
        frameId: 8, url: site + '/session', origin: sandbox ? 'null' : site, documentId: randomUUID(), documentLifecycle: 'active' };
    const state = { items: [], commits: 0, warnings: 0, focus: 0, submitted: 0, prepared: 0 };
    const pendingSession = {
        start() {},
        async execute(mode, run) {
            assert.equal(mode, 'regular');
            return run(state.items, async next => {
                state.items = structuredClone(next);
                state.commits++;
            });
        },
        mark() { state.warnings++; },
        focus() { state.focus++; },
        submitted() { state.submitted++; }
    };
    const dispatch = vm.runInNewContext([
        ...[ 'common/global', 'background/submissionContext', 'background/pendingState',
            'background/pendingController', 'background/event' ].map(code),
        'pendingController.start(Promise.resolve());', 'kpxcEvent.onMessage'
    ].join('\n'), {
        URL, chrome, pendingSession, pendingHost: { onChange() {} }, keepass: { isConnected: false },
        page: { settings }, credentials: {}, browserAction: {}, tabs: {}, ensureOffscreen() { state.prepared++; }
    });
    const transport = message => {
        if (message.action === 'is_iframe_allowed') return cache;
        if (message.action === 'iframe_detected') return;
        if (message.action === 'pending_frame_policy' && policy) return policy();
        return dispatch(structuredClone(message), sender);
    };
    const p = await page({ origin: site, frame: { topOrigin, sandbox }, port: true,
        settings: structuredClone(settings), transport });
    return { p, state, sender, settings };
}

function watchedLogin(p) {
    const form = p.form([ account(), current() ]);
    const [ username, password ] = form.fields.map(field => field.value);
    let reads = 0;
    for (const field of form.fields) {
        const value = field.value;
        Object.defineProperty(field, 'value', { get() { reads++; return value; } });
    }
    const field = form.fields[1];
    p.document.activeElement = field;
    p.fire('pointerdown', field);
    p.fire('focusin', field);
    p.submit(form);
    return { reads: () => reads, field, username, password };
}

async function checkFrameManual(options, allowed) {
    const { p, state, sender } = await linkedFrame(options);
    const step = p.form([ account() ], 'Next');
    Object.defineProperty(step.fields[0], 'value', {
        get() { throw Error('Disabled step must not read the account'); }
    });
    p.submit(step);
    for (const [ index, source ] of [ 'contextmenu', 'shortcut' ].entries()) {
        const watched = watchedLogin(p);
        if (source === 'contextmenu') p.fire('contextmenu', watched.field);
        assert.equal(watched.reads(), 0, 'disabled automation and right click must not read inputs');
        await p.menu(source);
        await tick();
        const count = allowed ? index + 1 : 0;
        assert.equal(state.items.length, count, source + ' must follow the sender policy');
        assert.equal(state.commits, count);
        assert.equal(p.sent().length, count);
        if (allowed) {
            const item = state.items[index];
            assert.ok(watched.reads() > 0);
            assert.ok(item.username === watched.username && item.password === watched.password);
            assert.equal(item.route, 'pending');
            assert.equal(item.origin, site);
            assert.equal(item.topOrigin, new URL(sender.tab.url).origin);
            assert.equal(item.attempts.length, 1);
            const attempt = item.attempts[0];
            assert.equal(attempt.kind, 'manual');
            assert.equal(attempt.topOrigin, item.topOrigin);
            assert.equal(attempt.frameId, sender.frameId);
            assert.equal(attempt.documentId, sender.documentId);
        } else {
            assert.equal(watched.reads(), 0);
        }
    }
    const policies = p.actions.filter(message => message.action === 'pending_frame_policy');
    assert.equal(policies.length, options.sandbox ? 0 : 1);
    assert.ok(policies.every(message => message.args === undefined));
    assert.deepEqual(p.names().filter(name => name !== 'pending_frame_policy'),
        allowed ? [ 'pending_submit', 'pending_submit' ] : []);
    assert.equal(state.prepared + state.focus + state.submitted + state.warnings + p.channels.length + p.warnings.length, 0);
}

test('B-01 • early authorized cross-origin child keeps both manual routes with global automation off', async () => {
    await checkFrameManual({ show: false, cache: false }, true);
    await checkFrameManual({ show: false, cache: true }, true);
    await checkFrameManual({ show: false, topOrigin: site, preferences: [] }, true);
});

test('B-01 • merged or overlapping top and child ignoreNormal rules preserve manual-only selection', async () => {
    for (const preferences of [
        [ { ...allowFrame, ignore: 'ignoreNormal' } ],
        [ allowFrame, ignore(outer) ],
        [ ignore(outer), allowFrame ],
        [ allowFrame, ignore(site) ],
        [ allowFrame, ignore(site), ignore(outer) ]
    ]) {
        for (const cache of [ false, true ]) await checkFrameManual({ preferences, cache }, true);
    }
});

test('B-01 • stale positive fill cache cannot authorize full-ignore, ungranted or opaque frames', async () => {
    for (const options of [
        { preferences: [ allowFrame, ignore(outer, 'ignoreFull') ] },
        { preferences: [ allowFrame, ignore(site, 'ignoreFull') ] },
        { preferences: [] },
        { preferences: [ { ...allowFrame, url: site + '/*' } ] },
        { sandbox: true }
    ]) await checkFrameManual({ ...options, cache: true }, false);
});

test('B-01 • missing or malformed policy and worker errors deny both routes despite a positive fill cache', async () => {
    for (const response of [ undefined, null, true, { manual: true }, { manual: false, automatic: true },
        { manual: true, automatic: 1 }, { manual: true, automatic: true, ignored: true },
        { manual: 'true', automatic: false }, { ignored: true } ]) {
        await checkFrameManual({ cache: true, policy: () => response }, false);
    }
    await checkFrameManual({ cache: true, policy: async () => { throw Error('Worker unavailable'); } }, false);
});

test('B-01 • a worker policy response cannot authorize a handoff after revocation', async () => {
    const { p, settings, state } = await linkedFrame({ show: false });
    const { field } = watchedLogin(p);
    p.fire('contextmenu', field);
    settings.sitePreferences = [ allowFrame, ignore(outer, 'ignoreFull') ];
    await p.menu();
    await tick();
    assert.equal(p.sent().length, 1);
    assert.equal(state.commits + state.items.length + state.warnings + p.warnings.length, 0);
});

test('B-01 • authorized same- and cross-origin frames retain focus, automatic submit and source identity', async () => {
    for (const topOrigin of [ site, outer ]) {
        const same = topOrigin === site;
        const { p, state, sender } = await linkedFrame({ topOrigin, preferences: same ? [] : [ allowFrame ] });
        const watched = watchedLogin(p);
        assert.equal(p.sent().length, 1, 'submit must synchronously snapshot the live form');
        await tick();
        assert.equal(state.commits, 1);
        assert.equal(state.items[0].origin, site);
        assert.equal(state.items[0].topOrigin, topOrigin);
        assert.equal(state.items[0].attempts[0].kind, 'login');
        assert.equal(state.items[0].attempts[0].frameId, sender.frameId);
        assert.ok(state.items[0].password === watched.password && state.items[0].username === watched.username);
        assert.equal(state.focus, 1);
        assert.equal(state.submitted, 1);
        assert.equal(state.prepared, Number(same));
        assert.equal(p.channels.length, Number(same));
        assert.ok(!p.names().includes('is_iframe_allowed') && !p.names().includes('iframe_detected'));
    }
});

test('AC-019/021 • four flows capture only the target synchronously, before page reset', async () => {
    const p = await page({ pause: true });
    const cases = [
        [ 'register', [ account(), fresh(), confirm() ], 'Create account', 1, 2 ],
        [ 'login', [ account(), current(), password('otp', 'one-time-code') ], 'Log in', 1 ],
        [ 'change', [ account(), confirm(), current(), fresh() ], 'Change password', 3, 1 ],
        [ 'change', [ account(), fresh(), current() ], 'Update password', 1 ],
        [ 'reset', [ account(), confirm(), fresh() ], 'Reset password', 2, 1 ],
        [ 'reset', [ account(), fresh() ], '重置密码', 1 ]
    ];
    for (const [ kind, roles, title, target, repeated ] of cases) {
        const form = p.form(roles, title, { intent: kind });
        const expected = form.fields[target].value;
        const username = form.fields[0].value;
        if (repeated) form.fields[repeated].value = expected;
        if (kind === 'change') {
            Object.defineProperty(form.fields[roles.findIndex(x => x.name === 'currentPassword')], 'value', {
                get() { throw Error('The old password must never be read'); }
            });
        }
        const count = p.sent().length;
        p.submit(form);
        form.fields[target].value = '';
        form.fields[0].value = '';
        assert.equal(p.sent().length, count + 1);
        verify(p.sent().at(-1), kind, expected, username);
        p.resolve({ accepted: true, banner: false });
        await tick();
    }
    assert.equal(new Set(p.sent().map(op => op.id)).size, cases.length);
    assert.deepEqual(p.names(), cases.map(() => 'pending_submit'));
});

test('AC-019 • split login, password-only SPA and non-native control never borrow a cached username', async () => {
    const p = await page();
    p.app.credentials = [ { login: randomUUID(), password: randomUUID() } ];
    const first = p.form([ account() ], 'Next');
    p.submit(first);
    assert.deepEqual(p.names(), [ 'pending_step' ]);
    assert.deepEqual(Object.keys(p.actions[0].args), [ 'username' ]);
    assert.ok(p.actions[0].args.username === first.fields[0].value);
    const second = p.form([ current() ], '登录', { standalone: true });
    p.submit(second);
    verify(p.sent()[0], 'login', second.fields[0].value);
    const third = p.form([ account(), password('password') ], 'Sign in', { type: 'button' });
    p.submit(third);
    p.fire('submit', third.root, { submitter: null });
    verify(p.sent()[1], 'login', third.fields[1].value, third.fields[0].value);
    assert.equal(p.sent().length, 2);
    p.submit(p.form([ account() ], 'Subscribe', { intent: 'newsletter' }));
    p.submit(p.form([ current() ], 'Show password', { standalone: true }));
    p.submit(p.form([ current() ], 'Another action', { standalone: true }));
    assert.deepEqual(p.names(), [ 'pending_step', 'pending_submit', 'pending_submit' ]);
});

test('AC-019 • no capture from a different form, untrusted input, canceled click or scripted requestSubmit', async () => {
    const p = await page();
    const a = p.form([ account(), current() ]);
    const b = p.form([ current() ]);
    p.fire('input', a.fields[1]);
    p.fire('click', a.button, { isTrusted: false });
    p.fire('submit', a.root, { submitter: a.button });
    p.fire('click', a.button, { defaultPrevented: true });
    p.fire('submit', a.root, { submitter: a.button });
    p.fire('click', a.button, { eventPhase: 2 });
    p.fire('submit', a.root, { submitter: a.button });
    p.fire('click', a.button);
    p.fire('submit', b.root, { submitter: b.button });
    p.fire('submit', a.root, { submitter: a.button, isTrusted: false });
    assert.deepEqual(p.names(), []);
    p.fire('keydown', b.fields[0], { key: 'Enter' });
    p.fire('submit', b.root, { submitter: null });
    p.fire('submit', b.root, { submitter: null });
    verify(p.sent()[0], 'login', b.fields[0].value);
    assert.deepEqual(p.names(), [ 'pending_submit' ]);
});

test('AC-019 • OTP, payment, hidden, contradictory, ambiguous and mismatched inputs never become candidates', async () => {
    const p = await page();
    for (const spec of [
        password('otp', 'one-time-code'), password('pin'), password('payPassword'), password('cvv2'),
        password('付款', 'cc-csc'), password('payment-code'), password('验证码'), password('银行卡密码'),
        { ...password('security'), inputMode: 'numeric' }, { ...current(), hidden: true }, { ...fresh(), disabled: true }
    ]) {
        const f = p.form([ spec ]);
        Object.defineProperty(f.fields[0], 'value', { get() { throw Error('Excluded input read'); } });
        p.submit(f);
    }
    assert.deepEqual(p.names(), []);
    p.submit(p.form([ account(), fresh(), confirm() ], 'Register', { intent: 'register' }));
    assert.match(p.warnings[0], /不一致/);
    for (const specs of [
        [ account(), current(), current() ], [ account(), account(), password('password') ],
        [ password('oldPassword') ], [ password('newPassword', 'current-password') ],
        [ password('one'), password('two') ], [ confirm() ]
    ]) {
        p.submit(p.form(specs));
    }
    assert.deepEqual(p.names(), Array(7).fill('pending_error'));
    assert.ok(p.actions.every(item => !item.args));
});

test('AC-019/020 • context menu pins the exact field, independent of lock, credentials and banner settings', async () => {
    const p = await page({ settings: { showLoginNotifications: false }, banner: true });
    p.app.databaseState = 1;
    const f = p.form([ password('password') ], 'Unrecognized', { standalone: true });
    p.submit(f);
    p.fire('contextmenu', f.fields[0]);
    assert.deepEqual(p.names(), []);
    await p.menu();
    verify(p.sent()[0], 'manual', f.fields[0].value);
    await tick();
    assert.deepEqual(p.names(), [ 'pending_submit', 'pending_banner' ]);
    assert.equal(p.actions[1].args.choice, 'defer');
    await p.menu();
    assert.deepEqual(p.names().slice(-1), [ 'pending_error' ]);
    assert.deepEqual(p.actions.at(-1).args, { kind: 'manual' });
    p.app.settings.showLoginNotifications = true;
    p.app.settings.sitePreferences = [ { url: p.env.origin + '/*', ignore: 'ignoreNormal' } ];
    p.fire('contextmenu', f.fields[0]);
    await p.menu();
    await tick();
    assert.equal(p.sent().length, 2);
    p.app.settings.sitePreferences[0].ignore = 'ignoreFull';
    const before = p.actions.length;
    p.fire('contextmenu', f.fields[0]);
    await p.menu();
    p.submit(f);
    assert.equal(p.actions.length, before);
    assert.equal(p.warnings.length, 1);
});

test('AC-019 • stale, removed, edited and wrong-role menu targets cannot use a replacement input', async () => {
    const p = await page();
    const f = p.form([ account(), password('oldPassword'), fresh(), confirm(), password('otp') ], 'Change password', { intent: 'change' });
    f.fields[3].value = f.fields[2].value;
    p.document.activeElement = f.fields[2];
    for (const index of [ 0, 1, 3, 4 ]) {
        p.fire('contextmenu', f.fields[index]);
        await p.menu();
    }
    p.fire('contextmenu', f.fields[2]);
    p.fire('input', f.fields[2]);
    await p.menu();
    p.fire('contextmenu', f.fields[2]);
    f.fields[2].isConnected = false;
    await p.menu();
    f.fields[2].isConnected = true;
    p.fire('contextmenu', f.fields[2], { isTrusted: false });
    await p.menu();
    await p.menu('shortcut', { id: 'foreign' });
    await p.menu('shortcut', { id: 'fixture', tab: {} });
    assert.deepEqual(p.names(), Array(7).fill('pending_error'));
    assert.equal(p.warnings.length, 7);
    p.fire('contextmenu', f.fields[2]);
    await p.menu();
    verify(p.sent()[0], 'manual', f.fields[2].value, f.fields[0].value);
    await p.menu('shortcut');
    assert.equal(p.sent().length, 2);
    p.document.hasFocus = () => false;
    await p.menu('shortcut');
    assert.equal(p.sent().length, 2);
});

test('AC-020 • trusted pointer and Tab focus query status only, never submit, write or unlock', async () => {
    const p = await page();
    const { fields: [ name, field, otp ] } = p.form([ account(), current(), password('otp') ]);
    p.fire('focusin', field);
    p.fire('pointerdown', field, { isTrusted: false });
    p.fire('focusin', field);
    p.fire('pointerdown', otp);
    p.fire('focusin', otp);
    assert.deepEqual(p.names(), []);
    p.fire('pointerdown', field);
    p.fire('focusin', field);
    p.fire('keydown', name, { key: 'Tab' });
    p.fire('focusin', field);
    assert.deepEqual(p.names(), [ 'pending_focus', 'pending_focus' ]);
    assert.ok(p.actions.every(message => !message.args));
});

test('AC-019/020 • prebound offscreen port relays each step and submit once, path changes require a fresh sender', async () => {
    const p = await page({ port: true });
    const channel = p.channels[0];
    assert.equal(channel.name, 'registration-document');
    channel.reply({ ready: true });
    const first = p.form([ account() ], 'Next');
    const second = p.form([ current() ]);
    p.submit(first);
    p.submit(second);
    assert.deepEqual(p.names(), [ 'pending_prepare' ]);
    assert.deepEqual(channel.sent.map(e => e.action), [ 'pending_step', 'pending_submit' ]);
    assert.ok(channel.sent[0].args.username === first.fields[0].value);
    verify(channel.sent[1].args, 'login', second.fields[0].value);
    channel.reply({ id: channel.sent[1].args.id, reply: { accepted: true } });
    channel.reply({ id: channel.sent[1].args.id, reply: { accepted: false } });
    assert.equal(p.warnings.length, 0);
    p.env.location.pathname = '/other';
    p.submit(second);
    assert.equal(channel.sent.length, 2);
    assert.deepEqual(p.names(), [ 'pending_prepare', 'pending_submit' ]);
});

test('AC-022/023 • out-of-order server echoes bind to exact attempts with stable form IDs, never to the last password', async () => {
    const p = await page({ origin: site });
    const f = p.form([ account(), current() ]);
    const original = f.root.action;
    p.submit(f);
    f.root.action = site + '/session/' + transaction() + '/login';
    f.fields[1].value = randomUUID();
    p.submit(f);
    await tick();
    const [ first, second ] = p.sent();
    assert.ok(first.id !== second.id && first.formId === second.formId);
    assert.ok(!original.includes(first.id) && !original.includes(first.formId));
    p.signal(f.root.action, 'authenticated');
    p.signal(original, 'password-rejected');
    p.signal(original, 'authenticated');
    assert.deepEqual(p.results().map(r => r.result), [ 'success', 'rejected' ]);
    assert.ok(p.results()[0].id === second.id && p.results()[1].id === first.id);
    assert.ok(p.results().every(r => r.formId === first.formId &&
        Object.keys(r).sort().join() === 'formId,id,result'));
    const another = p.form([ account(), current() ]);
    p.submit(another);
    await tick();
    assert.ok(p.sent()[2].formId !== first.formId);
    p.signal(another.root.action, [ 'password-rejected', 'authenticated' ]);
    assert.equal(p.results()[2].result, 'conflict');
});

test('AC-022 • a receipt arriving before acceptance cannot act until commit and failed commits cannot signal', async () => {
    for (const accepted of [ true, false ]) {
        const p = await page({ origin: site, pause: true });
        const f = p.form([ current() ]);
        p.submit(f);
        p.signal(f.root.action, 'authenticated');
        assert.equal(p.results().length, 0);
        p.resolve({ accepted });
        await tick();
        assert.equal(p.results().length, Number(accepted));
        assert.equal(p.warnings.length, Number(!accepted));
    }
});

test('AC-022 • other origins, script events, stale metrics, old or ambiguous actions, redirects and status alone cannot decide', async () => {
    for (const origin of [ 'https://other.test', site + '.other.test', site + ':8443', 'http://accounts.kpxc.test' ]) {
        const p = await page({ origin });
        const f = p.form([ current() ]);
        p.submit(f);
        await tick();
        p.signal(f.root.action, 'authenticated');
        assert.equal(p.sent().length, 1);
        assert.equal(p.results().length, 0);
    }
    const p = await page({ origin: site });
    const f = p.form([ current() ]);
    p.submit(f);
    await tick();
    assert.ok(!('message' in p.events) && !('pending_result' in p.events));
    const url = f.root.action;
    for (const change of [
        { startTime: 1 }, { responseStatus: 401 }, { responseStatus: 403 }, { serverTiming: [] },
        { workerStart: 1 }, { transferSize: 0 }, { redirectEnd: 1 }, { initiatorType: 'img' },
        { name: url + '?stale' }, { name: url + '/redirected' }, { entryType: 'mark' },
        { serverTiming: [ { name: 'auth-status', description: 'password-rejected' } ] },
        { serverTiming: [ { name: 'auth-transaction', description: transaction() },
            { name: 'auth-status', description: 'password-rejected' } ] }
    ]) {
        p.signal(url, 'password-rejected', change);
    }
    assert.equal(p.results().length, 0);
    // A second submit using the same single-use action invalidates the
    // outstanding evidence binding instead of assigning it to newer values.
    p.submit(f);
    await tick();
    p.signal(url, 'password-rejected');
    assert.deepEqual(p.results().map(r => r.result), [ 'conflict' ]);
    assert.ok(p.results()[0].id === p.sent()[0].id);
    const stale = p.form([ current() ]);
    p.env.performance.getEntriesByName = () => [ {} ];
    p.submit(stale);
    await tick();
    p.signal(stale.root.action, 'authenticated');
    assert.equal(p.results().length, 1);
});

test('AC-022 • OTP rejection and account limitations preserve the candidate, challenge ends on page exit', async () => {
    for (const result of [ 'captcha-failed', 'account-restricted', 'timeout', 'otp-invalid' ]) {
        const p = await page({ origin: site });
        const f = p.form([ current() ]);
        p.submit(f);
        await tick();
        p.signal(f.root.action, result);
        assert.deepEqual(p.results().map(r => r.result), [ 'unconfirmed' ]);
    }
    for (const end of [ 'pagehide', 'password-rejected', 'authenticated' ]) {
        const p = await page({ origin: site });
        const f = p.form([ current() ]);
        p.submit(f);
        await tick();
        p.signal(f.root.action, 'second-factor-required');
        p.signal(f.root.action, 'password-rejected');
        const verifyUrl = f.root.action.replace(/login$/, 'verify');
        if (end === 'pagehide') {
            p.fire('pagehide', p.document);
        } else {
            p.signal(verifyUrl, end, { startTime: 23, responseEnd: 24 });
        }
        p.signal(verifyUrl, 'password-rejected', { startTime: 23, responseEnd: 24 });
        assert.deepEqual(p.results().map(r => r.result), [ 'challenge', end === 'authenticated' ? 'success' : 'unconfirmed' ]);
    }
});

test('AC-022 • manual and wrong-flow actions cannot authorize a verdict, change rejection is not a bad new password', async () => {
    const p = await page({ origin: site });
    const manual = p.form([ current() ]);
    p.fire('contextmenu', manual.fields[0]);
    await p.menu();
    const wrong = p.form([ current() ], 'Log in', { intent: 'register' });
    p.submit(wrong);
    const change = p.form([ current(), fresh() ], 'Change password', { intent: 'change' });
    p.submit(change);
    await tick();
    p.signal(manual.root.action, 'authenticated');
    p.signal(wrong.root.action, 'authenticated');
    p.signal(change.root.action, 'password-rejected');
    assert.deepEqual(p.results().map(r => r.result), [ 'unconfirmed' ]);
    assert.ok(p.results()[0].id === p.sent()[2].id);
});

test('AC-019 • real menu dispatcher targets the invoking tab and frame with no selection payload', async () => {
    const sent = [];
    const listeners = {};
    const capture = key => ({ addListener(fn) { listeners[key] = fn; } });
    const runtime = { onMessage: capture('message'), onInstalled: capture('install') };
    const browser = {
        runtime, webNavigation: { onCommitted: capture('navigation') },
        contextMenus: { onClicked: capture('menu') }, commands: { onCommand: capture('shortcut') },
        tabs: { async sendMessage(...args) { sent.push(args); } }
    };
    vm.runInNewContext(code('background/init'), {
        browser, chrome: browser, tr: key => key, kpxcEvent: { onMessage() {} }, tabs: { initListeners() {} },
        keepass: { keyRingReady: new Promise(() => {}) }, pendingController: { start() {} },
        getCurrentTab() { throw Error('Active-tab fallback forbidden'); }
    });
    const item = { menuItemId: 'save_credentials', frameId: 8, editable: true };
    const tab = { id: 22 };
    await listeners.menu(item, tab);
    await listeners.menu({ ...item, editable: false }, tab);
    await listeners.menu({ ...item, frameId: undefined, frameUrl: site }, tab);
    await listeners.shortcut('save_credentials', tab);
    await listeners.shortcut('save_credentials');
    assert.deepEqual(structuredClone(sent), [
        [ 22, { action: 'save_credentials', args: { source: 'contextmenu' } }, { frameId: 8 } ],
        [ 22, { action: 'save_credentials', args: { source: 'shortcut' } } ]
    ]);
});

test('AC-019 • real offscreen worker pins the document, strips URL secrets, forwards step and submit once', async () => {
    const sent = [];
    const callbacks = {};
    const capture = key => ({ addListener(fn) { callbacks[key] = fn; } });
    const chrome = { runtime: {
        id: 'fixture', onMessage: capture('offscreen'), onConnect: capture('connect'),
        async sendMessage(msg) { sent.push(msg); return { accepted: true }; }
    } };
    class Worker {
        postMessage(data) {
            const self = { postMessage: value => this.onmessage({ data: value }) };
            vm.runInNewContext(code('offscreen/dispatch'), { URL, self });
            self.onmessage({ data });
        }
        terminate() {}
    }
    vm.runInNewContext(code('offscreen/offscreen'), { chrome, Worker });
    const replies = [];
    const sender = { id: 'fixture', documentId: 'doc', frameId: 4, documentLifecycle: 'active',
        origin: site, url: site + '/form?skip#skip', tab: { id: 3, windowId: 2, incognito: true, url: 'https://outer.test/login?skip' } };
    callbacks.connect({ name: 'registration-document', sender, onMessage: capture('request'),
        onDisconnect: capture('disconnect'), postMessage: msg => replies.push(msg) });
    assert.equal(replies.shift().ready, true);
    const args = { id: randomUUID(), formId: randomUUID(), kind: 'login', username: '', password: randomUUID() };
    callbacks.request({ action: 'pending_step', args: { username: randomUUID() } });
    callbacks.request({ action: 'pending_submit', args });
    callbacks.request({ action: 'pending_result', args: { result: 'success' } });
    callbacks.request({ action: 'pending_banner', args: { choice: 'add' } });
    await tick();
    assert.deepEqual(sent.map(req => req.args.action), [ 'pending_step', 'pending_submit' ]);
    assert.ok(sent.every(req => req.action === 'pending_relay' && req.args.sender.url === site + '/form' &&
        req.args.sender.tab.url === 'https://outer.test/login' && req.args.sender.tab.incognito));
    assert.ok(sent[1].args.args.password === args.password);
    assert.equal(replies.length, 2);
    assert.ok(replies.every(response => !JSON.stringify(response).includes(args.password)));
});

test('AC-019/022 • isolated Chrome fixture serves real document actions and single-use delayed server metrics', async () => {
    // Importing the integration entry never launches a browser.
    const { fixture } = require('../forms.cjs');
    const server = fixture();
    const doc = server.create('login', { verdict: 'password-rejected', hold: true });
    let reply;
    const serve = (method, url, body) => server.serve({
        request: () => ({ method: () => method, url: () => url, postData: () => body }),
        fulfill(response) { reply = response; }
    });
    await serve('GET', doc.address);
    assert.equal(reply.status, 200);
    const url = reply.body.match(/ action="([^"]+)"/)?.[1];
    assert.ok(url?.startsWith(site + '/session/') && url.endsWith('/login'));
    assert.ok(reply.body.includes('method="post"') && reply.body.includes('fetch(form.action'));
    assert.equal(reply.headers['cache-control'], 'no-store');
    const username = randomUUID();
    const password = randomUUID();
    doc.expectSubmission({ username, password });
    await serve('POST', url, new URLSearchParams({ account: username, password: randomUUID() }).toString());
    assert.equal(reply.status, 400);
    assert.equal(reply.headers['server-timing'], undefined);
    reply = undefined;
    const response = serve('POST', url, new URLSearchParams({ account: username, password }).toString());
    await tick();
    assert.equal(Boolean(reply), false);
    doc.release();
    await response;
    assert.equal(reply.status, 200);
    assert.ok(reply.headers['server-timing'].includes('auth-transaction;desc="' + url.split('/')[4] + '"'));
    assert.ok(reply.headers['server-timing'].includes('auth-status;desc="password-rejected"'));
    await serve('POST', url);
    assert.equal(reply.status, 404);
    assert.equal(server.posts(), 1);
});

test('AC-019 • debug logging cannot pass live inputs, lists or string values to DevTools', () => {
    const seen = [];
    const log = vm.runInNewContext(code('content/ui') + '\nlogDebug', {
        kpxc: { settings: { debugLogging: true } },
        document: { readyState: 'loading', addEventListener() {} },
        Element: class {}, HTMLDivElement: class {}, Node: {},
        debugLogMessage(message, extra) { seen.push([ message, typeof extra ]); }
    });
    const field = { value: randomUUID() };
    for (const arg of [ field, [ field ], field.value, 3 ]) log('Field count', arg);
    assert.deepEqual(seen.map(entry => entry[1]), [ 'undefined', 'undefined', 'undefined', 'number' ]);
});

test('AC-022/023 • real controller removes only the denied occurrence, even after merging a later correct one', async () => {
    const listener = { addListener() {} };
    const chrome = {
        runtime: { id: 'fixture', getURL: path => 'chrome-extension://fixture/' + path, onConnect: listener },
        tabs: { onRemoved: listener }, webNavigation: { onCommitted: listener }
    };
    let records = [];
    let warnings = 0;
    const pendingSession = {
        start() {},
        async execute(mode, run) {
            assert.equal(mode, 'regular');
            return run(records, async next => { records = structuredClone(next); });
        },
        mark() { warnings++; }
    };
    const dispatch = vm.runInNewContext([
        ...[ 'common/global', 'background/submissionContext', 'background/pendingState',
            'background/pendingController', 'background/event' ].map(code),
        'pendingController.start(Promise.resolve());', 'kpxcEvent.onMessage'
    ].join('\n'), {
        URL, chrome, pendingSession, pendingHost: { onChange() {} }, keepass: { isConnected: false },
        page: { settings: { showLoginNotifications: true } }, credentials: {}, browserAction: {}, tabs: {}
    });
    const sender = { id: 'fixture', tab: { id: 4, incognito: false, windowId: 9, url: site + '/session' },
        frameId: 0, url: site + '/session', origin: site, documentId: randomUUID(), documentLifecycle: 'active' };
    const p = await page({ origin: site, transport: message => dispatch(structuredClone(message), sender) });
    const form = p.form([ account(), current() ]);
    const firstAction = form.root.action;
    p.submit(form);
    await tick();
    assert.equal(records.length, 1);
    const expiry = records[0].expiresAt;
    form.root.action = site + '/session/' + transaction() + '/login';
    p.submit(form);
    await tick();
    assert.equal(records.length, 1);
    assert.equal(records[0].attempts.length, 2);
    const forged = { action: 'pending_result', args: { id: p.sent()[1].id, formId: p.sent()[1].formId, result: 'rejected' } };
    await dispatch(forged, { ...sender, documentId: randomUUID() });
    await dispatch({ ...forged, args: { ...forged.args, formId: randomUUID() } }, sender);
    assert.equal(records[0].attempts.length, 2);
    p.signal(form.root.action, 'authenticated');
    await tick();
    p.signal(firstAction, 'password-rejected');
    await tick();
    assert.equal(records.length, 1);
    assert.equal(records[0].attempts.length, 1);
    assert.equal(records[0].expiresAt, expiry);
    assert.equal(records[0].result, 'success');
    assert.ok(records[0].attempts[0].id === p.sent()[1].id);
    assert.ok(records[0].password === form.fields[1].value);
    assert.equal(warnings, 0);
});

test('AC-019 • configured nonstandard fields, action mapping and unnamed two-field login remain scoped', async () => {
    const p = await page();
    p.env.kpxcFields = { isCustomLoginFieldsUsed: () => true };
    const f = p.form([ { name: 'custom1' }, { name: 'custom2' } ], 'Enter portal', { type: 'button' });
    p.app.combinations.push({ username: f.fields[0], password: f.fields[1], submitButton: f.button });
    p.submit(f);
    verify(p.sent()[0], 'login', f.fields[1].value, f.fields[0].value);
    const normal = p.form([ {}, password('password') ]);
    p.submit(normal);
    verify(p.sent()[1], 'login', normal.fields[1].value, normal.fields[0].value);
    const hidden = p.form([ account(), { ...current(), hidden: true } ]);
    p.submit(hidden);
    const checkout = p.form([ { type: 'password' } ], 'Submit', { intent: 'checkout' });
    p.submit(checkout);
    assert.deepEqual(p.names(), [ 'pending_submit', 'pending_submit' ]);
});

test('AC-019 • a credential-role mutation pending at menu execution revokes the original selection', async () => {
    const p = await page();
    let observed = false;
    p.env.MutationObserver = class {
        observe(_field, options) { observed = options.attributeFilter.includes('autocomplete'); }
        takeRecords() { return [ { attributeName: 'autocomplete' } ]; }
        disconnect() {}
    };
    const f = p.form([ current() ]);
    p.fire('contextmenu', f.fields[0]);
    await p.menu();
    assert.equal(observed, true);
    assert.deepEqual(p.names(), [ 'pending_error' ]);
    assert.equal(p.warnings.length, 1);
});
