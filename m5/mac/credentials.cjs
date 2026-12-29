'use strict';

const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { id } = require('../../m1/identity.cjs');
const { Toolbar } = require('../../m1/browser.cjs');
const { Browser, site } = require('../../m4/integration/browser.cjs');
const { mark, until, within, emit, check } = require('./common.cjs');
const browser = require('./browser.cjs');
const desktop = require('./desktop.cjs');
const update = require('./update.cjs');

function sample(run) {
    const value = randomUUID();
    run.samples.push(value);
    return value;
}

// Observe the two real clients after their original method has run. Keep
// counts only, never arguments, a response, or a copy of the transport.
async function observe(worker, custom) {
    check(await worker.evaluate(custom => {
        if (globalThis.desktopMeasurements) return false;
        const method = custom ? 'postNow' : 'sendNativeMessage';
        const original = keepassClient[method];
        const port = keepassClient.nativePort;
        const hash = keepass.databaseHash;
        if (typeof original !== 'function' || !port || !hash) return false;
        let writes = 0, reads = 0, associations = 0;
        function count(request, ...args) {
            const result = original.call(this, request, ...args);
            if (request.action === 'set-login') ++writes;
            if (request.action === 'get-logins') ++reads;
            if (request.action === 'associate') ++associations;
            return result;
        }
        keepassClient[method] = count;
        globalThis.desktopMeasurements = () => keepassClient[method] === count && port === keepassClient.nativePort ?
            { writes, reads, associations, sameDatabase: hash === keepass.databaseHash } : null;
        return true;
    }, custom), 'observer');
}

async function counters(worker) {
    const stats = await worker.evaluate(() => globalThis.desktopMeasurements());
    check(stats?.sameDatabase, 'database-changed');
    return stats;
}

async function connect(run, item, first, recovery = false) {
    const custom = item.id === id;
    const label = custom ? run.label : run.officialLabel;
    const worker = await browser.loaded(run, item, recovery);
    mark(run, 'NATIVE_CONNECTION_' + item.name.toUpperCase());
    await until(run, () => worker.evaluate(expected =>
        keepassClient.nativeHostName === expected.host && keepass.isConnected && keepass.isKeePassXCAvailable &&
        keepass.databaseHash && !keepass.isDatabaseClosed && !!keepassClient.nativePort && !keepassClient.webSocket &&
        page.settings?.connectionMethod === 'nativemessaging' && !page.settings.debugLogging &&
        keepass.currentKeePassXC === expected.version, { host: item.host, version: run.desktop.version }));
    run.checkPeer();
    await observe(worker, custom);
    if (first) {
        mark(run, custom ? 'PAIR_CUSTOM' : 'PAIR_OFFICIAL');
        check(!run.bindings.has(item.id) && await worker.evaluate(() => !keepass.isAssociated() &&
            !Object.keys(keepass.keyRing).length), 'unexpected-binding');
        const pairing = worker.evaluate(() => keepass.associate(null)).catch(() => null);
        await run.acceptPair(label);
        check(await within(pairing) === 2, 'association');
    }
    mark(run, 'VERIFY_BINDING_' + item.name.toUpperCase());
    const binding = await until(run, () => worker.evaluate(async ({ label, custom }) => {
        if (!await keepass.testAssociation(null)) return false;
        const { keyRing } = await chrome.storage.local.get('keyRing');
        const hash = keepass.databaseHash;
        const record = keyRing?.[hash];
        if (!hash || !record?.key || record.id !== label || record.hash !== hash ||
            !Number.isSafeInteger(record.created) || Object.keys(keyRing).length !== 1 ||
            record.key !== keepass.keyRing[hash]?.key) return false;
        if (custom) {
            const proof = await pendingHost.status();
            if (!pendingHost.isCurrent(proof) || proof.multiple || proof.name !== label || proof.hash !== hash) return false;
        }
        const digest = async data => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
            new TextEncoder().encode(JSON.stringify(data)))));
        return { fingerprint: hash.slice(0, 12), token: await digest([hash, record.id, record.key, record.created]),
            key: await digest(record.key) };
    }, { label, custom }));
    check(binding.token.length === 32 && binding.fingerprint.length === 12 &&
        (!run.fingerprint || binding.fingerprint === run.fingerprint), 'database-identity');
    run.fingerprint = binding.fingerprint;
    if (first) {
        check([...run.bindings.values()].every(other => !same(other.key, binding.key)), 'shared-key');
        run.bindings.set(item.id, binding);
    } else check(same(run.bindings.get(item.id), binding), 'binding-lost');
    const stats = await counters(worker);
    check(stats.associations === Number(first) && stats.writes === 0, 'pairing-count');
    run.checkPeer();
    emit(custom ? 'CUSTOM_ASSOCIATION' : 'OFFICIAL_ASSOCIATION', { version: run.desktop.version,
        newPairings: stats.associations, associationMatches: true, independentKeys: run.bindings.size });
    return worker;
}

