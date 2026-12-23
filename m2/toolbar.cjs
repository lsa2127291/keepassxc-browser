'use strict';

// M1_HEADLESS=1 M1_OUTPUT=... node m2/toolbar.cjs 1.25
// Explicit visual run in a separate Chrome for Testing profile:
// M1_HEADLESS=0 M1_OUTPUT=... node m2/toolbar.cjs --observe 1.25
// Repeat at 1 and 2. Only the test browser's device scale changes. Inspect
// pinning, red dot/top right glyph, original state, lower badge and flashes
// during switches in person. No screenshots, traces or recorded inputs.
const { prepare, launch } = require('./compat.cjs');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { setTimeout: display } = require('node:timers/promises');
const { Toolbar, wait } = require('../m1/browser.cjs');
const { createHost } = require('../m1/mock.cjs');

let stage = 'preflight';
let probe;
const mark = name => {
    stage = name;
    probe = undefined;
    if (process.env.M2_TOOLBAR_STAGES === '1') console.log('CHECK', name);
};
const check = ok => { if (!ok) throw Error('Toolbar check failed'); };
const sample = () => ({ username: randomUUID(), password: randomUUID() });
const glyphs = new Map([ [ 0, '' ], [ 1, '1' ], [ 9, '9' ], [ 10, '9+' ], [ 12, '9+' ] ]);

