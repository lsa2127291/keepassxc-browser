'use strict';

// M1_HEADLESS=1 M1_OUTPUT=<absolute isolated build> node m4/observer/toolbar.cjs 1.25
// M1_HEADLESS=0 M1_OUTPUT=<same> node m4/observer/toolbar.cjs --observe 1.25
// Repeat for 1 and 2. No screenshots, traces, videos or recorded form data.
// Controlled boundaries: M2 mock KeePassXC, public REST responses and the
// device state behind exchange(). Chrome itself starts the real C-008 host.
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { compileFunction } = require('node:vm');
const { randomUUID } = require('node:crypto');
const { prepare } = require('../../m2/compat.cjs');
const { Lab, Toolbar, root, wait } = require('../../m1/browser.cjs');
const { createHost } = require('../../m1/mock.cjs');
const { fixture, action } = require('./fixture.cjs');
const { view } = require('../engine/health.cjs');
const { poll } = require('../observer.cjs');

// The unchanged AC-027 executable has no exports. Give its local page object
// a CommonJS export in memory, without editing a single fixture assertion.
// Override start() so its controlled red input is never executed.
const original = require.resolve('../../m2/toolbar.cjs');
const { Run, site, phase } = compileFunction(fs.readFileSync(original, 'utf8') +
    '\nreturn { Run, site, phase: () => ({stage, probe}) };', ['require', 'module'], { filename: original })(
    createRequire(original), {});
const check = ok => { if (!ok) throw Error('Chrome observation failed'); };
const hour = 3600000;
let stage = 'preflight';

function channel(tmp, config) {
    const file = path.join(tmp, 'view.json');
    const events = path.join(tmp, 'events');
    const write = (path, text, mode = 0o600) => fs.writeFileSync(path, text, { flag: 'wx', mode });
    const copy = name => {
        const dest = path.join(tmp, name);
        fs.mkdirSync(path.dirname(dest), { mode: 0o700 });
        fs.copyFileSync(path.join(__dirname, '../..', name), dest, fs.constants.COPYFILE_EXCL);
        return dest;
    };
    const executable = copy('m4/host.cjs');
    copy('m1/identity.json');
    // Replace only the updater behind exchange, in a throwaway test root.
    // The independently computed display state never contains a candidate.
    write(path.join(tmp, 'm4/updater.cjs'), [
        "const fs = require('node:fs'), path = require('node:path');",
        "exports.exchange = async (root, report) => {",
        "    const label = report.type === 'health' ? (report.ready ? 'ready' : 'failed') : report.allowed ? 'allow' : 'hold';",
        "    fs.appendFileSync(path.join(root, 'events'), label + '\\n');",
        "    return JSON.parse(fs.readFileSync(path.join(root, 'view.json')));",
        "};"
    ].join('\n'));
    write(events, '');
    const program = path.join(tmp, 'maintenance');
    const quote = arg => "'" + arg.replaceAll("'", "'\\''") + "'";
    write(program, '#!/bin/sh\nexec ' + [process.execPath, executable, tmp].map(quote).join(' ') + ' "$@"\n', 0o700);
    const name = 'org.keepassxc.browser_maintenance';
    write(path.join(config.profile, 'NativeMessagingHosts', name + '.json'), JSON.stringify({
        name, path: program, type: 'stdio', description: 'M4 AC-035', allowed_origins: ['chrome-extension://' + config.id + '/']
    }));
    const source = fixture(Date.now() - 8 * hour).faults();
    const state = { installError: true, pending: { reviewKey: null }, approval: null };
    return {
        source, state,
        events() { return fs.readFileSync(events, 'utf8').split('\n').filter(Boolean); },
        async update() {
            state.observer = await poll(state.observer, source);
            const data = view(state);
            write(file + '.new', JSON.stringify(data));
            fs.renameSync(file + '.new', file);
            source.now += hour;
            this.checkedAt = data.checkedAt;
        }
    };
}