async function settings(run, item, worker, first) {
    mark(run, 'CHECK_PREFERENCES');
    const flags = { autoFillSingleEntry: true, autoRetrieveCredentials: true, autoFillAndSend: false,
        autoSubmit: false, debugLogging: false, showLoginNotifications: true, clearCredentialsTimeout: 19,
        showGroupNameInAutocomplete: false, sitePreferences: [{ url: run.server.origin + '/reset', ignore: 'ignoreFull' }] };
    const digest = await worker.evaluate(async ({ first, flags }) => {
        if (first) {
            const { settings } = await chrome.storage.local.get('settings');
            await chrome.storage.local.set({ settings: { ...settings, ...flags } });
            await page.initSettings();
        }
        const { settings } = await chrome.storage.local.get('settings');
        const stable = input => JSON.stringify(input, (_, value) =>
            value && typeof value === 'object' && !Array.isArray(value) ?
                Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value);
        if (!Object.entries(flags).every(([k, v]) =>
            stable(v) === stable(settings[k]) && stable(v) === stable(page.settings[k]))) return null;
        return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
            new TextEncoder().encode(stable(settings)))));
    }, { flags, first });
    check(digest?.length === 32, 'preferences');
    if (first) {
        check(!run.settings.has(item.id), 'reset');
        run.settings.set(item.id, digest);
    } else check(same(run.settings.get(item.id), digest), 'settings-lost');
}

async function empty(run, worker) {
    mark(run, 'CHECK_ALL_SESSION_DATA');
    const absent = await worker.evaluate(async () => {
        const state = await chrome.storage.session.get(null);
        const alarms = await chrome.alarms.getAll();
        return ['regular', 'incognito'].every(mode => !state['registration.' + mode]?.length &&
            !state['registration-error.' + mode] && !state['registration-notice.' + mode] &&
            !state['registration-recover.' + mode]) &&
            !alarms.some(a => a.name.startsWith('registration-')) &&
            Object.keys(state).every(name => /^registration-error\.(regular|incognito)$/.test(name));
    });
    check(absent, 'session-residue');
    emit('EMPTY_SESSION', { regular: 0, incognito: 0, credentialAlarms: 0 });
}

async function privacy(run, worker) {
    const result = await worker.evaluate(async samples => {
        const data = JSON.stringify([await chrome.storage.local.get(null), await chrome.storage.sync.get(null)]);
        return { hits: samples.filter(s => data.includes(s)).length, nonempty: data.length > 5 };
    }, run.samples);
    check(result.nonempty && !result.hits && !run.leaks, 'persistent-data');
}

// Count the single beforeinput Chrome event per field, independently of
// the extension's two legacy input/change notifications. No input assignment
// to a verification page. Only the test driver compares the temporary values.
async function fill(run, item, worker) {
    mark(run, 'FRESH_FILL_' + item.name.toUpperCase());
    await browser.only(run, item);
    const tab = await run.context.newPage();
    await tab.addInitScript(() => {
        window.fillEvents = { account: 0, password: 0 };
        document.addEventListener('beforeinput', event => {
            const field = event.target.id;
            if (Object.hasOwn(window.fillEvents, field)) ++window.fillEvents[field];
        }, true);
    });
    await tab.bringToFront();
    await until(run, () => tab.evaluate(() => document.hasFocus() && !document.hidden));
    const before = await counters(worker);
    await tab.goto(run.server.origin + '/login');
    await tab.waitForFunction(() => !!document.getElementById('account')?.value &&
        !!document.getElementById('password')?.value && !document.hidden);
    const inspect = async () => {
        const state = await tab.evaluate(() => ({ user: document.getElementById('account').value,
            pass: document.getElementById('password').value, events: window.fillEvents, posts: window.submissions }));
        check(state.user === run.expected.username && state.pass === run.expected.password &&
            state.events.account === 1 && state.events.password === 1 && state.posts === 0, 'single-fill');
    };
    await inspect();
    const after = await counters(worker);
    check(after.reads > before.reads && after.writes === before.writes &&
        after.associations === before.associations, 'missing-fresh-read');
    await browser.only(run, item);
    run.checkPeer();
    await inspect();
    emit('EXACT_FILL_' + item.name.toUpperCase(), { activeVersions: 1, freshRead: true, matches: true,
        accountFills: 1, passwordFills: 1, extraWrites: 0, submissions: 0 });
    return tab;
}