async function site() {
    const server = http.createServer((req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Type', 'text/html;charset=utf-8');
        if (req.method !== 'GET' || ![ '/match', '/regular', '/private' ].includes(req.url)) {
            res.writeHead(404);
            return res.end();
        }
        const match = req.url === '/match';
        res.end('<!doctype html><style>input{display:block;width:260px;height:30px;margin:10px}</style>' +
            '<form autocomplete="off" method="post" onsubmit="event.preventDefault();this.reset();window.submits++">' +
            '<label>Account<input name="account" autocomplete="username"></label>' +
            (match ? '<label>Password<input type="password" name="password" autocomplete="current-password"></label>' :
                '<label>New password<input type="password" name="new" autocomplete="new-password"></label>' +
                '<label>Repeat<input type="password" name="repeat" autocomplete="new-password"></label>') +
            '<button>' + (match ? 'Log in' : 'Reset password') + '</button></form><script>window.submits=0</script>');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return { origin: 'http://127.0.0.1:' + server.address().port,
        close: () => new Promise(resolve => server.close(resolve)) };
}

// Chrome exposes a badge getter, but no action icon getter. Observe only
// the actual ImageData submitted to the browser, not toolbar state or a
// screenshot. Decode yellow pixels separately at three common icon sizes.
function observeIcons() {
    const action = browser.action;
    const native = action.setIcon.bind(action);
    const images = new Map();
    const expected = new Map();
    let unsafe = 0;
    let creating;
    function decode(image) {
        if (!image) return null;
        const { width, data } = image;
        const at = n => Math.floor((n + 0.5) * width / 16);
        const rgb = (x, y) => {
            const i = (at(y) * width + at(x)) * 4;
            return (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
        };
        const red = rgb(3, 3) === 0xef3535;
        const glyph = [];
        for (let y = 1; y <= 5; ++y) {
            let row = '';
            for (let x = 8; x <= 14; ++x) row += rgb(x, y) === 0xffe236 ? '#' : '.';
            glyph.push(row);
        }
        const label = {
            '......./......./......./......./.......': '',
            '.....#./....##./.....#./.....#./....###': '1',
            '....###/....#.#/....###/......#/....###': '9',
            '###..../#.#..#./###.###/..#..#./###....': '9+'
        }[glyph.join('/')];
        return red && label !== undefined ? label : null;
    }
    const observe = update => {
        const { tabId, imageData } = update;
        const labels = [ 16, 20, 32 ].map(size => decode(imageData?.[size]));
        const label = labels.every(item => item === labels[0]) ? labels[0] : null;
        if (!(tabId > 0) || (expected.has(tabId) && expected.get(tabId) !== label)) unsafe++;
        creating?.push([ tabId, label ]);
        const sent = native(update);
        Promise.resolve(sent).then(() => images.set(tabId, label), () => images.delete(tabId));
        return sent;
    };
    action.setIcon = observe;
    globalThis.toolbarProbe = {
        read(tabId) { return { attached: action.setIcon === observe, label: images.get(tabId), unsafe }; },
        start() { creating = []; },
        fixed(pairs) {
            expected.clear();
            for (const [ tabId, label ] of pairs) expected.set(tabId, label);
            // A tab's ID is known only after creation. Check the early
            // updates too, including any sent before tabs.create resolved.
            for (const [ tabId, label ] of creating || []) {
                if (expected.has(tabId) && expected.get(tabId) !== label) unsafe++;
            }
            creating = undefined;
        }
    };
    return browserActionWrapper.setIcon === observe;
}

class Run {
    constructor(config, host, origin, scale, observe) {
        this.config = config;
        this.host = host;
        this.origin = origin;
        this.scale = scale;
        this.observe = observe;
        this.expected = { regular: [], incognito: [] };
        this.panels = 0;
        this.switches = 0;
    }
    async show(title, count) {
        if (!this.observe) return;
        console.log('OBSERVE', title, { scale: this.scale, count, yellow: glyphs.get(count) || 'hidden' });
        // Display interval for the human observer only. Never used as a test
        // barrier or a substitute for reading back the action or popup.
        await display(2500);
    }
    eval(fn, args) { return this.worker.evaluate(fn, args); }
    async launch() {
        this.context = await launch(this.config, { headless: !this.observe, scale: this.scale });
        this.context.setDefaultTimeout(10000);
        const target = 'chrome-extension://' + this.config.id + '/background/background_service.js';
        this.worker = this.context.serviceWorkers().find(w => w.url() === target) ||
            await this.context.waitForEvent('serviceworker', { predicate: w => w.url() === target });
        await this.eval(() => backgroundReady);
        await wait(() => this.eval(({ hash, name }) => keepassClient.nativeHostName === name &&
            keepass.databaseHash === hash && keepass.isConnected && keepass.isKeePassXCAvailable,
        { hash: this.host.hash, name: this.config.name }));
        check(this.host.connections === 1);
    }
    async start() {
        mark('disposable profile');
        const dir = path.join(this.config.profile, 'Default');
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, 'Preferences'), JSON.stringify({
            extensions: { pinned_extensions: [ this.config.id ] },
            credentials_enable_service: false, profile: { password_manager_enabled: false }
        }), { flag: 'wx', mode: 0o600 });
        await this.launch();
        mark('incognito grant');
        const settings = await this.context.newPage();
        await settings.goto('chrome://extensions/?id=' + this.config.id);
        const toggle = settings.locator('#allow-incognito cr-toggle');
        if (await toggle.getAttribute('checked') === null) await toggle.click();
        await settings.locator('#allow-incognito cr-toggle[checked]').waitFor();
        await settings.reload();
        await settings.locator('#allow-incognito cr-toggle[checked]').waitFor();
        await this.context.close();
        await wait(() => this.host.connections === 0);
        await this.launch();
        check(await this.eval(() => new Promise(resolve => chrome.extension.isAllowedIncognitoAccess(resolve))));
        this.session = await this.context.browser().newBrowserCDPSession();
        mark('mock association');
        check(await this.eval(() => keepass.associate(null)) === 2);
        await wait(() => this.eval(async () => (await pendingHost.status()).status === 'ready'));
        await this.eval(async () => {
            const { settings } = await chrome.storage.local.get('settings');
            Object.assign(settings, { autoFillSingleEntry: false, autoSubmit: false, autoRetrieveCredentials: true,
                autoCompleteUsernames: false, clearCredentialsTimeout: 300, debugLogging: false,
                showNotifications: false });
            await chrome.storage.local.set({ settings });
            await page.initSettings();
        });
        this.pinned = await this.eval(async () => (await chrome.action.getUserSettings()).isOnToolbar);
        if (this.observe && !this.pinned) {
            console.log('OBSERVE pin the test extension in this disposable browser');
            await wait(() => this.eval(async () => (await chrome.action.getUserSettings()).isOnToolbar));
            this.pinned = true;
        }
        mark('red maintenance input');
        check(await this.eval(observeIcons));
        await this.eval(() => browserAction.setMaintenance({ red: true }));
        for (let i = 0; i < 2; i++) {
            this.host.entries.push({ login: randomUUID(), password: randomUUID(), name: 'Fixture',
                uuid: randomUUID().replaceAll('-', ''), hash: this.host.hash, url: this.origin,
                expired: 'false', reference: false, stringFields: [] });
        }
        const home = await this.context.newPage();
        await home.goto(this.origin + '/match');
        await home.bringToFront();
        this.measured = await home.evaluate(() => window.devicePixelRatio);
        mark('Chrome device scale');
        check(Math.abs(this.measured - this.scale) < 0.01);
        this.match = await this.lookup('/match', false);
    }
    async lookup(route, incognito) {
        let result;
        await wait(async () => {
            result = await this.eval(async ({ url, incognito }) => {
                const tabs = (await chrome.tabs.query({})).filter(t => t.url === url &&
                    t.incognito === incognito && t.status === 'complete');
                if (tabs.length !== 1) return;
                const [ { id, windowId } ] = tabs;
                return { id, windowId, incognito };
            }, { url: this.origin + route, incognito });
            return !!result;
        });
        return result;
    }
    async form(incognito) {
        const route = incognito ? '/private' : '/regular';
        const url = this.origin + route;
        await this.eval(async ({ url, incognito, windowId }) => {
            if (incognito) await chrome.windows.create({ incognito, url, focused: true });
            else await chrome.tabs.create({ url, windowId, active: true });
        }, { url, incognito, windowId: this.match.windowId });
        const tab = await this.lookup(route, incognito);
        const { targetInfos } = await this.session.send('Target.getTargets');
        const targets = targetInfos.filter(t => t.type === 'page' && t.url === url);
        check(targets.length === 1);
        const page = new Toolbar(this.session);
        page.id = (await this.session.send('Target.attachToTarget', { targetId: targets[0].targetId })).sessionId;
        await wait(() => page.evaluate(() => Array.from(document.querySelectorAll('div'))
            .some(el => el.style.all === 'unset')));
        return { ...tab, page };
    }
    async activate(tab) {
        await this.eval(async ({ id, windowId, incognito }) => {
            const target = await chrome.tabs.get(id);
            if (target.windowId !== windowId || incognito !== target.incognito) throw Error('Wrong window');
            await chrome.windows.update(windowId, { focused: true });
            await chrome.tabs.update(id, { active: true });
        }, { id: tab.id, windowId: tab.windowId, incognito: tab.incognito });
        await wait(async () => {
            probe = await this.eval(async id => {
                const target = await chrome.tabs.get(id);
                return { active: target.active, complete: target.status === 'complete',
                    focused: (await chrome.windows.get(target.windowId)).focused };
            }, tab.id);
            return probe.active && probe.complete && probe.focused;
        });
        this.switches++;
    }
    async verify() {
        await wait(() => this.eval(async ({ expected, origin }) => {
            const session = await chrome.storage.session.get(null);
            return Object.entries(expected).every(([ mode, values ]) => {
                const rows = session['registration.' + mode] || [];
                return !session['registration-error.' + mode] && rows.length === values.length && values.every(v => {
                    const row = rows.find(r => r.username === v.username && r.password === v.password);
                    return row?.mode === mode && row.origin === origin && row.route === 'pending' &&
                        row.attempts.length === 1 && row.attempts[0].kind === 'reset' && row.result === 'unconfirmed' &&
                        row.phase === 'idle' && row.expiresAt > Date.now() && row.extended === !!v.extended &&
                        row.expiresAt - row.createdAt === (v.extended ? 1200000 : 600000);
                });
            });
        }, { expected: this.expected, origin: this.origin }));
        check(this.host.writes === 0);
    }
    async submit(tab, count) {
        await this.activate(tab);
        const list = tab.incognito ? this.expected.incognito : this.expected.regular;
        while (list.length < count) {
            const item = sample();
            const point = await tab.page.evaluate(({ username, password }) => {
                const [ user, fresh, repeat ] = document.querySelectorAll('input');
                user.value = username;
                fresh.value = repeat.value = password;
                const button = document.querySelector('button');
                button.scrollIntoView({ block: 'center', behavior: 'instant' });
                const b = button.getBoundingClientRect();
                const x = b.x + b.width / 2, y = b.y + b.height / 2;
                return document.elementFromPoint(x, y) === button ? { x, y } : null;
            }, item);
            check(point);
            for (const type of [ 'mousePressed', 'mouseReleased' ]) {
                await tab.page.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
            }
            list.push(item);
            check(await tab.page.evaluate(() => window.submits) === list.length);
            await this.verify();
        }
    }
    async action(tab, requireMatches = true) {
        const count = tab.incognito ? this.expected.incognito.length : this.expected.regular.length;
        await wait(async () => {
            probe = await this.eval(async ({ id, matches }) => {
                const icon = toolbarProbe.read(id);
                const badge = await chrome.action.getBadgeText({ tabId: id });
                const popup = await chrome.action.getPopup({ tabId: id });
                return { ...icon, badge: matches ? badge === '2' : badge === '',
                    popup: !matches || popup.endsWith('/popups/popup_login.html') };
            }, { id: tab.id, matches: requireMatches });
            return probe.attached && !probe.unsafe && probe.label === glyphs.get(count) && probe.badge && probe.popup;
        });
    }
    async inspect(tab, title, command, locked = false) {
        await this.activate(tab);
        await this.action(tab, !locked);
        const list = tab.incognito ? this.expected.incognito : this.expected.regular;
        await this.show(title, list.length);
        await this.eval(id => chrome.action.openPopup({ windowId: id }), tab.windowId);
        const popup = await new Toolbar(this.session).attach(tab.windowId);
        const other = tab.incognito ? this.expected.regular : this.expected.incognito;
        try {
            await wait(() => popup.evaluate(({ list, other, logins, locked }) => {
                const root = document.querySelector('#recovery');
                if (!root) return false;
                const rows = Array.from(root.querySelectorAll('article'));
                const links = Array.from(document.querySelectorAll('#login-list a'));
                const html = document.body.outerHTML;
                if (list.some(v => html.includes(v.password)) ||
                    other.some(v => html.includes(v.username) || html.includes(v.password))) return false;
                const header = root.querySelector('h2');
                if (list.length && (root.hidden || header?.textContent !== '待保存 · ' + list.length ||
                    header.getBoundingClientRect().top >= innerHeight || header.getBoundingClientRect().bottom <= 0)) {
                    return false;
                }
                if (locked) return rows.length === 0 && !links.length && root.innerText.includes('密码库已锁定') &&
                    !list.some(v => document.body.textContent.includes(v.username));
                const regular = document.querySelector('#credentialsList');
                return links.length === 2 && logins.every(login => links.some(a => a.textContent.includes(login))) &&
                    rows.length === list.length && (list.length ?
                        !!(root.compareDocumentPosition(regular) & Node.DOCUMENT_POSITION_FOLLOWING) &&
                        list.every(v => rows.some(row => row.dataset.kind === 'reset' &&
                            row.querySelector('.account')?.textContent === v.username &&
                            row.innerText.includes('已延长一次') === !!v.extended)) : root.hidden);
            }, { list, other, locked, logins: this.host.entries.map(e => e.login) }));
            this.panels++;
            await this.show('popup', list.length);
            if (command === 'extend') {
                check(list.length === 1 && tab.incognito);
                await popup.click('延长 10 分钟');
                await popup.has('已延长一次');
                list[0].extended = true;
            } else if (command === 'clear') {
                await popup.click('清空本模式');
                await popup.click('确认清空本模式');
                list.length = 0;
                await wait(() => popup.evaluate(() => document.querySelector('#recovery')?.hidden === true));
            }
            await this.verify();
        } finally {
            await popup.close();
        }
    }
    async internal(parent, newTab) {
        mark((parent.incognito ? 'private' : 'regular') + (newTab ? ' new tab' : ' internal tab'));
        const id = await this.eval(async ({ windowId, newTab }) => {
            const options = { windowId, active: true };
            // Chrome sends its extension manager to a regular window even
            // when it is opened from private browsing. Use an internal page
            // that stays in its owning window and has no account content.
            if (!newTab) options.url = 'chrome://dino/';
            return (await chrome.tabs.create(options)).id;
        }, { windowId: parent.windowId, newTab });
        const tab = { id, windowId: parent.windowId, incognito: parent.incognito };
        await this.activate(tab);
        await this.action(tab, false);
        await this.show(newTab ? 'new tab' : 'internal tab', tab.incognito ? 1 : 12);
        return tab;
    }
    async switchesBetweenModes() {
        mark('stable counts while switching');
        await this.eval(() => toolbarProbe.start());
        const regular = await this.internal(this.match, true);
        const internal = await this.internal(this.match, false);
        const incognito = await this.internal(this.private, true);
        const privateInternal = await this.internal(this.private, false);
        const tabs = [ this.match, this.private, regular, privateInternal, internal, incognito ];
        // Also reject a transient setIcon call with the wrong mode during
        // switches. This cannot detect an OS/compositor-only flash.
        await this.eval(pairs => toolbarProbe.fixed(pairs), tabs.map(t => [ t.id, t.incognito ? '1' : '9+' ]));
        for (const [ index, tab ] of tabs.entries()) {
            mark('stable counts while switching ' + index);
            await this.activate(tab);
            await this.action(tab, tab === this.match || tab === this.private);
            await this.show(tab.incognito ? 'incognito' : 'regular', tab.incognito ? 1 : 12);
        }
        await this.eval(() => toolbarProbe.fixed([]));
        await this.verify();
    }
    async run() {
        await this.start();
        mark('regular zero');
        await this.inspect(this.match, stage);
        mark('regular reset form');
        const form = await this.form(false);
        mark('private reset form');
        this.private = await this.form(true);
        await this.submit(this.private, 1);
        await this.inspect(this.private, stage);
        for (const count of [ 1, 9, 10, 12 ]) {
            mark('regular submissions ' + count);
            await this.submit(form, count);
            mark('regular count ' + count);
            await this.inspect(this.match, stage);
        }
        await this.switchesBetweenModes();
        mark('private extension');
        await this.inspect(this.private, stage, 'extend');
        mark('regular clear');
        await this.inspect(this.match, stage, 'clear');
        await this.action(this.match);
        mark('private after regular clear');
        await this.inspect(this.private, stage);
        // A real lock invalidates login material. Do not inject two stale
        // matches to fake coexistence with a lock. Check the redacted panel.
        mark('locked private');
        this.host.locked = true;
        await wait(() => this.eval(() => keepass.isDatabaseClosed && keepass.isKeePassXCAvailable));
        await this.inspect(this.private, stage, null, true);
        mark('final counts');
        check(this.host.entries.length === 2 && this.host.reads > 0 && this.host.writes === 0);
        return { chrome: this.context.browser().version(), requestedScale: this.scale, measuredScale: this.measured,
            pinned: this.pinned, counts: [ 0, 1, 9, 10, 12 ], matches: 2, maintenance: 'red',
            panels: this.panels, switches: this.switches, regular: this.expected.regular.length,
            incognito: this.expected.incognito.length, writes: this.host.writes, visual: 'manual' };
    }
}

async function main() {
    const args = process.argv.slice(2);
    const observe = args[0] === '--observe';
    if (observe) args.shift();
    check(process.env.M1_HEADLESS === (observe ? '0' : '1'));
    check(args.length <= 1 && [ '1', '1.25', '2' ].includes(args[0] || '1'));
    const tmp = fs.realpathSync(fs.mkdtempSync('/tmp/kpxc-toolbar-'));
    let server, host, run;
    try {
        server = await site();
        host = await createHost(tmp);
        host.outcome = 'failed';
        run = new Run(prepare(tmp, host.proxy, false), host, server.origin, Number(args[0] || '1'), observe);
        return await run.run();
    } finally {
        try {
            await run?.context?.close();
        } finally {
            try {
                await Promise.all([ host?.close(), server?.close() ]);
            } finally {
                fs.rmSync(tmp, { recursive: true, force: true });
            }
        }
    }
}

if (require.main === module) {
    main().then(summary => console.log('PASS AC-027 API subset', summary)).catch(error => {
        console.error('FAIL AC-027 API subset', stage, probe, error.name, error.stack?.match(/toolbar\.cjs:\d+/g));
        process.exitCode = 1;
    });
}