// Decode actual setIcon calls before passing them on to Chrome. Keep just
// the dot and label (including very early calls during tabs.create).
async function installProbe() {
    const api = browser.action;
    const native = api.setIcon.bind(api);
    const expected = new Map(), icons = new Map();
    let unsafe = 0, notifications = 0, creating, invalid;
    function decode(image) {
        if (!image) return null;
        const { width, data } = image;
        const at = n => Math.floor((n + 0.5) * width / 16);
        const rgb = (x, y) => {
            const p = (at(y) * width + at(x)) * 4;
            return (data[p] << 16) | (data[p + 1] << 8) | data[p + 2];
        };
        const dot = ({ 0xef3535: 'red', 0xff9618: 'orange', 0x238bff: 'blue' })[rgb(3, 3)] || 'none';
        const glyph = [];
        for (let y = 1; y <= 5; ++y) {
            let row = '';
            for (let x = 8; x <= 14; ++x) row += rgb(x, y) === 0xffe236 ? '#' : '.';
            glyph.push(row);
        }
        const label = {
            '......./......./......./......./.......': '',
            '.....#./....##./.....#./.....#./....###': '1',
            '....###/......#/....###/....#../....###': '2',
            '....###/......#/....###/......#/....###': '3',
            '....#.#/....#.#/....###/......#/......#': '4',
            '....###/....#../....###/......#/....###': '5',
            '....###/....#../....###/....#.#/....###': '6',
            '....###/......#/.....#./.....#./.....#.': '7',
            '....###/....#.#/....###/....#.#/....###': '8',
            '....###/....#.#/....###/......#/....###': '9',
            '###..../#.#..#./###.###/..#..#./###....': '9+'
        }[glyph.join('/')];
        if (label === undefined) invalid = glyph.join('/');
        return label === undefined ? null : { dot, label };
    }
    const observe = update => {
        const { tabId, path, imageData } = update;
        const variants = [16, 20, 32].map(size => decode(imageData?.[size]));
        const first = variants[0];
        const value = path ? { label: '', dot: 'none' } :
            variants.every(v => v && v.label === first?.label && v.dot === first.dot) && first;
        if (!value || !(tabId > 0) || (expected.has(tabId) && expected.get(tabId) !== value.label)) unsafe++;
        creating?.push([tabId, value?.label]);
        const sent = native(update);
        Promise.resolve(sent).then(() => icons.set(tabId, value), () => icons.delete(tabId));
        return sent;
    };
    api.setIcon = observe;
    const reject = async () => { ++notifications; throw Error('No notifications in this profile'); };
    chrome.notifications.create = reject;
    browser.notifications.create = reject;
    globalThis.toolbarProbe = {
        read(id) { return { ...icons.get(id), attached: api.setIcon === observe, unsafe, notifications, invalid }; },
        start() { creating = []; },
        fixed(pairs) {
            expected.clear();
            for (const [id, label] of pairs) expected.set(id, label);
            for (const [id, label] of creating || []) {
                if (expected.has(id) && expected.get(id) !== label) unsafe++;
            }
            creating = undefined;
        }
    };
    return browserActionWrapper.setIcon === observe && chrome.notifications.create === reject &&
        browser.notifications.create === reject && !Object.keys(await chrome.notifications.getAll()).length;
}

const labels = {
    conflict: '合并冲突', checks: '构建或检查未通过', install: '安装失败',
    stopped: '任务未运行', approval: '待批准', installable: '待安装', offline: '待联网核对'
};

class Maintenance extends Run {
    async close() {
        await this.context?.close();
        await wait(() => this.host.connections === 0);
    }

    async pin() {
        stage = 'isolated pinning or browser policy';
        const pinned = () => this.eval(async () => (await chrome.action.getUserSettings()).isOnToolbar);
        if (!await pinned()) {
            const manager = await this.context.newPage();
            try {
                await manager.goto('chrome://extensions/?id=' + this.config.id);
                const toggle = manager.locator('#pin-to-toolbar cr-toggle');
                await toggle.waitFor({ state: 'visible' });
                if (!await toggle.evaluate(el => el.checked)) {
                    check(await toggle.isEnabled() && await toggle.evaluate(el =>
                        !el.disabled && !el.getRootNode().host.disabled && el.getAttribute('aria-disabled') !== 'true'));
                    await toggle.click();
                }
                await manager.locator('#pin-to-toolbar cr-toggle[checked]').waitFor();
                await wait(pinned);
            } finally {
                await manager.close();
            }
        }
        this.pinned = await pinned();
        check(this.pinned);
    }

