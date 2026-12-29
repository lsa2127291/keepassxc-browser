'use strict';

const { randomUUID } = require('node:crypto');
const { setTimeout: pause } = require('node:timers/promises');
const { Lab } = require('../../m1/browser.cjs');
const { custom, official, emit, need, check, until } = require('./kit.cjs');

function settings(origin) {
    return {
        autoRetrieveCredentials: true, autoFillSingleEntry: true, autoSubmit: false, autoFillAndSend: false,
        debugLogging: false, clearCredentialsTimeout: 317, showLoginNotifications: true,
        sitePreferences: [
            { url: origin + '/ignored', ignore: 'ignoreFull', allowIframes: false },
            { url: origin + '/manual', ignore: 'ignoreNormal', allowIframes: false }
        ]
    };
}

async function configuration(browser, release, initialize = false) {
    const r = browser.run;
    r.at('configuration-' + release.name);
    const options = settings(r.site.origin);
    await until(r, () => browser.eval(() => typeof page !== 'undefined' &&
        Array.isArray(page.settings?.sitePreferences)));
    if (initialize) {
        r.configured ??= new Set();
        check(!r.configured.has(release.id), 'repeat-settings-initialization');
        r.configured.add(release.id);
        const onboarding = 'chrome-extension://' + release.id + '/options/getting_started.html';
        for (const tab of browser.context.pages().filter(p => p.url() === onboarding)) {
            await tab.waitForFunction(() => typeof options !== 'undefined' && Boolean(options.settings));
        }
        // The only input is an invented, loopback-only baseline in this empty profile.
        await browser.eval(async values => {
            if (typeof backgroundReady !== 'undefined') await backgroundReady;
            const { settings } = await chrome.storage.local.get('settings');
            if (!Array.isArray(settings.sitePreferences) || settings.sitePreferences.length) throw Error();
            await chrome.storage.local.set({ settings: { ...settings, ...values } });
            await page.initSettings();
            const snapshot = async () => JSON.stringify([(await chrome.storage.local.get('settings')).settings,
                page.settings]);
            const first = await snapshot();
            await new Promise(resolve => setTimeout(resolve, 600));
            if (first !== await snapshot()) throw Error();
        }, options);
    }
    const status = await browser.eval(async ({ options, markers }) => {
        const local = await chrome.storage.local.get(null);
        const durable = JSON.stringify([local, await chrome.storage.sync.get(null)]);
        // Chrome storage may enumerate an object's members in sorted order.
        // Preserve array order, compare every field and reject extra rule keys.
        const matches = actual => {
            const rules = actual?.sitePreferences;
            const valid = Array.isArray(rules) && rules.length === options.sitePreferences.length &&
                options.sitePreferences.every((rule, index) => {
                    const item = rules[index];
                    return item && Object.keys(item).length === Object.keys(rule).length &&
                        Object.entries(rule).every(([key, value]) => item[key] === value);
                });
            const values = Object.entries(options).every(([key, value]) => key === 'sitePreferences' ||
                actual?.[key] === value);
            return { rules: !!valid, values };
        };
        return {
            stored: matches(local.settings), active: matches(page.settings),
            pinned: (await chrome.action.getUserSettings()).isOnToolbar === true,
            incognito: await new Promise(done => chrome.extension.isAllowedIncognitoAccess(done)),
            notificationPermission: await chrome.permissions.contains({ permissions: ['notifications'] }),
            notificationGranted: await chrome.notifications.getPermissionLevel() === 'granted',
            native: page.settings.connectionMethod === 'nativemessaging',
            durableFindings: markers.filter(value => durable.includes(value)).length
        };
    }, { options, markers: r.samples });
    emit('configuration', { name: release.name, initializedNow: initialize, ...status,
        expectedIgnoreRules: 2, notificationDisplayObserved: false });
    check(!status.durableFindings, 'durable-findings');
    check(status.native, 'native-transport');
    check(status.stored.values && status.active.values, 'setting-values');
    check(status.stored.rules && status.active.rules, 'ignore-rule-values');
    if (release.id === custom.id) {
        check(status.pinned && status.incognito && status.notificationPermission, 'browser-grants');
    }
}

