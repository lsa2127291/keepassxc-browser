'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { channel } = require('node:diagnostics_channel');
const { setTimeout: pause } = require('node:timers/promises');
const { chromium } = require('playwright');
const { checkRunningCode } = require('../../m4/integration/browser.cjs');
const { checkTree } = require('../../m4/engine/releases.cjs');
const { exists, write } = require('../../m4/engine/store.cjs');
const { custom, official, check, need, emit, within, until, fileId } = require('./kit.cjs');
const { inspect } = require('./windows.cjs');

const manager = 'chrome://extensions/';
const prefix = id => 'chrome-extension://' + id + '/';
const allowed = el => !el.disabled && !el.hasAttribute('disabled') &&
    !el.getRootNode().host?.disabled && el.getAttribute('aria-disabled') !== 'true';
const flags = [
    '--headless=new', '--enable-automation', '--remote-debugging-pipe', '--disable-stack-profiler',
    '--disable-background-networking', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows', '--disable-component-update', '--disable-default-apps',
    '--disable-component-extensions-with-background-pages', '--disable-search-engine-choice-screen',
    '--disable-sync', '--disable-background-mode', '--no-first-run', '--no-default-browser-check',
    '--disable-breakpad', '--disable-crash-reporter', '--disable-save-password-bubble',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disable-infobars'
];
function ownedArguments(args, profile) {
    const one = (name, value) => args.filter(x => x.startsWith(name + '=')).length === 1 &&
        args.includes(name + '=' + value);
    return one('--user-data-dir', profile) && one('--profile-directory', 'Default') &&
        args.includes('--remote-debugging-pipe') && args.includes('--headless=new') &&
        !args.some(x => /^--(?:load-extension|disable-extensions(?:-except)?|no-sandbox|remote-debugging-port|enable-unsafe-extension-debugging)(?:=|$)/.test(x));
}
function gone(pid) {
    try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; }
}