    async start() {
        this.dots = [];
        this.expectedDot = 'red';
        stage = 'test profile';
        const dir = path.join(this.config.profile, 'Default');
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, 'Preferences'), JSON.stringify({
            credentials_enable_service: false, profile: { password_manager_enabled: false }
        }), { flag: 'wx', mode: 0o600 });
        await this.launch();
        await Lab.prototype.allowPrivate.call(this);
        this.session = await this.context.browser().newBrowserCDPSession();
        stage = 'establish real host';
        await wait(() => this.channel.events().includes('allow') && this.channel.events().includes('ready'));
        check(await this.eval(installProbe));
        check(await this.eval(() => keepass.associate(null)) === 2);
        await wait(() => this.eval(async () => (await pendingHost.status()).status === 'ready'));
        await this.eval(async () => {
            const { settings } = await chrome.storage.local.get('settings');
            Object.assign(settings, { autoFillSingleEntry: false, autoSubmit: false, autoRetrieveCredentials: true,
                autoCompleteUsernames: false, clearCredentialsTimeout: 300, debugLogging: false });
            await chrome.storage.local.set({ settings });
            await page.initSettings();
        });
        await this.pin();
        for (let i = 0; i < 2; ++i) {
            this.host.entries.push({ login: randomUUID(), password: randomUUID(), name: 'Fixture',
                uuid: randomUUID().replaceAll('-', ''), hash: this.host.hash, url: this.origin,
                expired: 'false', reference: false, stringFields: [] });
        }
        this.home = await this.context.newPage();
        await this.home.goto(this.origin + '/match');
        await this.home.bringToFront();
        this.measured = await this.home.evaluate(() => window.devicePixelRatio);
        check(Math.abs(this.measured - this.scale) < 0.01);
        this.match = await this.lookup('/match', false);
        stage = 'original AC-027';
    }

    async action(tab, matches = true) {
        await super.action(tab, matches);
        await wait(() => this.eval(({ id, dot }) => {
            const sample = toolbarProbe.read(id);
            return sample.dot === dot && !sample.unsafe && !sample.notifications;
        }, { id: tab.id, dot: this.expectedDot }));
    }

    async review(dot, codes) {
        stage = 'maintenance ' + codes.join(',');
        await this.activate(this.match);
        // A cold worker re-populates the official login popup asynchronously.
        // Opening the default popup first cannot morph it into a login popup.
        await super.action(this.match);
        const before = this.channel.events().length;
        await this.eval(id => chrome.action.openPopup({ windowId: id }), this.match.windowId);
        const popup = await new Toolbar(this.session).attach(this.match.windowId);
        try {
            await wait(() => this.channel.events().length > before);
            await wait(() => popup.evaluate(({ codes, labels, checkedAt }) => {
                const box = document.querySelector('#maintenance');
                const list = document.querySelector('#recovery');
                const header = list?.querySelector('h2');
                if (!box || box.hidden || !header || header.textContent !== '待保存 · 12' ||
                    header.getBoundingClientRect().top >= innerHeight || header.getBoundingClientRect().bottom <= 0 ||
                    !(list.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING) ||
                    list.querySelectorAll('article').length !== 12 || document.querySelectorAll('#login-list a').length !== 2 ||
                    !box.innerText.includes('本机版本 ' + chrome.runtime.getManifest().version) ||
                    box.querySelector('time')?.dateTime !== new Date(checkedAt).toISOString()) return false;
                const rows = Array.from(box.querySelectorAll('p[data-code]'));
                return rows.length === codes.length && codes.every(code => rows.some(row => {
                    if (row.dataset.code !== code || row.querySelector('strong')?.textContent !== labels[code] ||
                        !row.querySelector('span')?.textContent) return false;
                    const id = { checks: 'actions/runs/21', conflict: 'pull/9', approval: 'actions/runs/34' }[code];
                    const link = row.querySelector('a');
                    return id ? link?.href === 'https://github.com/fixture/isolated/' + id &&
                        link.rel === 'noopener noreferrer' : !link;
                }));
            }, { codes, labels, checkedAt: this.channel.checkedAt }));
            this.expectedDot = dot;
            await this.action(this.match);
            this.dots.push(dot);
            this.panels++;
            await this.show('维护 ' + dot, 12);
        } catch (error) {
            const status = await popup.evaluate(() => ({
                entries: document.querySelectorAll('#recovery article').length,
                logins: document.querySelectorAll('#login-list a').length,
                issues: document.querySelectorAll('#maintenance [data-code]').length,
                hasHeader: Boolean(document.querySelector('#recovery h2')),
                revoked: Boolean(document.querySelector('#recovery')?.dataset.revoked)
            })).catch(() => null);
            console.error('Panel counters', status);
            throw error;
        } finally {
            await popup.close();
        }
        await this.verify();
    }

    async switchesBetweenModes() {
        await super.switchesBetweenModes();
        const { source, state } = this.channel;
        const all = ['conflict', 'checks', 'install', 'stopped', 'approval', 'installable'];
        await this.review('red', all);
        source.online = false;
        await this.channel.update();
        await this.review('red', [...all, 'offline']);
        stage = 'cold background while offline';
        // AC-027 scrolls the submit button into view. At 2x that can leave
        // the form's top above the viewport. The official field detector
        // intentionally ignores such a form on a subsequent cold lookup.
        const visible = await this.private.page.evaluate(() => {
            const form = document.querySelector('form');
            const before = form.getBoundingClientRect().top;
            window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
            return { clipped: before < 0, topVisible: form.getBoundingClientRect().top >= 0 };
        });
        check(visible.topVisible);
        this.repositioned = visible.clipped;
        const probe = await this.eval(id => toolbarProbe.read(id), this.match.id);
        check(!probe.notifications && !probe.unsafe);
        const before = this.channel.events().length;
        await Lab.prototype.stopWorker.call(this);
        await this.home.reload();
        this.worker = await Lab.prototype.worker.call(this);
        await wait(() => this.eval(() => !globalThis.toolbarProbe && chrome.runtime.getURL('') ===
            'chrome-extension://' + chrome.runtime.id + '/'));
        check(this.worker.url().startsWith(root));
        check(await this.eval(installProbe));
        await wait(() => this.channel.events().slice(before).includes('ready') &&
            this.channel.events().slice(before).includes('hold'));
        await this.eval(() => backgroundReady);
        await wait(() => this.eval(() => !keepass.reconnecting && keepass.isConnected &&
            keepass.isKeePassXCAvailable && !keepass.isDatabaseClosed && Boolean(keepass.isAssociated())));
        const reads = this.host.reads;
        await this.home.reload();
        stage = 'fresh cold worker match list';
        await wait(async () => {
            this.cold = await this.eval(id => ({
                list: tabs.getTabFromId(id)?.loginList.length,
                active: tabs.currentTabId === id
            }), this.match.id);
            // currentTabId is an opportunistic cache, not the panel's routing
            // authority. Require two fresh matches here and in the real popup.
            return this.host.reads > reads && this.cold.list === 2;
        });
        await this.review('red', [...all, 'offline']);
        source.online = true;
        source.pull.mergeable = true;
        source.pull.mergeable_state = 'clean';
        source.gate = [action('gate', source.now)];
        await this.channel.update();
        await this.review('red', ['install', 'stopped', 'approval', 'installable']);
        state.installError = false;
        await this.channel.update();
        await this.review('orange', ['stopped', 'approval', 'installable']);
        source.sync = [action('sync', source.now)];
        await this.channel.update();
        await this.review('blue', ['approval', 'installable']);
        source.release = [action('release', source.now)];
        await this.channel.update();
        await this.review('blue', ['installable']);
        state.pending = null;
        await this.channel.update();
        await this.review('none', []);
        stage = 'post-recovery AC-027';
        // Activation itself restores the private tab's official login list.
        // Reloading during that request can cause the document to disappear
        // before Chrome finishes dispatching its result.
        await this.activate(this.private);
        await this.action(this.private);
        await this.verify();
    }
}