function sample(r) {
    const input = { username: randomUUID(), password: randomUUID() };
    r.samples.push(input.username, input.password);
    return input;
}
async function openHome(browser) {
    const home = await browser.context.newPage();
    await home.goto(browser.run.site.origin + '/home');
    await home.bringToFront();
    browser.home = home;
    return home;
}
async function active(browser, tab) {
    await tab.bringToFront();
    await until(browser.run, async () => await tab.evaluate(() => document.readyState === 'complete' &&
        !document.hidden && document.hasFocus()) && await browser.eval(async url => {
        const win = await chrome.windows.getLastFocused();
        const [current] = await chrome.tabs.query({ active: true, windowId: win.id });
        return win.focused && !win.incognito && current?.status === 'complete' && current.url === url;
    }, tab.url()));
}

// A restored profile may have other management tabs. Bind the active one
// selected by our Playwright page, then keep its tab and window IDs fixed.
// The tabs API can report the previous URL until navigation is committed.
async function regularTarget(browser, page, url, owner = {}) {
    const r = browser.run;
    r.at('registration-' + page + '-binding');
    let state;
    try {
        return await until(r, async () => {
            const result = await browser.eval(async ({ page, url, owner }) => {
                const tabs = (await chrome.tabs.query({})).filter(t => t.incognito === false);
                const matches = tabs.filter(t => t.url === url && (page !== 'manager' || t.active));
                const [target] = matches;
                const manager = page === 'manager' ? target : tabs.find(t => t.id === owner.managerId);
                const home = tabs.find(t => t.id === owner.homeId);
                return {
                    id: target?.id, windowId: target?.windowId, matches: matches.length,
                    complete: target?.status === 'complete' && (!manager || manager.status === 'complete'),
                    managerBound: page === 'manager' || (manager?.windowId === owner.windowId &&
                        manager.url === owner.manager && home?.windowId === owner.windowId && home.url === owner.homeUrl),
                    sameWindow: page === 'manager' || target?.windowId === owner.windowId,
                    correctTab: page === 'manager' || (page === 'home' ? target?.id === owner.homeId :
                        target?.openerTabId === owner.homeId)
                };
            }, { page, url, owner });
            const { id, windowId, ...observed } = result;
            state = observed;
            check(state.matches <= 1, 'registration-' + page + '-ambiguous');
            if (!state.complete) return false;
            check(state.managerBound && state.sameWindow && state.correctTab &&
                [id, windowId].every(n => Number.isInteger(n) && n > 0), 'registration-' + page + '-owner');
            return { id, windowId };
        });
    } finally { emit('registration-binding', { page, ...state }); }
}

async function sessionHome(browser) {
    const r = browser.run;
    r.at('registration-manager-ready');
    const manager = 'chrome://extensions/';
    await browser.manager.bringToFront();
    await until(r, () => browser.manager.evaluate(url =>
        location.href === url && document.readyState === 'complete' && !document.hidden, manager));
    const { id: managerId, windowId } = await regularTarget(browser, 'manager', manager);
    r.at('registration-home-create');
    // A fragment distinguishes the new Start tab without changing the
    // loopback request. Do not ask Playwright to pick a window implicitly.
    const homeUrl = r.site.origin + '/home#' + randomUUID();
    const homeId = await browser.eval(async ({ managerId, manager, windowId, homeUrl }) => {
        const tab = await chrome.tabs.get(managerId);
        const win = await chrome.windows.get(windowId);
        if (!tab.active || tab.incognito || tab.url !== manager || tab.windowId !== windowId ||
            win.type !== 'normal' || win.incognito) return null;
        const created = await chrome.tabs.create({ windowId, url: homeUrl, active: true });
        return created.windowId === windowId && created.incognito === false ? created.id : null;
    }, { managerId, manager, windowId, homeUrl });
    check(Number.isInteger(homeId) && homeId > 0 && homeId !== managerId, 'registration-home-create-owner');
    const owner = { managerId, manager, windowId, homeId, homeUrl };
    await regularTarget(browser, 'home', homeUrl, owner);
    r.at('registration-home-page');
    const home = await until(r, () => {
        const matches = browser.context.pages().filter(p => p.url() === homeUrl);
        check(matches.length <= 1, 'registration-home-pages');
        return matches[0];
    });
    return { home, owner };
}

