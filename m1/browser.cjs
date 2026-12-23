'use strict';

const fs = require('node:fs');
const assert = require('node:assert/strict');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { chromium, expect } = require('@playwright/test');
const { id, host, nativeManifest } = require('./identity.cjs');
const root = 'chrome-extension://' + id + '/';
const timeout = 15000;
const wait = fn => expect.poll(fn, { timeout, intervals: [ 25, 50, 100, 200 ] }).toBe(true);

async function site() {
    let posts = 0;
    const server = http.createServer((req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        if (req.method === 'POST') {
            posts++;
            req.resume();
            res.writeHead(303, { location: '/done' });
            return res.end();
        }
        res.setHeader('Content-Type', 'text/html;charset=utf-8');
        if (req.url === '/done') return res.end('<script>window.close()</script>');
        if (req.url === '/home') return res.end('<title>M2</title><button onclick="window.open(\'/signup\')">Start</button>');
        res.end(`<title>Registration</title><form method="post" action="/submit" autocomplete="off">
          <label>Account<input name="account" autocomplete="username"></label>
          <label>New password<input name="new" type="password" autocomplete="new-password"></label>
          <label>Repeat<input name="repeat" type="password" autocomplete="new-password"></label>
          <button>Create account</button></form>
          <script>if (location.pathname==='/stay') document.querySelector('form').onsubmit=e=>e.preventDefault()</script>`);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return {
        origin: 'http://127.0.0.1:' + server.address().port,
        get posts() {
            return posts;
        },
        close: () => server.close()
    };
}

// CDP resolves the actual element, including in the banner's closed shadow root.
// A layout change or replacement only invalidates the measurement, never repeats a click.
async function stablePoint(cdp, { objectId }) {
    if (!objectId) return;
    try {
        const response = await cdp.send('Runtime.callFunctionOn', {
            objectId, returnByValue: true, awaitPromise: true, functionDeclaration: (async function() {
                const root = this.getRootNode();
                const banner = this.closest('#kpxc-banner-container');
                const sample = () => {
                    if (document.hidden || !this.isConnected || this.disabled ||
                        !this.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return;
                    if (banner) {
                        const sheets = Array.from(root.querySelectorAll('link[rel="stylesheet"]'));
                        if (!document.hasFocus() || sheets.length !== 3 || !sheets.every(s => s.sheet && !s.disabled) ||
                            banner.getAnimations().some(a => a.pending || a.playState === 'running')) return;
                    }
                    const { left, top, width, height } = this.getBoundingClientRect();
                    const x = left + width / 2, y = top + height / 2;
                    if (width > 0 && height > 0 && this.contains(root.elementFromPoint(x, y))) {
                        return { x, y, width, height };
                    }
                };
                if (!this.isConnected || document.hidden) return;
                if (!banner) this.scrollIntoView({ block: 'center', behavior: 'instant' });
                await new Promise(requestAnimationFrame);
                const first = sample();
                if (!first) return;
                await new Promise(requestAnimationFrame);
                const last = sample();
                if (last && Object.keys(first).every(key => first[key] === last[key])) return { x: last.x, y: last.y };
            }).toString()
        });
        if (response.exceptionDetails) throw Error('Control measurement failed');
        return response.result.value;
    } finally {
        await cdp.send('Runtime.releaseObject', { objectId });
    }
}

// A Chrome action popup is a browser-owned target, outside Playwright's
// page list. Use its CDP session and trusted pointer events, never a tab
// rendering popup.html or a test-only privileged message.
class Toolbar {
    constructor(session) {
        this.session = session;
        this.seq = 0;
    }
    async attach(windowId) {
        let target;
        await wait(async () => {
            const result = await this.session.send('Target.getTargets');
            const popups = result.targetInfos.filter(t => t.url.startsWith(root + 'popups/'));
            if (popups.length > 1) throw Error('Ambiguous toolbar target');
            target = popups[0];
            return !!target;
        });
        this.target = target.targetId;
        const { sessionId } = await this.session.send('Target.attachToTarget', { targetId: this.target });
        this.id = sessionId;
        if (windowId !== undefined) {
            await wait(() => this.evaluate(expected =>
                Number(new URL(location.href).searchParams.get('window')) === expected, windowId));
        }
        return this;
    }
    async send(method, params) {
        const id = ++this.seq;
        const sessionId = this.id;
        const { session } = this;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => finish(null, Error('Popup did not respond')), 4000);
            function finish(result, error) {
                clearTimeout(timer);
                session.off('Target.receivedMessageFromTarget', receive);
                if (error) reject(error);
                else resolve(result);
            }
            function receive(event) {
                if (event.sessionId !== sessionId) return;
                const response = JSON.parse(event.message);
                if (response.id === id) finish(response.result,
                    response.error && Error('Popup command failed'));
            }
            session.on('Target.receivedMessageFromTarget', receive);
            session.send('Target.sendMessageToTarget', { sessionId,
                message: JSON.stringify({ id, method, params }) }).catch(err => finish(null, err));
        });
    }
    async evaluate(fn, arg = null, measure = false) {
        const response = await this.send('Runtime.evaluate', {
            expression: '(' + fn.toString() + ')(' + JSON.stringify(arg) + ')', returnByValue: !measure
        });
        if (response.exceptionDetails) throw Error('Popup DOM evaluation failed');
        return measure ? stablePoint(this, response.result) : response.result.value;
    }
    async visible(text) {
        return this.evaluate(label => !document.querySelector('#recovery')?.hidden &&
            document.querySelector('#recovery')?.innerText.includes(label), text);
    }
    async has(text) {
        await wait(() => this.visible(text));
    }
    async click(label, account = null) {
        let point;
        await wait(async () => {
            point = await this.evaluate(({ text, account }) => {
                const root = document.getElementById('recovery');
                const scope = account === null ? root : Array.from(root.querySelectorAll('article'))
                    .find(row => row.querySelector('.account')?.textContent === account);
                if (!scope || root.hidden) return;
                // Buttons and UUIDs are exact matches. Checkbox labels can
                // carry review instructions after the action-specific prefix.
                const matches = Array.from(scope.querySelectorAll('button,label')).filter(node =>
                    (node.tagName === 'BUTTON' ? node.textContent === text :
                        node.textContent.startsWith(text) || node.querySelector('.identifier')?.textContent === text) &&
                    node.checkVisibility() && !node.disabled);
                if (matches.length !== 1) return;
                const el = matches[0].querySelector('input') || matches[0];
                if (el.disabled) return;
                return el;
            }, { text: label, account }, true);
            return Boolean(point);
        });
        for (const type of [ 'mousePressed', 'mouseReleased' ]) {
            await this.send('Input.dispatchMouseEvent', { type, ...point, button:'left', clickCount:1 });
        }
    }
    async close() {
        const result = await this.session.send('Target.closeTarget', { targetId: this.target });
        assert.ok(result.success);
        await wait(async () => !(await this.session.send('Target.getTargets')).targetInfos.some(t => t.targetId === this.target));
    }
}