async function ignored(run, item, worker) {
    mark(run, 'VERIFY_IGNORE_RULE');
    const tab = await run.context.newPage();
    const url = run.server.origin + '/reset';
    const before = await counters(worker);
    await tab.goto(url);
    check(await worker.evaluate(url => page.isSiteIgnored(null, [url]), url), 'inactive-rule');
    await tab.evaluate(({ user, pass }) => {
        document.getElementById('account').value = user;
        document.getElementById('password').value = document.getElementById('repeat').value = pass;
    }, { user: sample(run), pass: sample(run) });
    await tab.getByRole('button', { name: 'Reset password' }).click();
    check(await tab.evaluate(() => window.submissions === 1 &&
        !Array.from(document.querySelectorAll('div')).some(n => n.style.all === 'unset')), 'ignored-form');
    await tab.close();
    await browser.only(run, item);
    const after = await counters(worker);
    check(after.writes === before.writes, 'ignored-write');
    if (item.id === id) await empty(run, worker);
    emit('IGNORED_FORM', { posts: 1, writes: 0, ignored: true });
}

async function privateFill(run, worker) {
    mark(run, 'INCOGNITO_FILL');
    const url = run.server.origin + '/login';
    const previous = await counters(worker);
    const windowId = await worker.evaluate(async url => {
        const w = await chrome.windows.create({ url, incognito: true, focused: true });
        return w.incognito && w.tabs[0]?.incognito ? w.id : 0;
    }, url);
    check(windowId > 0, 'private-window');
    const session = run.lab.session;
    const target = await until(run, async () => {
        const pages = (await session.send('Target.getTargets')).targetInfos.filter(t => t.type === 'page' && t.url === url);
        check(pages.length <= 1, 'ambiguous-page');
        return pages[0];
    });
    const doc = new Toolbar(session);
    doc.id = (await session.send('Target.attachToTarget', { targetId: target.targetId })).sessionId;
    try {
        await until(run, () => doc.evaluate(() => Boolean(!document.hidden &&
            document.getElementById('password')?.value && document.getElementById('account')?.value)));
        const actual = await doc.evaluate(() => ({ username: document.getElementById('account').value,
            password: document.getElementById('password').value, posts: window.submissions }));
        check(!actual.posts && actual.username === run.expected.username && actual.password === run.expected.password,
            'private-fill');
        const after = await counters(worker);
        check(after.reads > previous.reads && after.writes === previous.writes, 'private-read');
    } finally {
        await session.send('Target.detachFromTarget', { sessionId: doc.id });
        await worker.evaluate(id => chrome.windows.remove(id), windowId);
    }
    emit('INCOGNITO_FILL', { match: true, freshRead: true, writes: 0, privateWindows: 1 });
}