// Use the same real private home, separate signup tab, redirect/close and
// candidate verification as the M5 session run. Never close by mode alone.
async function privateRegistration(browser, session) {
    const r = browser.run;
    const { openPrivate, submit } = require('../session/forms.cjs');
    const { Issue } = require('../session/safety.cjs');
    const control = {
        server: r.site, session: browser.session, rows: [], markers: r.samples,
        regular: { id: session.owner.homeId, windowId: session.owner.windowId, incognito: false },
        eval: (fn, arg) => browser.eval(fn, arg),
        set step(value) { r.at('registration-' + value); }
    };
    r.at('registration-private-precheck');
    check(await browser.eval(async url => (await chrome.windows.getAll()).every(w => !w.incognito) &&
        (await chrome.tabs.query({})).every(t => !t.incognito && t.url !== url), r.site.origin + '/signup'),
    'registration-private-conflict');
    const before = r.site.posts;
    let tab;
    try {
        tab = await openPrivate(control);
        await submit(control, tab);
    } catch (error) {
        if (error instanceof Issue) check(false, 'registration-' + error.step, error.status);
        throw error;
    }
    const [item] = control.rows;
    check(r.site.posts === before + 1 && control.rows.length === 1 && item.mode === 'incognito' &&
        Number.isSafeInteger(item.created),
        'registration-private-submit');
    await rows(browser, null, item);
    r.at('registration-private-close');
    const closed = await browser.eval(async ({ tab, url }) => {
        const windows = (await chrome.windows.getAll({ populate: true })).filter(w => w.incognito);
        const [win] = windows;
        const [home] = win?.tabs || [];
        if (windows.length !== 1 || win.type !== 'normal' || win.id !== tab.windowId ||
            win.tabs?.length !== 1 || !home.incognito || home.id !== tab.id || home.windowId !== win.id ||
            home.url !== url || home.status !== 'complete') return false;
        await chrome.windows.remove(win.id);
        return true;
    }, { tab, url: r.site.origin + '/home' });
    check(closed, 'registration-private-close-owner');
    r.at('registration-private-gone');
    await until(r, () => browser.eval(async tab =>
        (await chrome.windows.getAll()).every(w => !w.incognito && w.id !== tab.windowId) &&
        (await chrome.tabs.query({})).every(t => !t.incognito && t.windowId !== tab.windowId && t.id !== tab.id), tab));
    await rows(browser, null, item);
    emit('registration-private-closed', { websitePosts: 1, remainingPrivateWindows: 0, retained: 1 });
    return item;
}

async function focusSession(browser, tab, session) {
    const r = browser.run;
    const popup = tab !== session.home;
    const page = popup ? 'signup' : 'home';
    const url = popup ? r.site.origin + '/signup' : session.owner.homeUrl;
    r.at('registration-' + page + '-page');
    check(tab.url() === url && (!popup || await tab.opener() === session.home), 'registration-page-binding');
    const target = await regularTarget(browser, page, url, session.owner);
    r.at('registration-' + page + '-activate');
    // Exactly one update per control. No activation or click in the polling path.
    check(await browser.eval(async ({ id, windowId, url }) => {
        const t = await chrome.tabs.get(id);
        if (t.incognito || t.windowId !== windowId || t.url !== url || t.status !== 'complete' ||
            (await chrome.windows.getAll()).some(w => w.incognito)) return false;
        await chrome.windows.update(windowId, { focused: true });
        await chrome.tabs.update(id, { active: true });
        return true;
    }, { ...target, url }), 'registration-' + page + '-activate-owner');
    r.at('registration-' + page + '-focus');
    let state;
    try {
        await until(r, async () => {
            const dom = await tab.evaluate(url => ({
                documentReady: document.readyState === 'complete' && location.href === url,
                visible: !document.hidden, documentFocused: document.hasFocus()
            }), url);
            const live = await browser.eval(async ({ id, windowId, url }) => {
                const win = await chrome.windows.get(windowId);
                const last = await chrome.windows.getLastFocused();
                const tabs = await chrome.tabs.query({ windowId, active: true });
                const [current] = tabs;
                return {
                    windowFocused: win.id === windowId && win.focused && win.incognito === false,
                    lastFocused: last.id === windowId && last.focused && last.incognito === false,
                    activeTab: tabs.length === 1 && current.active && current.id === id &&
                        current.windowId === windowId && current.incognito === false,
                    tabReady: current?.status === 'complete' && current.url === url
                };
            }, { ...target, url });
            state = { ...dom, ...live };
            return dom.documentReady && dom.visible && dom.documentFocused &&
                live.windowFocused && live.lastFocused && live.activeTab && live.tabReady;
        });
    } finally { emit('registration-focus', { page, ...state }); }
}

