'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const vm = require('node:vm');

const source = [ 'common/global.js', 'background/submissionContext.js' ].map(file =>
    readFileSync(join(__dirname, '../../keepassxc-browser', file), 'utf8')).join('\n');
const id = 'a'.repeat(32);
const extension = 'chrome-extension://' + id;
const site = 'https://login.invalid:8443';
const outer = 'https://outer.invalid';
const frame = {
    id, origin: site, url: site + '/signup?discard#discard', documentId: 'frame-document',
    documentLifecycle: 'active', frameId: 3, tab: { id: 8, windowId: 4, incognito: false, url: outer + '/join' }
};
const settings = {
    showLoginNotifications: true,
    sitePreferences: [ { allowIframes: true, url: outer + '/*' } ]
};
const sender = { id, url: extension + '/popups/popup.html', origin: extension };
const challenge = '9'.repeat(32);
const popup = {
    contextType: 'POPUP', documentId: 'panel-document', documentOrigin: extension, tabId: -1,
    documentUrl: sender.url + '?view=' + challenge + '&window=4', frameId: 0, windowId: -1, incognito: false
};

function fixture() {
    const ui = { contexts: [ popup ], window: { id: 4, focused: true, incognito: false }, requests: [] };
    const chrome = {
        runtime: {
            id, getURL: path => extension + '/' + path,
            async getContexts(filter) {
                ui.requests.push(structuredClone(filter));
                if (ui.unfiltered) {
                    return ui.contexts;
                }
                return ui.contexts.filter(ctx => filter.contextTypes.includes(ctx.contextType) &&
                    filter.documentUrls.includes(ctx.documentUrl));
            }
        },
        windows: { get: async windowId => windowId === ui.window.id ? ui.window : null }
    };
    const api = vm.runInNewContext(source + '\nsubmissionContext', { URL, chrome });
    return { api, ui, chrome };
}

test('AC-003 • pin the submitting frame, its embedding origin and browser mode at dispatch', () => {
    const { api } = fixture();
    const submitting = structuredClone(frame);
    const ctx = api.content(submitting, settings);
    submitting.tab.url = 'https://elsewhere.invalid/';
    submitting.tab.incognito = true;
    assert.deepEqual(structuredClone(ctx), {
        mode: 'regular', documentId: 'frame-document', tabId: 8, frameId: 3, origin: site, topOrigin: outer
    });
    const incognito = { ...frame, tab: { ...frame.tab, incognito: true } };
    assert.equal(api.content(incognito, settings).mode, 'incognito');
    const input = { id: 'b'.repeat(32), username: 'fixture', password: 'test-only' };
    assert.equal(api.input(input), true);
    assert.equal(api.input({ ...input, id: '12345678-1234-1234-1234-123456789012' }), true);
    for (const change of [
        { mode: 'incognito' }, { origin: outer }, { tabId: 98 }, { frameId: 0 }, { documentId: 'other' },
        { confirmed: true }, { oldCredentials: [] }, { id: 'invalid' }, { username: '  ' }, { password: '' }
    ]) {
        assert.equal(Boolean(api.input({ ...input, ...change })), false);
    }
});

test('AC-003 • reject ambiguous origins, stale or missing documents, ignored sites and unauthorized frames', () => {
    const { api } = fixture();
    for (const change of [
        { id: 'foreign' }, { origin: 'null' }, { url: 'about:blank' }, { origin: outer },
        { documentId: undefined }, { documentLifecycle: 'cached' }, { documentLifecycle: 'prerender' },
        { frameId: -1 }, { frameId: 0 }, { frameId: undefined }, { tab: undefined },
        { tab: { ...frame.tab, incognito: undefined } }, { tab: { ...frame.tab, windowId: -1 } }
    ]) {
        assert.equal(api.content({ ...frame, ...change }, settings), null);
    }
    assert.equal(api.content(frame, { ...settings, sitePreferences: [] }), null);
    assert.equal(api.content(frame, { ...settings, showLoginNotifications: false }), null);
    for (const url of [ site + '/*', outer + '/*' ]) {
        for (const ignore of [ 'ignoreFull', 'ignoreNormal' ]) {
            const sitePreferences = [ ...settings.sitePreferences, { ignore, url } ];
            assert.equal(api.content(frame, { ...settings, sitePreferences }), null);
        }
    }
    const topLevel = { ...frame, frameId: 0, tab: { ...frame.tab, url: frame.url } };
    assert.equal(api.content(topLevel, { showLoginNotifications: true }).origin, site);
});