// Exercise the same two real forms as the M4 protection test. This step
// is deliberately separate from upgrade. No update has been staged and no
// write is in progress when the test operator reloads or exits Chrome.
async function markers(run, worker, reason) {
    mark(run, 'SEED_SESSION_BEFORE_' + reason);
    const state = await run.api.status(run.device);
    check(!state.pending && state.phase === 'verified', 'switch-pending');
    const server = await site();
    run.markerOrigin = server.origin;
    try {
        const fixture = Object.assign(Object.create(Browser.prototype), {
            origin: server.origin, session: run.lab.session, worker,
            entry: () => ({ login: sample(run), password: sample(run) })
        });
        const before = await counters(worker);
        const incognito = await fixture.submit(true, 1);
        const regular = await fixture.submit(false, 1);
        await worker.evaluate(async ({ privateId, regularId }) => {
            await chrome.tabs.remove([privateId, regularId]);
        }, { privateId: incognito.id, regularId: regular.id });
        await fixture.counts(1, 1);
        const after = await counters(worker);
        check(after.writes === before.writes, 'pending-write');
        await privacy(run, worker);
        emit('BEFORE_' + reason, { regular: 1, incognito: 1, writes: 0 });
    } finally {
        delete run.markerOrigin;
        await server.close();
    }
}

async function official(run, first) {
    const item = run.official;
    const worker = await connect(run, item, first);
    await settings(run, item, worker, first);
    if (first) {
        mark(run, 'SEED_EMPTY_DATABASE_THROUGH_OFFICIAL');
        run.expected = { username: sample(run), password: sample(run) };
        check(await within(worker.evaluate(async ({ username, password, origin }) =>
            (await keepass.addCredentials(null, [username, password, origin])) === CreationError.CREATED,
        { ...run.expected, origin: run.server.origin })), 'initial-write');
    }
    await run.readDatabase(first);
    const tab = await fill(run, item, worker);
    await tab.close();
    if (first) await ignored(run, item, worker);
    const after = await counters(worker);
    check(after.writes === Number(first) && after.associations === Number(first), 'official-writes');
    await privacy(run, worker);
    emit(first ? 'OFFICIAL_BASELINE' : 'OFFICIAL_RESTORED', { activeVersions: 1, writes: after.writes,
        pairings: after.associations, settings: true, originalBinding: true, exactFill: true });
}

async function custom(run, item, { first = false, recovery = false, certify = false, privateWindow = false } = {}) {
    if (first) {
        // Granting incognito access reloads the extension. Never associate
        // through the pre-grant worker retained briefly by the CDP client.
        await browser.permissions(run, true);
        await browser.close(run);
        await browser.open(run, item);
    }
    await browser.permissions(run, false);
    const worker = await connect(run, item, first, recovery);
    await empty(run, worker);
    if (first) await run.updateEntry(worker);
    await settings(run, item, worker, first);
    await run.readDatabase(false);
    const tab = await fill(run, item, worker);
    if (certify) await update.certify(run, item, tab, recovery);
    await tab.close();
    if (privateWindow) await privateFill(run, worker);
    await ignored(run, item, worker);
    await privacy(run, worker);
    const after = await counters(worker);
    check(after.writes === Number(first) && after.associations === Number(first), 'custom-writes');
    return worker;
}

function live(run) {
    const { d } = run;
    run.checkPeer = () => {
        browser.own(run);
        d.swift(run, 'session');
        d.owner(run, { connected: true });
        check(!d.dialogs(run), 'unexpected-dialog');
    };
    run.acceptPair = async label => {
        d.owner(run, { connected: true });
        await d.action(run, 'pair', 'pair', label);
        await until(run, () => !d.dialogs(run));
    };
    run.readDatabase = async first => {
        mark(run, 'REOPEN_PRIVATE_DATABASE');
        const entry = await desktop.reopen(run, run.expected, run.entry?.uuid);
        if (first) run.entry = entry;
        check(entry.matches && entry.uuid === run.entry.uuid && entry.history === run.entry.history, 'reopen');
        emit('CLI_READBACK', { entries: 1, match: true, uuidMatch: true, history: entry.history });
    };
    run.updateEntry = async () => {
        mark(run, 'CUSTOM_REAL_UPDATE');
        run.expectedWrites = 0;
        const previous = await d.verifyCopies(run, run.expected, run.entry.uuid);
        const changed = await d.normalUpdate(run, 'change', run.expected, previous);
        check(changed.data.password !== run.expected.password && changed.entry.uuid === run.entry.uuid &&
            run.expectedWrites === 1, 'update');
        run.entry = changed.entry;
        run.expected = changed.data;
        run.samples.push(changed.data.password);
        emit('CUSTOM_WRITE', { originalUuid: true, cliAndProxyMatch: true, writes: 1 });
    };
}

module.exports = { live, custom, official, empty, privacy, sample, counters, markers };