// M1's input icon is only a readiness signal. Also check the actual
// registered form in the installed extension's isolated content world.
async function recognized(browser, tab) {
    const r = browser.run;
    const id = await browser.eval(() => chrome.runtime.id);
    const cdp = await browser.context.newCDPSession(tab);
    const worlds = new Set();
    cdp.on('Runtime.executionContextCreated', ({ context }) => {
        if (context.auxData?.type === 'isolated') worlds.add(context.id);
    });
    cdp.on('Runtime.executionContextDestroyed', event => worlds.delete(event.executionContextId));
    try {
        await cdp.send('Runtime.enable');
        const script = () => {
            if (typeof kpxcForm !== 'object' || !globalThis.chrome?.runtime?.id) return null;
            const form = document.forms[0];
            const matches = kpxcForm.savedForms.filter(f => f.form === form);
            return { id: chrome.runtime.id, count: matches.length, ready: matches.length === 1 &&
                matches[0].passwordInputs.length === 2 &&
                matches[0].passwordInputs.every(input => input.isConnected && input.form === form) };
        };
        await until(r, async () => {
            let found = 0;
            for (const contextId of worlds) {
                const reply = await cdp.send('Runtime.evaluate', { contextId, returnByValue: true,
                    expression: '(' + script.toString() + ')()' });
                const data = reply.result?.value;
                if (!data) continue;
                check(data.id === id && data.count <= 1, 'other-form-handler');
                if (data.ready) ++found;
            }
            check(found <= 1, 'duplicate-form-worlds');
            return found === 1;
        }, 15000);
    } finally { await cdp.detach(); }
}

async function regularForm(browser, item, session) {
    const r = browser.run;
    r.at('registration-home');
    const home = session ? session.home : await openHome(browser);
    if (session) await focusSession(browser, home, session);
    else await active(browser, home);
    r.at('registration-popup');
    const [tab] = await Promise.all([home.waitForEvent('popup'),
        home.getByRole('button', { name: 'Start' }).click()]);
    await tab.waitForURL(r.site.origin + '/signup');
    r.at('registration-foreground');
    if (session) await focusSession(browser, tab, session);
    else await active(browser, tab);
    r.at('registration-fields');
    const fields = ['Account', 'New password', 'Repeat'].map(label => tab.getByLabel(label, { exact: true }));
    for (const field of fields) {
        await field.waitFor({ state: 'visible' });
        check(await field.isEditable(), 'registration-field-not-editable');
    }
    r.at('registration-content-script');
    await recognized(browser, tab);
    r.at('registration-icon');
    await tab.waitForFunction(() => Array.from(document.querySelectorAll('div')).some(el =>
        el.className.includes('kpxc') || el.getAttribute('style')?.includes('all: unset')));
    r.at('registration-input');
    await fields[0].fill(item.username);
    await fields[1].fill(item.password);
    await fields[2].fill(item.password);
    check(await tab.evaluate(({ username, password }) => {
        const [account, first, second] = document.querySelectorAll('form input');
        return account.value === username && first.value === password && second.value === password &&
            !document.hidden && document.hasFocus();
    }, item), 'registration-inputs-changed');
    r.at('registration-submit-and-close');
    await Promise.all([tab.waitForEvent('close'),
        tab.getByRole('button', { name: 'Create account' }).click({ noWaitAfter: true })]);
    emit('regular-register', { matchingHandler: true, editableInputs: 3, trustedClicks: 1, closed: true });
}
async function submit(browser, incognito, session) {
    const r = browser.run;
    r.at(incognito ? 'incognito-register' : 'regular-register');
    const before = r.site.posts;
    const item = sample(r);
    if (incognito) await Lab.prototype.registerPrivate.call(browser, item);
    else await regularForm(browser, item, session);
    check(r.site.posts === before + 1, 'site-submit-count');
    return item;
}
async function rows(browser, regular, incognito) {
    const r = browser.run;
    r.at('check-mode-counts');
    await until(r, () => browser.eval(async ({ regular, incognito, origin }) => {
        const data = await chrome.storage.session.get(null);
        for (const [mode, expected] of Object.entries({ regular, incognito })) {
            const list = data['registration.' + mode] || [];
            if (data['registration-error.' + mode] || list.length !== Number(!!expected)) return false;
            if (!expected) continue;
            const row = list[0];
            if (row.mode !== mode || row.route !== 'pending' || row.phase !== 'idle' ||
                row.username !== expected.username || row.password !== expected.password ||
                (mode === 'incognito' && expected.created !== undefined && row.createdAt !== expected.created) ||
                row.origin !== origin || row.topOrigin !== origin || row.attempts.length !== 1 ||
                row.attempts[0].kind !== 'register' || row.expiresAt - row.createdAt !== 600000) return false;
        }
        return true;
    }, { regular, incognito, origin: r.site.origin }), 15000, 125, 'FAIL');
}
async function ignoreRules(browser) {
    const r = browser.run;
    const before = r.site.posts;
    for (const name of ['ignored', 'manual']) {
        r.at('ignore-' + name);
        const tab = await browser.context.newPage();
        const input = sample(r);
        try {
            await tab.goto(r.site.origin + '/' + name);
            await tab.bringToFront();
            await tab.getByLabel('Account').fill(input.username);
            await tab.getByLabel('New password').fill(input.password);
            await tab.getByLabel('Repeat').fill(input.password);
            await tab.getByRole('button', { name: 'Create account' }).click({ noWaitAfter: true });
            await until(r, () => r.site.posts > before + Number(name === 'manual'));
            await pause(700);
            check(await browser.eval(async () => {
                const data = await chrome.storage.session.get(null);
                return !data['registration.regular']?.length && !data['registration.incognito']?.length &&
                    !data['registration-error.regular'];
            }), 'ignored-submission-captured');
        } finally { if (!tab.isClosed()) await tab.close(); }
    }
    check(r.site.posts - before === 2, 'ignored-post-count');
    emit('ignored', { posts: 2, autoCaptures: 0, manualSaveTested: false });
}