test('AC-003 • only the original document can act on a live banner and handoff revokes it', () => {
    const { api } = fixture();
    const ctx = api.content(frame, settings);
    const item = { origin: site, topOrigin: outer, mode: 'regular', route: 'banner', attempts: [ ctx ] };
    assert.equal(api.owns(item, ctx), true);
    for (const change of [
        { mode: 'incognito' }, { origin: outer }, { topOrigin: site }, { frameId: 0 },
        { documentId: 'previous' }, { tabId: 1 }
    ]) {
        assert.equal(api.owns(item, { ...ctx, ...change }), false);
    }
    assert.equal(api.owns({ ...item, route: 'pending' }, ctx), false);
});

test('AC-019 • manual selection bypasses only automatic suppression at either URL', () => {
    const { api } = fixture();
    const automaticOff = { ...settings, showLoginNotifications: false };
    const expected = api.content(frame, settings);
    assert.deepEqual(api.content(frame, automaticOff, true), expected);
    assert.equal(api.content(frame, automaticOff, 'manual'), null);
    assert.equal(api.content(frame, {}, true), null);
    assert.equal(api.content(frame, { ...automaticOff, sitePreferences: [] }, true), null);
    assert.equal(api.content({ ...frame, origin: 'null' }, automaticOff, true), null);
    for (const url of [ site + '/*', outer + '/*' ]) {
        const prefs = ignore => ({ ...settings, sitePreferences: [ ...settings.sitePreferences, { ignore, url } ] });
        assert.equal(api.content(frame, prefs('ignoreNormal')), null);
        assert.deepEqual(api.content(frame, prefs('ignoreNormal'), true), expected);
        assert.equal(api.content(frame, prefs('ignoreFull'), true), null);
    }
    const wildcard = { ...settings, sitePreferences: [ { allowIframes: true, url: 'https://*.outer.invalid/*' } ] };
    assert.deepEqual(api.content(frame, wildcard, true), expected);
    for (const url of [ 'https://outer.invalid.other.test', 'https://notouter.invalid' ]) {
        assert.equal(api.content({ ...frame, tab: { ...frame.tab, url } }, wildcard, true), null);
    }
});

test('AC-019 • exact five-key envelopes allow a missing account and reject page metadata', () => {
    const { api } = fixture();
    const input = { id: randomUUID(), formId: randomUUID(), kind: 'login', username: '', password: randomUUID() };
    for (const kind of [ 'register', 'login', 'change', 'reset', 'manual' ]) {
        assert.equal(api.input({ ...input, kind }), true);
        assert.equal(api.input({ ...input, kind, username: randomUUID(), formId: 'c'.repeat(32) }), true);
    }
    for (const change of [
        { formId: '' }, { formId: 'user-form' }, { formId: input.id }, { formId: frame.url },
        { id: 'broken' }, { kind: 'step' }, { username: null }, { username: ' ' }, { password: '' },
        { username: undefined }, { kind: 'update' }, { oldPassword: '' }, { confirmation: '' },
        { mode: 'regular' }, { origin: site }, { result: 'success' }, { confirmed: true }
    ]) {
        assert.equal(api.input({ ...input, ...change }), false);
    }
    for (const missing of [ 'id', 'formId', 'kind', 'username', 'password' ]) {
        const incomplete = { ...input };
        delete incomplete[missing];
        assert.equal(api.input(incomplete), false);
    }
});

test('AC-003 • bind a live action popup even when the port has no documentId and context.windowId is -1', async () => {
    const { ui, api } = fixture();
    assert.deepEqual(structuredClone(await api.panel(sender, challenge, 4)), {
        mode: 'regular', documentId: 'panel-document'
    });
    assert.deepEqual(ui.requests[0], { contextTypes: [ 'POPUP' ], documentUrls: [ popup.documentUrl ] });
    // A spanning popup runs in the regular extension process, even in this window.
    ui.window.incognito = true;
    assert.equal((await api.panel(sender, challenge, 4)).mode, 'incognito');
    ui.contexts = [ { ...popup, windowId: 4, incognito: true } ];
    assert.equal((await api.panel({ ...sender, documentId: 'panel-document' }, challenge, 4)).mode, 'incognito');
    ui.window.focused = false;
    assert.equal(await api.panel(sender, challenge, 4), null);
});