class Chrome {
    constructor(run) {
        this.run = run;
        this.server = run.site;
        const folder = path.join(run.profile, 'Default');
        fs.mkdirSync(folder);
        write(path.join(folder, 'Preferences'), JSON.stringify({
            credentials_enable_service: false, profile: { password_manager_enabled: false },
            autofill: { profile_enabled: false, credit_card_enabled: false }
        }));
        this.lock = path.join(run.profile, 'lockfile');
        this.launches = 0;
        this.leaks = 0;
    }
    async open() {
        const r = this.run;
        r.at('chrome-preconditions');
        need(!this.child && !exists(this.lock), 'profile-in-use');
        if (r.release) await r.desktop.ensure(false);
        else inspect(r, 'preflight');
        const executable = r.chrome();
        const launches = channel('tracing:child_process.spawn:end');
        const capture = event => {
            const child = event.process;
            if (child?.spawnfile !== executable || !ownedArguments(child.spawnargs, r.profile)) return;
            this.child = child;
            r.live.add('chrome');
            this.closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
        };
        r.at('launch-isolated-chrome');
        launches.subscribe(capture);
        try {
            this.context = await chromium.launchPersistentContext(r.profile, {
                channel: 'chromium', executablePath: executable, headless: true, chromiumSandbox: true,
                ignoreDefaultArgs: true, timeout: 40000, acceptDownloads: false, handleSIGINT: false,
                handleSIGHUP: false, handleSIGTERM: false, args: [...flags, '--profile-directory=Default',
                    '--user-data-dir=' + r.profile, 'data:,']
            });
        } finally { launches.unsubscribe(capture); }
        r.at('chrome-binding');
        need(this.child?.pid > 0, 'unobserved-browser-child');
        this.context.setDefaultTimeout(14000);
        this.context.on('console', msg => {
            if (r.samples.some(value => msg.text().includes(value))) ++this.leaks;
        });
        await this.context.route(/^https?:\/\//, request => request.request().url().startsWith(r.site.origin + '/') ?
            request.continue() : request.abort('blockedbyclient'));
        this.session = await this.context.browser().newBrowserCDPSession();
        await this.alive();
        const { arguments: args } = await this.send('Browser.getBrowserCommandLine');
        need(ownedArguments(args, r.profile) && this.context.browser().version() === r.inventory.chrome,
            'chrome-binary-or-arguments');
        const page = this.manager = await this.context.newPage();
        await page.goto('chrome://version/');
        const observed = (await page.locator('#profile_path').textContent()).trim();
        need(path.isAbsolute(observed) && path.relative(observed, path.join(r.profile, 'Default')) === '',
            'unexpected-profile');
        const first = this.launches++ === 0;
        r.at('developer-mode');
        await page.goto(manager);
        await page.bringToFront();
        const dev = page.locator('#devMode');
        await dev.waitFor({ state: 'visible' });
        need(await dev.evaluate(allowed), 'developer-policy');
        if (!await dev.evaluate(el => el.checked)) {
            check(first, 'developer-mode-not-retained');
            await dev.click();
            await page.locator('#devMode[checked]').waitFor();
            await page.reload();
        }
        await page.locator('#devMode[checked]').waitFor();
        const unpack = page.locator('#loadUnpacked');
        await unpack.waitFor({ state: 'visible' });
        need(await unpack.evaluate(allowed), 'unpacked-policy');
        const identities = first ? [] : [custom.id, ...(r.input.official ? [official.id] : [])];
        need(await page.evaluate(async ids => (await chrome.management.getAll()).every(x =>
            x.type !== 'extension' || ids.includes(x.id)), identities), 'external-extension-in-test-profile');
        if (!first && r.official) await this.retainedOfficial('startup');
        emit('chrome', { launch: this.launches, version: r.inventory.chrome, developerMode: true,
            isolatedChild: true, developerLoadAllowed: true, pipeOnly: true });
    }
    async send(method, args) {
        return within(this.session.send(method, args), 15000, 'cdp-command');
    }
    async alive() {
        const r = this.run;
        r.alive();
        r.assertOwn();
        const { processInfo } = await this.send('SystemInfo.getProcessInfo');
        const rows = processInfo.filter(proc => proc.type === 'browser');
        need(rows.length === 1 && rows[0].id === this.child.pid && !this.child.killed &&
            this.child.exitCode === null && exists(this.lock), 'lost-browser');
    }
    async targets(id) {
        return (await this.send('Target.getTargets')).targetInfos.filter(t =>
            t.type === 'service_worker' && t.url.startsWith(prefix(id)));
    }
    card(id) { return this.manager.locator('extensions-item[id="' + id + '"]'); }
    async cardState(release, enabled) {
        const card = this.card(release.id);
        await card.waitFor({ state: 'attached' });
        await until(this.run, () => card.evaluate((el, expected) => el.data?.id === expected.id &&
            el.data?.version === expected.version && el.data?.state === expected.state,
        { id: release.id, version: release.version, state: enabled ? 'ENABLED' : 'DISABLED' }));
        const installed = await card.evaluate(el => el.data.path);
        const expected = release.id === official.id ? this.run.officialDir : this.run.stable;
        check(path.isAbsolute(installed) && path.relative(installed, expected) === '' &&
            fileId(installed) === fileId(expected) &&
            await card.locator('#enableToggle').evaluate(el => el.checked) === enabled, 'loaded-location-or-state');
    }
    async only(release) {
        await this.cardState(release, true);
        const other = release.id === custom.id ? official.id : custom.id;
        check(await this.manager.evaluate(async ({ expected, other }) => {
            const items = (await chrome.management.getAll()).filter(x => x.id === expected || x.id === other);
            return items.filter(x => x.enabled).length === 1 && items.some(x => x.enabled && x.id === expected);
        }, { expected: release.id, other }) && !(await this.targets(other)).length, 'multiple-enabled-or-running');
    }
    async retainedOfficial(point) {
        const r = this.run;
        r.at('official-retention-' + point);
        check(r.official?.id === official.id && this.officialReloaded, 'missing-official-reload');
        check(await this.manager.evaluate(async ({ id, version }) => {
            const entries = (await chrome.management.getAll()).filter(x => x.id === id);
            return entries.length === 1 && entries[0].type === 'extension' && entries[0].version === version &&
                entries[0].installType === 'development' && entries[0].enabled === false;
        }, { id: official.id, version: r.official.version }), 'official-missing-or-enabled');
        await this.cardState(r.official, false);
        check(!(await this.targets(official.id)).length, 'disabled-official-worker');
        checkTree(r.officialDir, r.official.files);
        emit('official-retained', { point, launch: this.launches, version: r.official.version,
            enabled: false, workers: 0, sameDirectory: true, sameFiles: true });
    }
    async install(release) {
        const r = this.run;
        r.at('unpacked-' + release.name);
        if (release.id === official.id) {
            check(release === r.official && this.launches === 1 && !this.officialInstalled, 'official-reinstall');
            this.officialInstalled = true;
        }
        const dir = release.id === official.id ? r.officialDir : r.stable;
        checkTree(dir, release.files);
        await this.alive();
        if (r.release) await r.desktop.ensure(false);
        else inspect(r, 'preflight');
        need(await this.manager.evaluate(async ids => (await chrome.management.getAll())
            .every(x => !ids.includes(x.id) || !x.enabled), [custom.id, official.id]), 'version-already-enabled');
        need(await this.card(release.id).count() === 0 && await this.manager.locator('#loadUnpacked').evaluate(allowed),
            'unpacked-blocked');
        // Same unpacked directory selected through Chrome's pipe-only command.
        // No side-loading switch or policy override if this command is absent.
        const installed = await this.send('Extensions.loadUnpacked', { path: dir });
        check(installed.id === release.id, 'loaded-id');
        await this.only(release);
        emit('unpacked', { name: release.name, version: release.version, enabledVersions: 1, ownId: true });
    }
    async permissions() {
        const r = this.run;
        const page = this.manager;
        await page.goto(manager + '?id=' + custom.id);
        for (const control of ['allow-incognito', 'pin-to-toolbar']) {
            r.at('ui-' + control);
            const toggle = page.locator('#' + control + ' cr-toggle');
            await toggle.waitFor({ state: 'visible' });
            need(await toggle.evaluate(allowed), 'managed-' + control);
            if (!await toggle.evaluate(el => el.checked)) await toggle.click();
            await page.locator('#' + control + ' cr-toggle[checked]').waitFor();
        }
        await page.reload();
        for (const control of ['allow-incognito', 'pin-to-toolbar']) {
            await page.locator('#' + control + ' cr-toggle[checked]').waitFor();
        }
        await page.goto(manager);
        emit('ui-settings', { incognito: true, pinned: true, checkedAfterRefresh: true });
    }
    async switchEnabled(release, enabled) {
        const r = this.run;
        if (enabled && release.id === official.id) {
            need(!r.live.has('watch') && !r.live.has('registry'), 'updater-still-running');
            await this.retainedOfficial('restore');
        }
        r.at((enabled ? 'enable-' : 'disable-') + release.name);
        await this.manager.bringToFront();
        await this.cardState(release, !enabled);
        const toggle = this.card(release.id).locator('#enableToggle');
        need(await toggle.evaluate(allowed), 'managed-extension-state');
        if (enabled) {
            const other = release.id === official.id ? custom.id : official.id;
            check(!await this.manager.evaluate(async id =>
                (await chrome.management.getAll()).some(x => x.id === id && x.enabled), other) &&
                !(await this.targets(other)).length, 'other-version-active');
        }
        await toggle.click();
        await this.cardState(release, enabled);
        if (!enabled) {
            await until(r, async () => !(await this.targets(release.id)).length);
            this.worker = null;
            if (r.release) await until(r, () => r.desktop.quiet());
        }
        await this.manager.reload();
        await this.cardState(release, enabled);
        if (!enabled && release.id === official.id) await this.retainedOfficial('disabled');
        emit('toggle', { name: release.name, enabled });
    }
    async reload(release) {
        const r = this.run;
        r.at('ui-reload-' + release.name);
        await this.manager.bringToFront();
        const before = await this.targets(release.id);
        check(before.length <= 1, 'duplicate-workers');
        if (release.id === official.id) {
            check(this.officialInstalled && !this.officialReloaded && this.launches === 1 &&
                before.length === 1 && before[0].url === prefix(official.id) + release.worker, 'official-reload-target');
            await this.only(release);
        }
        const button = this.card(release.id).locator('#dev-reload-button');
        need(await button.evaluate(allowed), 'reload-unavailable');
        await button.click();
        await until(r, async () => !(await this.targets(release.id)).some(t =>
            before.some(old => old.targetId === t.targetId)));
        if (release.id === official.id) this.officialReloaded = true;
        this.worker = null;
    }
    async loaded(release, recover = false) {
        const r = this.run;
        r.at('worker-' + release.name);
        await this.only(release);
        const url = prefix(release.id) + release.worker;
        const wait = () => until(r, () => this.context.serviceWorkers().find(w => w.url() === url), 18000);
        let manual = false;
        try { this.worker = await wait(); }
        catch (error) {
            if (!recover) throw error;
            // Only the fault fixture ran in the preceding browser. Verify
            // session emptiness before any manual recovery reload.
            await this.assertEmpty(release, true);
            emit('automatic-activation', { name: release.name, outcome: 'BLOCKED', workerObserved: false });
            await this.reload(release);
            this.worker = await wait();
            manual = true;
        }
        r.at('worker-binding-' + release.name);
        // An incognito grant restarts the worker. Playwright may still list
        // its previous object while Chrome already reports the new target.
        // Only repeat identity reads. No control, setting or submit is retried.
        const identity = { id: release.id, worker: release.worker, version: release.version };
        let stable;
        await until(r, async () => {
            const targets = await this.targets(release.id);
            const workers = this.context.serviceWorkers().filter(w => w.url() === url);
            if (workers.length !== 1 || targets.length !== 1 || targets[0].url !== url) {
                stable = null;
                return false;
            }
            const worker = workers[0];
            const correct = await worker.evaluate(expected => chrome.runtime.id === expected.id &&
                chrome.runtime.getManifest().version === expected.version &&
                self.location.pathname === '/' + expected.worker &&
                chrome.runtime.getManifest().background.service_worker === expected.worker, identity)
                .catch(() => null);
            if (correct === null) { stable = null; return false; }
            check(correct, 'running-version');
            if (stable?.worker !== worker || stable.target !== targets[0].targetId) {
                stable = { worker, target: targets[0].targetId, since: performance.now() };
                return false;
            }
            return performance.now() - stable.since >= 650;
        }, 18000);
        this.worker = stable.worker;
        if (release.id === custom.id) {
            r.at('worker-initialization-' + release.name);
            if (release.name !== 'fault') await this.eval(async () => { await backgroundReady; return true; });
            r.at('worker-v8-' + release.name);
            await within(checkRunningCode(this.context, release.worker, release.files), 24000, 'worker-code');
        }
        const after = await this.targets(release.id);
        check(after.length === 1 && after[0].targetId === stable.target && after[0].url === url &&
            this.context.serviceWorkers().includes(this.worker), 'worker-replaced-during-proof');
        checkTree(release.id === official.id ? r.officialDir : r.stable, release.files);
        emit('loaded', { name: release.name, version: release.version, enabledVersions: 1,
            parsedCustomCode: release.id === custom.id, manualReload: manual });
    }
    async eval(fn, arg) {
        return within(this.worker.evaluate(fn, arg), 20000, this.run.step + '-worker');
    }
    async assertEmpty(release, pendingRecovery = false) {
        const r = this.run;
        // The onboarding page asks the background to load AND write its
        // current settings. Do not start that asynchronous write during an
        // ordinary storage audit. A missing worker is a separate recovery case.
        const tab = pendingRecovery ? await this.context.newPage() : null;
        try {
            if (tab) await tab.goto(prefix(release.id) + 'options/getting_started.html');
            const target = tab || this.worker;
            check(await target.evaluate(async markers => {
                const data = await chrome.storage.session.get(null);
                const allowed = ['registration-error.regular', 'registration-error.incognito'];
                return Object.keys(data).every(k => allowed.includes(k) && data[k] === false) &&
                    !markers.some(value => JSON.stringify(data).includes(value));
            }, r.samples), 'session-residue');
            if (!pendingRecovery) {
                await until(r, () => target.evaluate(async () => {
                    const data = await chrome.storage.session.get(null);
                    return data['registration-error.regular'] === false &&
                        data['registration-error.incognito'] === false &&
                        (await chrome.alarms.getAll()).every(a => a.name === 'maintenance-refresh');
                }), 10000, 100, 'FAIL');
            }
        } finally { await tab?.close(); }
    }
    async close() {
        const r = this.run;
        if (!this.child && !this.context) return;
        const child = this.child;
        need(child?.pid && child.spawnfile === r.chrome() && ownedArguments(child.spawnargs, r.profile),
            'unbound-child');
        r.assertOwn();
        if (this.session && this.context.browser().isConnected()) {
            await within(this.session.send('Browser.close'), 6000, 'chrome-close').catch(() => {});
        }
        const exited = () => child.exitCode !== null && gone(child.pid) && !exists(this.lock);
        const grace = performance.now() + 5000;
        while (!exited() && performance.now() < grace) await pause(100);
        if (!exited() && !child.killed && !child.stdio[3]?.destroyed) {
            // Release this controller's own pipe only. No taskkill or forced browser shutdown.
            child.stdio[3]?.end();
            child.stdio[3]?.destroy();
        }
        const exit = await within(this.closed, 25000, 'chrome-exit-unconfirmed');
        await until(null, exited, 15000);
        need(exit.code === 0 && !exit.signal && !child.killed &&
            !this.context?.browser()?.isConnected(), 'abnormal-browser-exit');
        this.context = this.child = this.worker = this.session = this.manager = null;
        r.live.delete('chrome');
        if (r.desktop) await until(null, () => r.desktop.quiet(), 15000);
        check(!this.leaks, 'console-findings');
        emit('chrome-exit', { exitCode: 0, childGone: true, lockGone: true, consoleFindings: 0 });
    }
}
module.exports = { Chrome, ownedArguments };