async function exerciseSessions(browser, release) {
    const r = browser.run;
    await ignoreRules(browser);
    const session = r.official ? null : await sessionHome(browser);
    for (const action of ['reload', 'disable', 'exit']) {
        const before = r.site.posts;
        const incognito = session ? await privateRegistration(browser, session) : await submit(browser, true);
        if (!session) await rows(browser, null, incognito);
        const regular = await submit(browser, false, session);
        await rows(browser, regular, incognito);
        check(r.site.posts - before === 2, 'duplicate-form');
        emit('accepted', { action, websitePosts: 2, regular: 1, incognito: 1, attemptsPerItem: 1 });
        await configuration(browser, release);
        await browser.manager.bringToFront();
        if (action === 'exit') {
            await browser.close();
            await browser.open();
        } else if (action === 'disable') {
            await browser.switchEnabled(release, false);
            await browser.switchEnabled(release, true);
        } else await browser.reload(release);
        r.at('session-after-' + action);
        await browser.loaded(release);
        await browser.assertEmpty(release);
        await configuration(browser, release);
        emit('session-cleared', { action, oldCandidates: 0, transientKeys: 0, oldCredentialAlarms: 0 });
    }
}

async function officialTransition(browser, release, restored) {
    const r = browser.run;
    r.at(restored ? 'restore-official' : 'first-official');
    need(release.id === official.id && !r.live.has('watch'), 'updater-still-running');
    if (restored) await browser.switchEnabled(release, true);
    else await browser.install(release);
    await browser.loaded(release);
    await configuration(browser, release, !restored);
    if (r.desktop) {
        await r.desktop.associate(browser, release, !restored);
        if (restored) await fill(browser, release);
    }
    const before = r.site.posts;
    await submit(browser, false);
    check(r.site.posts - before === 1, 'official-form-count');
    await browser.home.close();
    await browser.only(release);
    emit('official-control', { restored, enabledVersions: 1, websitePosts: 1,
        pairingReused: !!(restored && r.desktop), filled: !!(restored && r.desktop) });
    if (!restored) {
        // Chrome can forget a pipe-installed extension disabled immediately.
        // Re-enrol it through the manager once, while it is the sole active
        // version. A fresh worker must reuse the original settings and key.
        await browser.reload(release);
        await browser.loaded(release);
        await configuration(browser, release);
        if (r.desktop) await r.desktop.associate(browser, release, false);
        await browser.only(release);
        emit('official-manager-reload', { version: release.version, newPairings: 0,
            pairingReused: !!r.desktop, enabledVersions: 1 });
        await browser.switchEnabled(release, false);
    }
}