async function main() {
    const args = process.argv.slice(2);
    const observe = args[0] === '--observe';
    if (observe) args.shift();
    check(process.env.M1_HEADLESS === (observe ? '0' : '1'));
    check(args.length <= 1 && ['1', '1.25', '2'].includes(args[0] || '1'));
    const tmp = fs.realpathSync(fs.mkdtempSync('/tmp/kpxc-m4-toolbar-'));
    let host, server, run;
    try {
        server = await site();
        host = await createHost(tmp);
        host.outcome = 'failed';
        const config = prepare(tmp, host.proxy, false);
        run = new Maintenance(config, host, server.origin, Number(args[0] || '1'), observe);
        run.channel = channel(tmp, config);
        await run.channel.update();
        const summary = await run.run();
        const events = run.channel.events();
        const current = await run.eval(id => toolbarProbe.read(id), run.private.id);
        check(!current.notifications && !current.unsafe && events.includes('hold') && !events.includes('failed'));
        return { ...summary, maintenance: run.dots, notifications: current.notifications, repositioned: run.repositioned,
            coldWorker: true, native: true, controlled: ['REST', 'updater state', 'KeePassXC'] };
    } finally {
        if (stage === 'fresh cold worker match list') console.error('Cold worker counters', run?.cold);
        try { await run?.close(); } finally {
            try { await Promise.all([host?.close(), server?.close()]); } finally {
                fs.rmSync(tmp, { recursive: true, force: true });
            }
        }
    }
}

if (require.main === module) {
    main().then(summary => console.log('PASS AC-035 API subset', JSON.stringify(summary))).catch(error => {
        console.error('FAIL AC-035 API subset', stage, phase(), error.name, error.stack?.match(/toolbar\.cjs:\d+/g));
        process.exitCode = 1;
    });
}
