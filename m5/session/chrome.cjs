'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { channel } = require('node:diagnostics_channel');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { chromium } = require('@playwright/test');
const { Lab, Toolbar, root, wait } = require('../../m1/browser.cjs');
const { id, canLoad } = require('../../m1/identity.cjs');
const { checkRunningCode } = require('../../m4/integration/browser.cjs');
const { checkTree } = require('../../m4/engine/releases.cjs');
const { exists } = require('../../m4/engine/store.cjs');
const { need, check, preflight } = require('./safety.cjs');

const manager = 'chrome://extensions/';
const flags = [
    '--headless=new', '--enable-automation', '--remote-debugging-pipe', '--disable-background-networking',
    '--disable-breakpad', '--disable-crash-reporter', '--disable-component-update', '--disable-default-apps',
    '--disable-component-extensions-with-background-pages', '--disable-search-engine-choice-screen',
    '--disable-save-password-bubble', '--no-first-run', '--no-default-browser-check', '--disable-sync',
    '--disable-background-mode', '--no-proxy-server', '--password-store=basic', '--use-mock-keychain',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--profile-directory=Default'
];

function binary(input, expected) {
    const file = fs.realpathSync.native(input.chrome || chromium.executablePath());
    need(fs.lstatSync(file).isFile(), 'testing-binary');
    if (process.platform === 'darwin') {
        need(file.endsWith('/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'), 'testing-only');
    } else {
        need(path.basename(file).toLowerCase() === 'chrome.exe', 'testing-only');
        const probe = spawnSync(path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
            ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
                '$i=[Diagnostics.FileVersionInfo]::GetVersionInfo($env:M5_CFT); ' +
                'if($i.ProductName -notmatch "Chrome for Testing"){exit 1}; ' +
                'Write-Output "$($i.FileMajorPart).$($i.FileMinorPart).$($i.FileBuildPart).$($i.FilePrivatePart)"'],
            { env: { ...process.env, M5_CFT: file }, windowsHide: true,
                timeout: 15000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
        need(probe.status === 0 && probe.stdout.trim() === expected, 'testing-only');
    }
    return file;
}

const enabled = el => !el.disabled && !el.hasAttribute('disabled') &&
    !el.getRootNode().host?.disabled && el.getAttribute('aria-disabled') !== 'true';
function allowed(profile) {
    return profile.canLoadUnpacked === true && profile.isChildAccount === false &&
        profile.isIncognitoAvailable === true && profile.isDeveloperModeControlledByPolicy === false;
}
async function toggle(page, selector, first) {
    const control = page.locator(selector);
    await control.waitFor({ state: 'visible' });
    need(await control.evaluate(enabled), 'managed-toggle');
    if (!await control.evaluate(el => el.checked)) {
        check(first, 'settings-not-retained');
        await control.click();
    }
    await page.locator(selector + '[checked]').waitFor({ state: 'visible' });
}

class Chrome {
    constructor(input, lab, server, report) {
        Object.assign(this, { input, lab, server, report, markers: [], leaks: 0, positives: 0, launches: 0 });
        this.token = randomUUID();
        this.rules = ['ignoreFull', 'ignoreNormal'].map(ignore => ({ ignore, url: server.origin + '/' + ignore }));
    }
    eval(fn, args) { return this.worker.evaluate(fn, args); }
    panel(windowId) { return Lab.prototype.panel.call(this, windowId); }
    card() { return this.manager.locator('extensions-item[id="' + id + '"]'); }
    async targets() {
        return (await this.session.send('Target.getTargets')).targetInfos
            .filter(t => t.type === 'service_worker' && t.url.startsWith(root));
    }
    async open() {
        this.step = 'isolated-launch';
        const { profile, lock, extension, files } = this.lab;
        this.lab.verify();
        need(!this.context && !this.child && !exists(lock), 'profile-busy');
        const expected = preflight(this.input);
        const executable = binary(this.input, expected);
        const user = '--user-data-dir=' + profile;
        const events = channel('tracing:child_process.spawn:end');
        const capture = ({ process: child }) => {
            if (child.spawnfile === executable && child.spawnargs.includes(user)) this.child = child;
        };
        events.subscribe(capture);
        try {
            this.context = await chromium.launchPersistentContext(profile, {
                channel: 'chromium', executablePath: executable, headless: true, chromiumSandbox: true,
                ignoreDefaultArgs: true, args: [...flags, user, 'data:,'], acceptDownloads: false,
                timeout: 35000, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false
            });
        } finally { events.unsubscribe(capture); }
        const browser = this.context.browser();
        this.context.setDefaultTimeout(12000);
        this.context.on('console', message => this.scan(message.text()));
        this.context.on('weberror', event => this.scan(event.error().message));
        await this.context.route(/^https?:/, route => route.request().url().startsWith(this.server.origin + '/') ?
            route.continue() : route.abort('blockedbyclient'));
        this.session = await browser.newBrowserCDPSession();
        this.step = 'isolated-binding';
        const processes = (await this.session.send('SystemInfo.getProcessInfo')).processInfo.filter(p => p.type === 'browser');
        const args = (await this.session.send('Browser.getBrowserCommandLine')).arguments;
        need(this.child?.pid > 0 && processes.length === 1 && processes[0].id === this.child.pid &&
            args.filter(a => a.startsWith('--user-data-dir=')).length === 1 && args.includes(user) &&
            args.includes('--remote-debugging-pipe') && args.includes('--headless=new') &&
            !args.some(a => /^--(load-extension|disable-extensions|enable-unsafe-extension-debugging|no-sandbox|remote-debugging-port)/.test(a)) &&
            (!expected || browser.version() === expected), 'unexpected-process');
        const page = this.manager = await this.context.newPage();
        await page.goto('chrome://version/');
        const actual = (await page.locator('#profile_path').textContent()).trim();
        need(path.relative(path.join(profile, 'Default'), actual) === '', 'unexpected-profile');
        this.step = 'chrome-policy';
        await page.goto('chrome://policy/');
        const rows = page.locator('policy-row');
        await rows.first().waitFor({ state: 'attached' });
        // Do not export policy names or values. Any effective policy requires review.
        const unconfigured = await rows.evaluateAll(items => items.length > 0 && items.every(item => item.hidden));
        need(unconfigured, 'active-chrome-policy');
        await page.goto(manager);
        const first = ++this.launches === 1;
        const config = () => page.evaluate(() => new Promise(done => chrome.developerPrivate.getProfileConfiguration(done)));
        const ids = () => page.evaluate(async () => (await chrome.management.getAll())
            .filter(e => e.type === 'extension').map(e => e.id));
        need(allowed(await config()) && (await ids()).every(key => !first && key === id), 'managed-or-external-extension');
        this.step = 'developer-mode';
        await toggle(page, '#devMode', first);
        await page.reload();
        const load = page.locator('#loadUnpacked');
        await load.waitFor({ state: 'visible' });
        const p = await config();
        need(allowed(p) && canLoad({ developerMode: p.inDeveloperMode, unpackedAllowed: await load.evaluate(enabled),
            officialEnabled: !(await ids()).every(key => key === id), nativeAllowed: unconfigured }), 'developer-policy');
        this.report('PREFLIGHT', { chrome: browser.version(), launch: this.launches, isolated: true, managed: false,
            developerMode: true, canLoadUnpacked: true, windowsProof: Boolean(expected) });
        this.step = 'install-checked-unpacked';
        checkTree(extension, files);
        const retained = (await ids()).includes(id);
        if (!retained) {
            preflight(this.input);
            const result = await this.session.send('Extensions.loadUnpacked', { path: extension });
            check(result.id === id, 'installed-id');
        }
        await this.card().waitFor({ state: 'attached' });
        await wait(() => this.card().evaluate((e, version) => e.data.state === 'ENABLED' &&
            e.data.version === version, this.lab.version));
        check(path.relative(await this.card().evaluate(e => e.data.path), extension) === '' &&
            (await ids()).length === 1, 'single-installed-source');
        this.step = 'incognito-pin';
        await page.goto(manager + '?id=' + id);
        await page.bringToFront();
        for (const key of ['allow-incognito', 'pin-to-toolbar']) await toggle(page, '#' + key + ' cr-toggle', first);
        await page.reload();
        for (const key of ['allow-incognito', 'pin-to-toolbar']) await toggle(page, '#' + key + ' cr-toggle', false);
        await page.goto(manager);
        this.report('INSTALL', { retained, enabled: 1, manualPicker: false, pinnedToggle: true, incognitoToggle: true });
        // As in M2, the reload caused by the grant must finish before the
        // measured run. Start from a fresh process with both UI grants set.
        if (first) {
            await this.close();
            return this.open();
        }
        await this.bind(this.launches === 2);
    }
    async bind(first) {
        this.step = 'running-script-check';
        const match = worker => worker.url() === root + this.lab.script;
        // Enabling incognito reloads the worker. Wait for the one live,
        // initialized generation, never issue a submission to a stale one.
        await wait(async () => {
            const workers = this.context.serviceWorkers().filter(match);
            if (workers.length !== 1) return false;
            const [worker] = workers;
            const ready = await worker.evaluate(async () => {
                if (typeof backgroundReady === 'undefined') return false;
                await backgroundReady;
                return new Promise(done => chrome.extension.isAllowedIncognitoAccess(done));
            }).catch(() => false);
            if (ready) this.worker = worker;
            return ready;
        });
        await checkRunningCode(this.context, this.lab.script, this.lab.files);
        const controls = await this.eval(async () => ({
            id: chrome.runtime.id, version: chrome.runtime.getManifest().version,
            pinned: (await chrome.action.getUserSettings()).isOnToolbar,
            incognito: await new Promise(done => chrome.extension.isAllowedIncognitoAccess(done)),
            permission: await chrome.notifications.getPermissionLevel()
        }));
        check(controls.id === id && controls.version === this.lab.version && controls.pinned && controls.incognito,
            'loaded-identity-or-permissions');
        need(['granted', 'denied'].includes(controls.permission), 'notification-permission');
        this.report('LOADED', { version: controls.version, parsedCode: true, pinned: controls.pinned,
            incognito: controls.incognito, notificationPermission: controls.permission, osDisplay: 'BLOCKED' });
        this.step = 'disconnected';
        await wait(() => this.eval(async () => (await pendingHost.status()).status === 'disconnected' &&
            !keepass.isConnected && !keepassClient.nativePort));
        this.step = 'settings-or-residue';
        if (first) {
            await this.eval(async ({ rules, token }) => {
                const { settings } = await chrome.storage.local.get('settings');
                await chrome.storage.local.set({ m5Profile: token, settings: { ...settings, debugLogging: true,
                    autoSubmit: false, autoFillSingleEntry: false, sitePreferences: rules } });
                await page.initSettings();
            }, { rules: this.rules, token: this.token });
        }
        const empty = await this.eval(async ({ token, rules, markers }) => {
            const session = await chrome.storage.session.get(null);
            const local = await chrome.storage.local.get(null);
            const sync = await chrome.storage.sync.get(null);
            const all = JSON.stringify([session, local, sync]);
            const valid = settings => settings.debugLogging && settings.connectionMethod === 'nativemessaging' &&
                JSON.stringify(settings.sitePreferences) === JSON.stringify(rules);
            return local.m5Profile === token && valid(local.settings) && valid(page.settings) &&
                !markers.some(m => all.includes(m)) && Object.entries(session).every(([key, value]) =>
                    ['registration-error.regular', 'registration-error.incognito'].includes(key) && value === false);
        }, { token: this.token, rules: this.rules, markers: this.markers });
        check(empty, 'settings-or-session-residue');
        await wait(() => this.eval(async () => !(await chrome.alarms.get('registration-expiry')) &&
            !pendingSession.count('regular') && !pendingSession.count('incognito')));
        await this.observeConsole();
        this.home = this.context.pages().find(p => p !== this.manager &&
            ['data:,', this.server.origin + '/home'].includes(p.url())) ||
            await this.context.newPage();
        await this.home.goto(this.server.origin + '/home');
        await this.home.bringToFront();
        const tab = await this.eval(async url => {
            const tab = (await chrome.tabs.query({})).find(t => !t.incognito && t.url === url);
            return tab && { id: tab.id, windowId: tab.windowId, incognito: false };
        }, this.home.url());
        need(tab?.id > 0, 'regular-window');
        this.regular = tab;
    }
    scan(text) { if (this.markers.some(v => text.includes(v))) this.leaks++; }
    async observeConsole() {
        this.step = 'worker-console';
        const targets = await this.targets();
        need(targets.length === 1, 'one-worker');
        const cdp = new Toolbar(this.session);
        cdp.id = (await this.session.send('Target.attachToTarget', { targetId: targets[0].targetId })).sessionId;
        const before = this.positives;
        this.session.on('Target.receivedMessageFromTarget', ({ sessionId, message }) => {
            if (sessionId !== cdp.id) return;
            const event = JSON.parse(message);
            if (['Runtime.consoleAPICalled', 'Runtime.exceptionThrown', 'Log.entryAdded'].includes(event.method)) {
                this.scan(message);
                if (message.includes('m5-console-control')) this.positives++;
            }
        });
        await cdp.send('Runtime.enable', {});
        await this.eval(() => logDebug('m5-console-control'));
        await wait(() => this.positives > before);
    }
    async reload() {
        this.step = 'toolbar-reload';
        const [target] = await this.targets();
        await this.manager.bringToFront();
        const button = this.card().locator('#dev-reload-button');
        need(await button.evaluate(enabled), 'reload-managed');
        preflight(this.input);
        await button.click();
        await wait(async () => !(await this.targets()).some(t => t.targetId === target.targetId));
        await this.bind(false);
    }
    async close() {
        if (!this.context) return;
        const browser = this.context.browser();
        const child = this.child;
        await this.context.close();
        await wait(() => !browser.isConnected() && !exists(this.lab.lock) && child?.exitCode === 0 &&
            !child.signalCode && !child.killed);
        this.lab.verify();
        checkTree(this.lab.extension, this.lab.files);
        this.child = this.context = this.worker = null;
    }
}
module.exports = { Chrome, allowed };