test('AC-003 • a page, extension tab, previous popup or unbound nonce cannot impersonate the panel', async () => {
    const { ui, api } = fixture();
    for (const caller of [
        frame, { ...sender, tab: frame.tab }, { ...sender, origin: outer }, { ...sender, id: 'foreign' },
        { ...sender, documentLifecycle: 'cached' },
        { ...sender, url: extension + '/options/options.html' }, { ...sender, url: sender.url + '?x' }
    ]) {
        assert.equal(await api.panel(caller, challenge, 4), null);
    }
    assert.equal(ui.requests.length, 0);
    assert.equal(await api.panel(sender, '', 4), null);
    assert.equal(await api.panel(sender, 'different', 4), null);
    assert.equal(await api.panel(sender, challenge, -1), null);
    assert.equal(await api.panel({ ...sender, documentId: 'previous' }, challenge, 4), null);
    for (const change of [
        { contextType: 'TAB' }, { contextType: 'OFFSCREEN_DOCUMENT' }, { documentOrigin: outer },
        { documentId: '' }, { tabId: 8 }, { frameId: 3 }, { windowId: 5 }, { incognito: true }
    ]) {
        ui.contexts = [ { ...popup, ...change } ];
        assert.equal(await api.panel(sender, challenge, 4), null);
    }
    ui.contexts = [ popup, popup ];
    assert.equal(await api.panel(sender, challenge, 4), null);
    ui.unfiltered = true;
    ui.contexts = [ { ...popup, contextType: 'TAB' } ];
    assert.equal(await api.panel(sender, challenge, 4), null);
    ui.contexts = [ { ...popup, documentUrl: sender.url } ];
    assert.equal(await api.panel(sender, challenge, 4), null);
    ui.contexts = [ popup ];
    ui.window.incognito = undefined;
    assert.equal(await api.panel(sender, challenge, 4), null);
});

test('AC-003 • the real event dispatcher blocks page commands and legacy reads and writes before tab fallback', async () => {
    const { chrome } = fixture();
    const listener = { addListener() {} };
    chrome.runtime.onConnect = listener;
    chrome.tabs = { onRemoved: listener };
    chrome.webNavigation = { onCommitted: listener };
    const data = { regular: [], incognito: [] };
    const warnings = [];
    let writes = 0;
    const pendingSession = {
        start() {},
        execute(mode, operation) {
            return operation(data[mode], async items => {
                if (reject) {
                    throw new Error('quota');
                }
                data[mode] = structuredClone(items);
            });
        },
        mark(mode, value) { warnings.push([ mode, value ]); }
    };
    let reject = false;
    const scripts = [ 'pendingState', 'pendingController', 'event' ].map(name =>
        readFileSync(join(__dirname, '../../keepassxc-browser/background', name + '.js'), 'utf8'));
    const write = () => { writes++; };
    const dispatch = vm.runInNewContext([
        source, ...scripts, 'pendingController.start(Promise.resolve());', 'kpxcEvent.onMessage'
    ].join('\n'), {
        chrome, URL, pendingSession, pendingHost: { onChange() {}, send: write },
        keepass: { isConnected: false, addCredentials: write, updateCredentials: write },
        page: { settings }, credentials: {}, browserAction: {},
        tabs: { get currentTabId() { throw new Error('unexpected fallback'); } }
    });
    const input = { id: 'b'.repeat(32), username: 'fixture', password: 'test-only' };
    const submission = { action: 'pending_submit', args: input };
    const ack = await dispatch(submission, frame);
    assert.equal(ack.accepted, true);
    assert.equal(Object.keys(ack).sort().join(), 'accepted,banner');
    assert.equal(data.regular.length, 1);
    assert.equal(data.regular[0].origin, site);
    assert.equal((await dispatch(submission, { ...frame, documentLifecycle: 'cached' })).ignored, true);
    assert.equal(await dispatch(submission, { ...frame, id: 'foreign' }), undefined);

    const before = JSON.stringify(data);
    for (const action of [ 'pending_read', 'pending_add', 'pending_clear', 'pending_extend', 'pending_discard' ]) {
        const response = await dispatch({ action, args: { id: input.id, mode: 'incognito', confirmed: true } }, frame);
        assert.equal(response === undefined, true);
    }
    const banner = await dispatch({ action: 'pending_banner', args: { id: input.id, choice: 'add' } }, frame);
    assert.equal(banner.ok, false);
    const forged = await dispatch({ action: 'pending_relay',
        args: { ...submission, sender: { ...frame, tab: { ...frame.tab, incognito: true } } } }, frame);
    assert.equal(forged.ignored, true);
    const previous = await dispatch({ action: 'page_get_submitted' }, frame);
    assert.equal(Object.keys(previous).length, 0);
    for (const action of [ 'add_credentials', 'update_credentials' ]) {
        assert.equal(await dispatch({ action, args: { confirmed: true } }, frame), 'error');
    }
    assert.equal(writes, 0);
    assert.equal(warnings.length, 0);
    reject = true;
    const failed = await dispatch({ action: 'pending_submit', args: { ...input, id: 'c'.repeat(32) } }, frame);
    assert.equal(failed.accepted, false);
    assert.equal(Object.keys(failed).join(), 'accepted');
    assert.deepEqual(warnings, [ [ 'regular', true ] ]);
    assert.ok(JSON.stringify(data) === before);
});
