'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { chromium } = require('@playwright/test');
const { id } = require('../../m1/identity.json');
const { Toolbar, wait, root } = require('../../m1/browser.cjs');
const { check, unzip } = require('../../m3/release/archive.cjs');

async function site() {
    const server = http.createServer((req, res) => {
        const login = req.url === '/login';
        if (req.method === 'GET' && req.url === '/wake') {
            res.setHeader('Content-Type', 'text/html;charset=utf-8');
            return res.end('<!doctype html><title>Isolated test</title>');
        }
        if (req.method !== 'GET' || ![ '/login', '/private', '/regular' ].includes(req.url)) {
            res.writeHead(404);
            return res.end();
        }
        res.setHeader('Content-Type', 'text/html;charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.end('<!doctype html><style>input{display:block;width:280px;height:32px;margin:12px}</style>' +
            '<form autocomplete="off" method="post" onsubmit="event.preventDefault();this.reset();window.submits++">' +
            '<label>Account<input name="login" autocomplete="username"></label>' +
            (login ? '<label>Password<input type="password" name="password" autocomplete="current-password"></label>' :
                '<label>New password<input type="password" name="new" autocomplete="new-password"></label>' +
                '<label>Repeat<input type="password" name="repeat" autocomplete="new-password"></label>') +
            '<button>' + (login ? 'Log in' : 'Reset password') + '</button></form><script>window.submits=0</script>');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return { origin: 'http://127.0.0.1:' + server.address().port,
        close() { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); } };
}

// Observe the actual browser API arguments. No calls to setMaintenance,
// no injected state and no screenshots of a page or a credential.
function instrument() {
    const icons = new Map();
    const draw = browser.action.setIcon.bind(browser.action);
    const notify = chrome.notifications.create.bind(chrome.notifications);
    let notifications = 0, global = 0;
    chrome.notifications.create = (...args) => { ++notifications; return notify(...args); };
    function sample(image) {
        if (!image) return false;
        const { width, data } = image;
        const px = v => Math.floor((v + 0.5) * width / 16);
        const rgb = (x, y) => {
            const i = (px(y) * width + px(x)) * 4;
            return data[i] << 16 | data[i + 1] << 8 | data[i + 2];
        };
        const shape = [ '###....', '#.#..#.', '###.###', '..#..#.', '###....' ];
        return rgb(3, 3) === 0xef3535 && shape.every((line, y) =>
            [ ...line ].every((p, x) => (rgb(x + 8, y + 1) === 0xffe236) === (p === '#')));
    }
    const intercept = update => {
        const yes = [ 16, 20, 32 ].every(n => sample(update.imageData?.[n]));
        if (!update.tabId && update.imageData) ++global;
        const result = draw(update);
        Promise.resolve(result).then(() => icons.set(update.tabId, yes), () => icons.delete(update.tabId));
        return result;
    };
    browser.action.setIcon = intercept;
    globalThis.m4Probe = tabId => ({ visible: icons.get(tabId) === true,
        active: browserActionWrapper.setIcon === intercept, notifications, global });
}

async function checkSources(session, worker, files) {
    const { targetInfos } = await session.send('Target.getTargets');
    const found = targetInfos.filter(t => t.type === 'service_worker' && t.url === root + worker);
    check(found.length === 1, 'worker target');
    const cdp = new Toolbar(session);
    cdp.id = (await session.send('Target.attachToTarget', { targetId: found[0].targetId })).sessionId;
    const scripts = new Map();
    function event({ sessionId, message }) {
        if (sessionId !== cdp.id) return;
        const { method, params } = JSON.parse(message);
        if (method === 'Debugger.scriptParsed') scripts.set(params.url, params.scriptId);
    }
    session.on('Target.receivedMessageFromTarget', event);
    try {
        await cdp.send('Debugger.enable', {});
        const required = [ worker, 'background/background_service.js', 'background/init.js', 'background/maintenance.js' ];
        await wait(() => required.every(name => scripts.has(root + name)));
        for (const url of scripts.keys()) {
            if (!url.startsWith(root) || !url.endsWith('.js')) continue;
            const name = url.slice(root.length);
            const { scriptSource } = await cdp.send('Debugger.getScriptSource', { scriptId: scripts.get(root + name) });
            check(Buffer.from(scriptSource).equals(files.get(name).data), 'cached script');
        }
    } finally {
        session.off('Target.receivedMessageFromTarget', event);
        await session.send('Target.detachFromTarget', { sessionId: cdp.id });
    }
}

async function checkRunningCode(context, worker, files) {
    const session = await context.browser().newBrowserCDPSession();
    try {
        await checkSources(session, worker, files);
    } finally {
        await session.detach();
    }
}

class Browser {
    constructor(profile, stable, host, origin) {
        Object.assign(this, { profile, stable, host, origin, leaks: 0, errors: 0, samples: [], versions: [] });
        this.options = { autoRetrieveCredentials: true, autoFillSingleEntry: true, autoSubmit: false,
            autoCompleteUsernames: false, clearCredentialsTimeout: 317, debugLogging: false, showNotifications: false };
        fs.mkdirSync(path.join(profile, 'Default'), { mode: 0o700 });
        fs.writeFileSync(path.join(profile, 'Default/Preferences'), JSON.stringify({
            extensions: { pinned_extensions: [ id ] }, credentials_enable_service: false,
            profile: { password_manager_enabled: false }
        }), { flag: 'wx', mode: 0o600 });
        this.host.entries.push(this.entry());
    }
    entry() {
        const login = randomUUID(), password = randomUUID();
        this.samples.push(login, password);
        return { name: 'Fixture', uuid: randomUUID().replaceAll('-', ''), login, password, url: this.origin,
            hash: this.host.hash, reference: false, expired: 'false', stringFields: [] };
    }
    diagnostic() {
        return { ...this.progress, errors: this.errors, leaks: this.leaks, writes: this.host.writes };
    }
    async launch(release, fault = false) {
        this.progress = { operation: 'launch' };
        check(!this.context, 'overlapping browser sessions');
        this.context = await chromium.launchPersistentContext(this.profile, {
            channel: 'chromium', headless: true, acceptDownloads: false, timeout: 30000,
            ignoreDefaultArgs: [ '--disable-extensions' ],
            args: [ '--load-extension=' + this.stable, '--disable-extensions-except=' + this.stable,
                '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
                '--disable-save-password-bubble', '--no-proxy-server',
                '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1' ]
        });
        this.context.setDefaultTimeout(15000);
        this.context.on('console', item => {
            if (this.samples.some(value => item.text().includes(value))) this.leaks++;
        });
        this.context.on('weberror', () => this.errors++);
        const browser = this.context.browser();
        this.session = await browser.newBrowserCDPSession();
        this.chrome = browser.version();
        // Open a real login page immediately, before waiting for any worker,
        // after both the upgrade and the rollback. No navigation retry.
        // The intentionally broken version must never see a login page.
        this.cold = null;
        if (this.paired && !fault) {
            this.progress = { operation: 'cold-login' };
            const page = this.context.pages()[0];
            this.cold = { page, before: this.host.reads };
            await page.goto(this.origin + '/login');
        }
        const files = unzip(fs.readFileSync(path.join(release.bundle, 'extension.zip')));
        const worker = JSON.parse(files.get('manifest.json').data).background.service_worker;
        const filter = w => w.url() === root + worker;
        this.progress = { operation: 'worker' };
        this.worker = this.context.serviceWorkers().find(filter) ||
            await this.context.waitForEvent('serviceworker', { predicate: filter, timeout: 40000 });
        const actual = await this.eval(() => ({ version: chrome.runtime.getManifest().version,
            id: chrome.runtime.id, path: self.location.pathname }));
        check(actual.version === release.version && actual.id === id && actual.path === '/' + worker, 'wrong loaded version');
        this.versions.push(actual.version);
        if (fault) {
            // Read the script actually parsed by V8. A fresh URL fetch can
            // return new disk bytes while an older script is still running.
            this.progress = { operation: 'fault-code' };
            await checkRunningCode(this.context, worker, files);
            return;
        }
        this.progress = { operation: 'desktop' };
        await this.eval(() => backgroundReady);
        await wait(() => this.eval(() => keepass.isConnected && keepass.isKeePassXCAvailable));
        await wait(() => this.host.connections === 1);
        await this.eval(instrument);
    }
    eval(fn, value) { return this.worker.evaluate(fn, value); }
    async close() {
        if (!this.context) return;
        await this.context.close();
        this.context = null;
        await wait(() => this.host.connections === 0);
    }
    async setup(seed) {
        await this.launch(seed);
        const page = await this.context.newPage();
        await page.goto('chrome://extensions/');
        const developer = page.locator('#devMode');
        await developer.waitFor({ state: 'visible' });
        if (await developer.getAttribute('checked') === null) {
            check(await developer.isEnabled() && await developer.getAttribute('disabled') === null, 'managed developer mode');
            await developer.click();
        }
        await page.locator('#devMode[checked]').waitFor();
        await page.goto('chrome://extensions/?id=' + id);
        const toggle = page.locator('#allow-incognito cr-toggle');
        if (await toggle.getAttribute('checked') === null) await toggle.click();
        await page.locator('#allow-incognito cr-toggle[checked]').waitFor();
        await page.reload();
        await page.locator('#allow-incognito cr-toggle[checked]').waitFor();
        await page.close();
        await this.close();
        this.versions.length = 0; // The incognito grant reload precedes the measured sequence.
        await this.launch(seed);
        const manager = await this.context.newPage();
        await manager.goto('chrome://extensions/');
        await manager.locator('#devMode[checked]').waitFor();
        await manager.close();
        check(await this.eval(() => keepass.associate(null)) === 2, 'association');
        this.paired = true;
        await this.eval(async options => {
            const { settings } = await chrome.storage.local.get('settings');
            await chrome.storage.local.set({ settings: { ...settings, ...options } });
            await page.initSettings();
        }, this.options);
    }
    async verify() {
        this.progress = { operation: 'pairing' };
        await wait(() => this.eval(async () => (await pendingHost.status()).status === 'ready'));
        check(await this.eval(async options => {
            const { settings, keyRing } = await chrome.storage.local.get([ 'settings', 'keyRing' ]);
            return Object.entries(options).every(([ name, value ]) =>
                settings[name] === value && page.settings[name] === value) &&
                Object.keys(keyRing).length === 1 && !!keyRing[keepass.databaseHash] &&
                await new Promise(done => chrome.extension.isAllowedIncognitoAccess(done)) &&
                await keepass.testAssociation(null);
        }, this.options), 'profile settings or association changed');
        const page = this.cold?.page || await this.context.newPage();
        const before = this.cold?.before ?? this.host.reads;
        if (!this.cold) {
            await page.bringToFront();
            await wait(() => page.evaluate(() => document.hasFocus() && !document.hidden));
            await page.goto(this.origin + '/login');
        }
        const { login, password } = this.host.entries[0];
        this.progress = { operation: 'fill' };
        const equal = async tab => tab.evaluate(expected =>
            document.forms[0].elements.login.value === expected.login &&
            document.forms[0].elements.password.value === expected.password, { login, password });
        await wait(() => equal(page));
        check(this.host.reads > before && this.host.writes === 0, 'missing fresh native read');
        return { page, equal };
    }
    async counts(regular, incognito) {
        await wait(async () => {
            const value = await this.eval(async counts => {
                const state = await chrome.storage.session.get(null);
                const result = { rows: 0, warnings: 0, correct: true };
                for (const [ mode, count ] of Object.entries(counts)) {
                    const rows = state['registration.' + mode] || [];
                    result.rows += rows.length;
                    if (state['registration-error.' + mode]) result.warnings++;
                    result.correct &&= rows.length === count && rows.every(row => row.route === 'pending' &&
                        row.mode === mode && row.phase === 'idle' && row.attempts.length === 1 && row.expiresAt > Date.now());
                }
                return result;
            }, { regular, incognito });
            this.progress.rows = value.rows;
            this.progress.warnings = value.warnings;
            return value.correct && !value.warnings;
        });
    }
    async activate(tab) {
        await this.eval(async ({ id, windowId }) => {
            await chrome.windows.update(windowId, { focused: true });
            await chrome.tabs.update(id, { active: true });
        }, tab);
        await wait(() => this.eval(async ({ id, windowId }) => {
            const current = await chrome.tabs.get(id);
            return current.active && current.status === 'complete' && (await chrome.windows.get(windowId)).focused;
        }, tab));
    }
    async create(route, incognito = false) {
        const url = this.origin + route;
        const tab = await this.eval(async ({ url, incognito }) => {
            const window = (await chrome.windows.getAll({ windowTypes: [ 'normal' ] })).find(w => !w.incognito);
            const t = incognito ? (await chrome.windows.create({ incognito, url, focused: true })).tabs[0] :
                await chrome.tabs.create({ url, active: true, windowId: window.id });
            return { id: t.id, windowId: t.windowId, incognito: t.incognito };
        }, { url, incognito });
        check(tab.incognito === incognito, 'wrong window');
        await this.activate(tab);
        // "complete" can still refer to the initial about:blank document.
        await wait(() => this.eval(async ({ id, url }) => {
            const current = await chrome.tabs.get(id);
            return current.status === 'complete' && current.url === url;
        }, { id: tab.id, url }));
        return tab;
    }
    async submit(incognito, count) {
        this.progress = { operation: 'open-form' };
        const route = incognito ? '/private' : '/regular';
        const tab = await this.create(route, incognito);
        this.progress.operation = 'attach-form';
        let target;
        await wait(async () => {
            const { targetInfos } = await this.session.send('Target.getTargets');
            const targets = targetInfos.filter(t => t.type === 'page' && t.url === this.origin + route);
            check(targets.length <= 1, 'ambiguous form');
            target = targets[0];
            return !!target;
        });
        const doc = new Toolbar(this.session);
        doc.id = (await this.session.send('Target.attachToTarget', { targetId: target.targetId })).sessionId;
        this.progress.operation = 'form-ready';
        await wait(() => doc.evaluate(() => document.readyState === 'complete' && !document.hidden && document.hasFocus() &&
            Array.from(document.querySelectorAll('div')).some(el => el.style.all === 'unset')));
        for (let n = 1; n <= count; n++) {
            this.progress = { operation: 'measurement', attempt: n };
            const { login, password } = this.entry();
            const point = await doc.evaluate(values => {
                const [ user, fresh, repeat ] = document.querySelectorAll('input');
                user.value = values.login;
                fresh.value = repeat.value = values.password;
                const button = document.querySelector('button');
                const box = button.getBoundingClientRect();
                const x = box.x + box.width / 2, y = box.y + box.height / 2;
                return document.elementFromPoint(x, y) === button ? { x, y } : null;
            }, { login, password });
            check(point, 'form obstructed');
            this.progress.operation = 'click';
            for (const type of [ 'mousePressed', 'mouseReleased' ]) {
                await doc.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
            }
            this.progress.operation = 'site-count';
            const posts = await doc.evaluate(() => window.submits);
            this.progress.posts = Number.isSafeInteger(posts) ? posts : -1;
            check(posts === n, 'wrong form count');
            this.progress.operation = 'session-count';
            await this.counts(incognito ? 0 : n, 1);
        }
        await this.session.send('Target.detachFromTarget', { sessionId: doc.id });
        return tab;
    }
    async popup(tab) {
        this.progress = { operation: 'popup' };
        await this.activate(tab);
        await this.eval(windowId => chrome.action.openPopup({ windowId }), tab.windowId);
        return new Toolbar(this.session).attach(tab.windowId);
    }
    async clear(tab, count) {
        const panel = await this.popup(tab);
        try {
            await panel.has('待保存 · ' + count);
            await panel.click('清空本模式');
            await panel.click('确认清空本模式');
            await this.counts(0, tab.incognito ? 0 : 1);
            await wait(() => panel.evaluate(() => document.querySelector('#recovery').hidden));
        } finally { await panel.close(); }
    }
    async toolbar(tab, version) {
        this.progress = { operation: 'toolbar' };
        await this.activate(tab);
        await wait(() => this.eval(async id => {
            const p = m4Probe(id);
            return p.active && p.visible && !p.notifications && !p.global &&
                await chrome.action.getBadgeText({ tabId: id }) === '2' &&
                (await chrome.action.getPopup({ tabId: id })).endsWith('/popups/popup_login.html');
        }, tab.id));
        const panel = await this.popup(tab);
        this.progress.operation = 'panel';
        try {
            await wait(() => panel.evaluate(version => {
                const items = document.querySelector('#recovery');
                const state = document.querySelector('#maintenance');
                return !items?.hidden && !state?.hidden &&
                    items.querySelector('h2')?.textContent === '待保存 · 12' &&
                    items.querySelectorAll('article').length === 12 && document.querySelectorAll('#login-list a').length === 2 &&
                    Boolean(items.compareDocumentPosition(state) & Node.DOCUMENT_POSITION_FOLLOWING) &&
                    state.querySelector('header span')?.textContent.includes(version) &&
                    state.querySelector('time')?.dateTime?.length > 0 &&
                    [ 'conflict', 'checks', 'stopped', 'approval', 'installable' ].every(code =>
                        state.querySelector('[data-code="' + code + '"] span')?.textContent.length) &&
                    !!state.querySelector('[data-code="conflict"] a[href$="/pull/9"]');
            }, version));
        } finally { await panel.close(); }
        return { name: 'toolbar', count: 12, glyph: '9+', matches: 2, maintenance: 'red', notifications: 0 };
    }
}

module.exports = { Browser, site, checkRunningCode };