async function closePanel(browser, panel) {
    const open = async () => (await browser.send('Target.getTargets')).targetInfos.some(t => t.targetId === panel.target);
    if (!await open()) return;
    try { await panel.close(); }
    catch (error) { if (await open()) throw error; }
}

async function writes(browser) {
    const count = await browser.eval(() => globalThis.m5WriteCount?.());
    check(Number.isInteger(count) && count >= 0 && count <= 1, 'write-count-or-lost-observer');
    return count;
}

async function reconcile(browser, item) {
    const r = browser.run;
    r.at('reopen-written-entry');
    await until(r, () => r.desktop.disk(item, true), 20000, 500, 'FAIL');
    r.entry = item;
    r.at('write-result');
    const state = await until(r, () => browser.eval(async () => {
        const data = await chrome.storage.session.get('registration.regular');
        const pending = data['registration.regular'] || [];
        if (!pending.length) return { count: 0 };
        if (pending.length === 1 && pending[0].phase === 'unknown' && pending[0].route === 'pending') {
            return { count: 1 };
        }
        return null;
    }), 40000);
    r.at('match-written-uuid');
    await r.desktop.ensure(true);
    const match = await browser.eval(async ({ expected, origin, uuid, label }) => {
        const result = await pendingHost.query(origin);
        const entry = result.entries?.[0];
        if (!pendingHost.isCurrent(result) || result.name !== label || result.multiple || result.origin !== origin ||
            result.entries?.length !== 1 || entry.uuid.toLowerCase().replaceAll('-', '') !== uuid ||
            entry.username !== expected.username || entry.password !== expected.password) return null;
        return { incomplete: !!result.needsCheck, uuid: entry.uuid };
    }, { expected: item, origin: r.site.origin, uuid: r.desktop.uuid, label: r.desktop.labels[custom.id] });
    check(match && match.incomplete === !!state.count && await writes(browser) === 1, 'unverified-written-entry');
    if (state.count) {
        // KeePassXC 2.8 omits URL, database and reference metadata. Reopen
        // the real popup only after independent on-disk + proxy agreement.
        // Select the verified UUID. Never send a second set-login.
        r.at('review-written-uuid');
        const ui = await Lab.prototype.panel.call(browser);
        try {
            await ui.has('核实匹配');
            const exact = await ui.evaluate(({ uuid, origin, username }) => {
                const root = document.getElementById('recovery');
                const row = root.querySelector('article');
                const choices = row.querySelectorAll('label.choice');
                return root.querySelectorAll('article').length === 1 && !row.querySelector('input:checked') &&
                    row.querySelector('strong')?.textContent === origin &&
                    row.querySelector('.account')?.textContent === username && choices.length === 1 &&
                    choices[0].textContent.startsWith('核实匹配') &&
                    choices[0].querySelector('input[type=radio]')?.value === uuid;
            }, { uuid: match.uuid, origin: r.site.origin, username: item.username });
            check(exact, 'uuid-choice');
            await ui.click('UUID ' + match.uuid);
            await ui.has('核实并移除');
            check(await ui.evaluate(uuid => {
                const article = document.querySelector('#recovery article');
                const confirm = article.querySelector('.confirmation');
                return article.querySelector('input[type=radio]:checked')?.value === uuid &&
                    confirm.querySelector('button')?.disabled && confirm.querySelectorAll('input').length === 1 &&
                    confirm.querySelector('input')?.dataset.check === 'checked';
            }, match.uuid), 'unexpected-verification');
            await r.desktop.ensure(true);
            check(r.desktop.disk(item), 'uuid-disk-reread');
            r.at('verify-without-write');
            await ui.click('我已在桌面核实所选 UUID');
            await ui.click('核实并移除');
            await ui.has('当前库已查到匹配条目');
        } finally { await closePanel(browser, ui); }
    }
    await rows(browser, null, null);
    check(await writes(browser) === 1 && r.desktop.disk(item), 'repeated-or-different-write');
    emit('real-register', { before: 0, websitePosts: 1, manualConfirmations: 1, writes: 1, reopenedEntries: 1,
        uuidMatches: true, manualVerification: match.incomplete, pending: 0 });
}