class Lab {
    constructor(tmp, proxy, server) {
        this.since = Date.now();
        this.tmp = tmp;
        this.proxy = proxy;
        this.server = server;
        this.profile = path.join(tmp, 'profile');
        this.extension = path.join(tmp, 'unpacked');
        const hosts = path.join(this.profile, 'NativeMessagingHosts');
        fs.mkdirSync(hosts, { recursive:true });
        fs.writeFileSync(path.join(hosts, host + '.json'), JSON.stringify(nativeManifest(proxy)), { flag:'wx' });
        const zip = path.resolve(process.env.M1_OUTPUT || '.', 'keepassxc-browser_' +
            require('../package.json').version + '_chromium.zip');
        execFileSync('unzip', [ '-q', zip, '-d', this.extension ]);
        const manifest = JSON.parse(fs.readFileSync(path.join(this.extension, 'manifest.json'), 'utf8'));
        assert.deepEqual(manifest, require('../dist/manifest_chromium.json'));
        assert.equal(manifest.name, 'KeePassXC-Browser · 凭据补存 M2');
        assert.equal(manifest.action.default_title, manifest.name);
    }
    async launch() {
        const ext = this.extension;
        const args = [ '--load-extension=' + ext, '--disable-extensions-except=' + ext,
            '--no-first-run', '--no-default-browser-check', '--disable-save-password-bubble' ];
        this.context = await chromium.launchPersistentContext(this.profile, {
            channel:'chromium', args, headless:process.env.M1_HEADLESS==='1', acceptDownloads:false, timeout:30000
        });
        this.session = await this.context.browser().newBrowserCDPSession();
        this.home = this.context.pages()[0];
        await this.home.goto(this.server.origin + '/home');
        const worker = await this.worker();
        await worker.evaluate(() => backgroundReady);
        await wait(async () => worker.evaluate(() => keepass.isConnected && keepass.isKeePassXCAvailable));
        if (await worker.evaluate(() => chrome.runtime.id) !== id) throw Error('Unexpected extension');
        await this.home.bringToFront();
    }
    async worker() {
        const filter = w => w.url().startsWith(root);
        return this.context.serviceWorkers().find(filter) ||
            this.context.waitForEvent('serviceworker', { predicate:filter, timeout });
    }
    async eval(fn, args) {
        return (await this.worker()).evaluate(fn, args);
    }
    async status() {
        return this.eval(async () => (await pendingHost.status()).status);
    }
    async panel(windowId) {
        const expected = windowId ?? await this.eval(async url => {
            const home = (await chrome.tabs.query({})).find(tab => !tab.incognito && tab.url === url);
            return home?.windowId;
        }, this.home.url());
        assert.ok(expected > 0);
        // Recovery may already have opened the real browser-owned popup.
        // Do not close it by activating the home tab a second time.
        const open = () => this.eval(async () =>
            (await chrome.runtime.getContexts({ contextTypes: [ 'POPUP' ] })).length === 1);
        if (!await open()) {
            if (windowId === undefined) await this.home.bringToFront();
            await wait(async () => await open() || this.eval(async id => {
                const win = await chrome.windows.get(id);
                const [ active ] = await chrome.tabs.query({ windowId: id, active: true });
                return win.focused && active?.status === 'complete';
            }, expected));
            if (!await open()) {
                try {
                    await this.eval(windowId => chrome.action.openPopup({ windowId }), expected);
                } catch (error) {
                    // Another request can win after getContexts but before
                    // Chrome registers the popup. Require a real live popup
                    // and verify its owning window in attach() below.
                    await wait(open).catch(() => {
                        throw error;
                    });
                }
            }
        }
        return new Toolbar(this.session).attach(expected);
    }
    async allowPrivate() {
        const detail = await this.context.newPage();
        await detail.goto('chrome://extensions/?id=' + id);
        const toggle = detail.locator('#allow-incognito cr-toggle');
        if (await toggle.getAttribute('checked') === null) await toggle.click();
        await detail.locator('#allow-incognito cr-toggle[checked]').waitFor();
        await detail.reload();
        await detail.locator('#allow-incognito cr-toggle[checked]').waitFor();
        await detail.close();
        await this.close();
        await this.launch();
        assert.ok(await this.eval(() => new Promise(resolve => chrome.extension.isAllowedIncognitoAccess(resolve))));
    }
    async advanceAlarm(ms, name = 'registration-expiry') {
        // Advancing the worker clock does not advance Chrome's independent
        // alarm service. Deliver its real event only after the original
        // scheduled time is past. Never mutate candidate or scheduler state.
        await this.eval(async ({ ms, name }) => {
            const alarm = await chrome.alarms.get(name);
            const wall = Date.now;
            if (!alarm || alarm.scheduledTime > wall() + ms || globalThis.testWallClock) {
                throw Error('Expected one overdue alarm on an unmodified clock');
            }
            globalThis.testWallClock = wall;
            Date.now = () => wall() + ms;
            await chrome.alarms.create(alarm.name, { when: wall() + 25 });
        }, { ms, name });
    }
    async restoreClock() {
        await this.eval(() => {
            if (typeof globalThis.testWallClock !== 'function') throw Error('Missing original clock');
            Date.now = globalThis.testWallClock;
            delete globalThis.testWallClock;
        });
    }
    async metadata() {
        return this.eval(async () => {
            const data = await chrome.storage.session.get(null);
            const items = data['registration.regular'] || [];
            const alarms = await chrome.alarms.getAll();
            return { count:items.length, pending:items.filter(i => i.route==='pending').length,
                phase:items.at(-1)?.phase, expires:items.at(-1)?.expiresAt,
                warning:!!data['registration-error.regular'], alarms:alarms.length,
                next:alarms.find(event => event.name === 'registration-expiry')?.scheduledTime,
                bytes:await chrome.storage.session.getBytesInUse(null), requests: messageBuffer.size };
        });
    }
    // This footprint check is for the one-origin registration fixture, once
    // any separate, short-lived split-login steps have been consumed.
    // An empty queue may retain only the two fixed error bits and one recent
    // unlock timestamp per mode. Do not subtract an unvalidated key or value.
    async footprint({ regular = 0, incognito = 0, notice = false, warning = false } = {}) {
        const digest = createHash('sha256').update(this.server.origin).digest('hex');
        const result = await this.eval(async ({ regular, incognito, digest, since, notice, warning }) => {
            const area = chrome.storage.session;
            const data = await area.get(null);
            const allowed = new Set();
            const keys = { fixed: [], throttles: [], transient: [], items: [] };
            const clock = Date.now();
            const real = new Date().getTime();
            const add = (bucket, name) => {
                allowed.add(name);
                keys[bucket].push(name);
                return data[name];
            };
            const valid = ok => {
                if (!ok) throw Error('Unexpected M2 session metadata');
            };
            for (const [ mode, count ] of Object.entries({ regular, incognito })) {
                const error = add('fixed', 'registration-error.' + mode);
                valid(error === (mode === 'regular' && warning));
                const throttleKey = 'registration-unlock.' + mode;
                if (Object.hasOwn(data, throttleKey)) {
                    const map = add('throttles', throttleKey);
                    valid(map && !Array.isArray(map) && Object.keys(map).length === 1 && Object.hasOwn(map, digest));
                    const at = map[digest];
                    // Only the reminder/expiry tests offset Date.now. The
                    // native unlock was observed on the unmodified wall clock.
                    valid(Number.isSafeInteger(at) && at >= since && at <= real && real - at < 300000);
                }
                if (!count) continue;
                const items = add('items', 'registration.' + mode);
                valid(Array.isArray(items) && items.length === count && items.every(item =>
                    item.mode === mode && item.route === 'pending' && item.expiresAt > clock &&
                    item.createdAt <= clock && item.expiresAt === item.createdAt + (item.extended ? 1200000 : 600000) &&
                    item.reminded === notice));
                valid(typeof add('transient', 'registration-recover.' + mode) === 'boolean');
                if (notice) {
                    const info = add('transient', 'registration-notice.' + mode);
                    valid(info && Object.keys(info).sort().join(',') === 'at,id' &&
                        typeof info.id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(info.id) &&
                        Number.isSafeInteger(info.at) && info.at <= clock &&
                        items.every(item => info.id !== item.id && info.at >= item.createdAt + 480000 && info.at < item.expiresAt));
                }
            }
            valid(Object.keys(data).length === allowed.size && Object.keys(data).every(name => allowed.has(name)));
            const bytes = async names => names.length ? area.getBytesInUse(names) : 0;
            const [ total, fixed, throttle, transient, items ] = await Promise.all([
                area.getBytesInUse(null), bytes(keys.fixed), bytes(keys.throttles), bytes(keys.transient), bytes(keys.items)
            ]);
            return { total, fixed, throttle, transient, items, limits: keys.throttles.length, markers: keys.transient.length };
        }, { regular, incognito, digest, since: this.since, notice, warning });
        assert.equal(result.total, result.fixed + result.throttle + result.transient + result.items);
        assert.ok(result.fixed > 0 && result.fixed <= 512);
        // Each metadata object contains at most one digest or UUID and
        // one timestamp. Include Chrome's in-memory object/key overhead.
        assert.ok(result.throttle <= 512 * result.limits && result.limits <= 2);
        assert.ok(result.transient <= 512 * result.markers);
        if (!regular && !incognito) assert.equal(result.total - result.throttle, result.fixed);
        return result;
    }
    async activePage(page) {
        await wait(async () => await page.evaluate(() =>
            document.readyState === 'complete' && !document.hidden && document.hasFocus()) &&
            this.eval(async url => {
                await backgroundReady;
                const front = await chrome.windows.getLastFocused();
                const [ tab ] = await chrome.tabs.query({ windowId: front.id, active: true });
                return front.focused && !front.incognito && tab?.status === 'complete' && tab.url === url;
            }, page.url()));
    }
    async register({ stay = false, cold = false, signup = { username:randomUUID(),password:randomUUID() } } = {}) {
        const count = this.server.posts;
        await this.home.bringToFront();
        if (stay) await this.activePage(this.home);
        const opened = this.home.waitForEvent('popup',{ timeout:5000 });
        await this.home.getByRole('button',{ name:'Start' }).click();
        const page = await opened;
        if (stay) await page.goto(this.server.origin + '/stay');
        await page.waitForLoadState('load');
        if (stay) await this.activePage(page);
        // Use the visible extension affordance for readiness, not a sleep.
        await page.waitForFunction(() => Array.from(document.querySelectorAll('div')).some(el =>
            el.className.includes('kpxc') || el.getAttribute('style')?.includes('all: unset')), null, { timeout:8000 });
        await page.getByLabel('Account').fill(signup.username);
        await page.getByLabel('New password').fill(signup.password);
        await page.getByLabel('Repeat').fill(signup.password);
        if (cold) await this.stopWorker();
        const closed = stay ? null : page.waitForEvent('close', { timeout });
        const start = performance.now();
        await page.getByRole('button',{ name:'Create account' }).click({ noWaitAfter:true });
        if (closed) {
            await closed;
            if (this.server.posts !== count + 1) throw Error('Wrong submission count');
        }
        return { ...signup, start, page };
    }
    async registerPrivate(signup = { username:randomUUID(),password:randomUUID() }) {
        const count = this.server.posts;
        const win = await this.eval(async url => (await chrome.windows.create({ incognito:true,url })).id,
            this.server.origin + '/signup');
        const target = async () => (await this.session.send('Target.getTargets')).targetInfos
            .find(t => t.url===this.server.origin + '/signup');
        await wait(async() => !!await target());
        const inc = new Toolbar(this.session);
        inc.id = (await this.session.send('Target.attachToTarget',{ targetId:(await target()).targetId })).sessionId;
        await wait(async() => await inc.evaluate(() => Array.from(document.querySelectorAll('div')).some(el => el.style.all==='unset')));
        const point = await inc.evaluate(({ username,password }) => {
            const [ account, pass, repeat ] = document.querySelectorAll('input');
            account.value=username;
            pass.value=repeat.value=password;
            const box=document.querySelector('button').getBoundingClientRect();
            return { x:box.x+5,y:box.y+5 };
        }, signup);
        for (const type of [ 'mousePressed','mouseReleased' ]) {
            await inc.send('Input.dispatchMouseEvent',{ type,...point,button:'left',clickCount:1 });
        }
        await wait(() => this.server.posts === count + 1);
        return win;
    }
    async stopWorker() {
        const info = async () => (await this.session.send('Target.getTargets')).targetInfos
            .filter(t => t.type === 'service_worker' && t.url.startsWith(root)).map(t => t.targetId);
        const before = await info();
        if (before.length !== 1) throw Error('Expected exactly one extension worker');
        let extPage = this.context.pages().find(page => page.url().startsWith(root));
        if (!extPage) {
            extPage = await this.context.newPage();
            await extPage.goto(root + 'options/getting_started.html');
            await this.home.bringToFront();
        }
        const debug = await this.context.newCDPSession(extPage || this.home);
        let version, stopping = false, stopped = false;
        debug.on('ServiceWorker.workerVersionUpdated', event => {
            for (const v of event.versions.filter(v => v.scriptURL.startsWith(root))) {
                if (!stopping && v.runningStatus === 'running') version = v.versionId;
                if (stopping && v.versionId === version && v.runningStatus === 'stopped') stopped = true;
            }
        });
        try {
            await debug.send('ServiceWorker.enable');
            await wait(() => !!version);
            // Enabling the domain can report historical stopped versions.
            // Only the active version's transition after our request counts.
            stopping = true;
            await debug.send('ServiceWorker.stopWorker', { versionId: version });
            await wait(() => stopped);
        } finally {
            await debug.detach();
        }
    }
    async close() {
        await this.context?.close();
    }
}
module.exports = { Lab, site, wait, Toolbar, root, stablePoint };