async function createEntry(browser) {
    // Submit before the first association. The original form redirects and
    // closes immediately. A genuine action popup must authorize the one write.
    const r = browser.run;
    const item = await submit(browser, false);
    await rows(browser, item, null);
    r.at('real-association');
    await r.desktop.associate(browser, r.releases.seed, true);
    r.at('empty-before-confirm');
    r.desktop.disk();
    check(await browser.eval(() => {
        const send = keepassClient.postNow;
        const port = keepassClient.nativePort;
        const hash = keepass.databaseHash;
        if (!port || !hash || typeof send !== 'function' || globalThis.m5WriteCount) return false;
        let count = 0;
        function observe(request, ...args) {
            const reply = send.call(this, request, ...args);
            if (request.action === 'set-login') ++count;
            return reply;
        }
        keepassClient.postNow = observe;
        globalThis.m5WriteCount = () => keepassClient.postNow === observe &&
            keepassClient.nativePort === port && hash === keepass.databaseHash ? count : null;
        return true;
    }), 'native-observer');
    r.at('open-confirmation');
    const panel = await Lab.prototype.panel.call(browser);
    try {
        r.at('review-first-entry');
        await panel.has('确认新增');
        check(await panel.evaluate(({ origin, username, password, label }) => {
            const root = document.getElementById('recovery');
            const article = root.querySelector('article');
            const inputs = article.querySelectorAll('.confirmation input');
            return root.querySelectorAll('article').length === 1 && article.dataset.kind === 'register' &&
                article.querySelector('strong')?.textContent === origin &&
                article.querySelector('.account')?.textContent === username && !root.innerText.includes(password) &&
                root.querySelector('.database')?.innerText.includes(label) &&
                inputs.length === 1 && inputs[0].dataset.check === 'checked' && !inputs[0].checked &&
                article.querySelector('.confirmation button')?.disabled;
        }, { ...item, origin: r.site.origin, label: r.desktop.labels[custom.id] }), 'unexpected-confirmation');
        await r.desktop.ensure(true);
        check(await writes(browser) === 0, 'write-before-confirm');
        r.at('attest-first-entry');
        await panel.click('我已核实注册成功');
        r.at('one-confirmation');
        r.writeIntent = item;
        await panel.click('确认新增');
        r.at('confirm-write-count');
        await until(r, async () => await writes(browser) === 1, 12000, 150, 'FAIL');
        emit('write-submitted', { writes: 1, before: 0 });
    } finally { await closePanel(browser, panel); }
    await reconcile(browser, item);
}

async function fill(browser, release, validate) {
    const r = browser.run;
    r.at('real-fill-' + release.name);
    await r.desktop.ensure(true);
    const tab = await browser.context.newPage();
    const equal = page => page.evaluate(({ username, password }) => {
        const form = document.forms[0];
        return form?.elements.login.value === username && form?.elements.password.value === password;
    }, r.entry);
    try {
        await tab.route(r.site.origin + '/login', route => route.fulfill({ contentType: 'text/html',
            headers: { 'cache-control': 'no-store' }, body:
            '<!doctype html><style>input{display:block;width:280px;height:32px;margin:12px}</style>' +
            '<form autocomplete=off onsubmit="return false"><label>Account<input name=login autocomplete=username></label>' +
            '<label>Password<input type=password name=password autocomplete=current-password></label>' +
            '<button>Log in</button></form><script>window.fills=[0,0];' +
            'document.querySelectorAll("input").forEach((el,i)=>el.addEventListener("beforeinput",' +
            '()=>window.fills[i]++));</script>' }));
        await tab.bringToFront();
        await tab.goto(r.site.origin + '/login');
        await active(browser, tab);
        await until(r, () => equal(tab), 20000, 150, 'FAIL');
        await browser.only(release);
        await r.desktop.ensure(true);
        check(r.desktop.disk(r.entry), 'reopened-fill-differs');
        if (validate) await validate(tab, equal);
        check(await equal(tab), 'fill-changed');
        const [accountEvents, passwordEvents] = await tab.evaluate(() => window.fills);
        emit('fill', { name: release.name, equality: true, reopenedEntries: 1, enabledVersions: 1,
            accountEvents, passwordEvents });
        check(accountEvents === 1 && passwordEvents === 1, 'non-single-fill');
    } finally { await tab.close(); }
}

module.exports = { settings, configuration, exerciseSessions, officialTransition, createEntry, fill };
