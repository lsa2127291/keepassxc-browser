'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { channel } = require('node:diagnostics_channel');
const { chromium } = require('@playwright/test');
const { Lab } = require('../../m1/browser.cjs');
const { id, host, nativeManifest } = require('../../m1/identity.cjs');
const { read, write, exists, directory, identity } = require('../../m4/engine/store.cjs');
const { expand, checkTree } = require('../../m4/engine/releases.cjs');
const { checkRunningCode } = require('../../m4/integration/browser.cjs');
const { mark, emit, until, within, check } = require('./common.cjs');
const { officialId, officialHost, origin, maintenance } = require('./materials.cjs');
const guard = require('./proxy-guard.cjs');
const manager = 'chrome://extensions/';
const enabled = node => !node.disabled && !node.hasAttribute('disabled') &&
    node.getAttribute('aria-disabled') !== 'true' && !node.getRootNode().host?.disabled;
const gone = pid => {
    try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; }
};

function flagsSafe(args, profile) {
    return args.filter(v => v.startsWith('--user-data-dir=')).length === 1 &&
        args.includes('--user-data-dir=' + profile) && args.includes('--remote-debugging-pipe') &&
        !args.some(value => /^--(?:load-extension|disable-extensions(?:-except)?|no-sandbox|remote-debugging-port|enable-unsafe-extension-debugging)(?:=|$)/.test(value));
}

function binary() {
    const executable = chromium.executablePath();
    check(executable.endsWith('Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing') &&
        fs.realpathSync.native(executable) === executable && fs.lstatSync(executable).isFile(), 'browser');
    fs.accessSync(executable, fs.constants.X_OK);
    return executable;
}
function create(run) {
    const profile = path.join(run.root, 'profile');
    fs.mkdirSync(profile, { mode: 0o700 });
    fs.mkdirSync(path.join(profile, 'Default'), { mode: 0o700 });
    write(path.join(profile, 'Default', 'Preferences'), JSON.stringify({
        credentials_enable_service: false, profile: { password_manager_enabled: false },
        autofill: { profile_enabled: false, credit_card_enabled: false }
    }));
    run.browserBinary = binary();
    run.profileId = identity(fs.statSync(profile));
    run.lab = Object.assign(Object.create(Lab.prototype), { profile, server: run.server, since: Date.now() });
    run.pids = new Set();
    run.hosts = path.join(profile, 'NativeMessagingHosts');
    fs.mkdirSync(run.hosts, { mode: 0o700 });
    run.hostDirId = identity(fs.statSync(run.hosts));
    run.officialDir = path.join(run.root, 'official');
    run.known = new Map();
    run.leaks = 0;
}

function assertHosts(run) {
    const folder = directory(run.hosts);
    check(folder === path.join(run.lab.profile, 'NativeMessagingHosts') &&
        identity(fs.statSync(folder)) === run.hostDirId &&
        fs.readdirSync(folder).length === (run.hostFiles ? 3 : 0), 'hosts-dir');
    if (!run.hostFiles) return;
    for (const [file, expected] of run.hostFiles) check(read(file).equals(expected), 'host-replaced');
}

// The operational CLI passes only these two isolated, guarded launchers.
// The parameterized installation also lets the offline Chrome harness use
// private byte-forwarders without executing this test desktop's proxy.
function register(run, entries) {
    check(!run.chromeOpen && run.policy && !run.hostFiles, 'host-order');
    assertHosts(run);
    run.hostFiles = new Map();
    for (const [name, caller, exe] of [[host, id, entries.custom], [officialHost, officialId, entries.official]]) {
        check(path.isAbsolute(exe) && fs.realpathSync.native(exe) === exe && fs.statSync(exe).isFile(), 'proxy');
        const data = Buffer.from(JSON.stringify({ ...nativeManifest(exe), name, allowed_origins: [origin(caller)] }));
        const file = path.join(run.hosts, name + '.json');
        write(file, data);
        run.hostFiles.set(file, data);
        run.hostFiles.set(exe, read(exe));
    }
    const bytes = read(path.join(run.device, maintenance + '.json'));
    const entry = JSON.parse(bytes);
    check(entry.name === maintenance && entry.type === 'stdio' && entry.path === path.join(run.device, 'maintenance') &&
        entry.allowed_origins.length === 1 && entry.allowed_origins[0] === origin(id), 'maintenance-origin');
    const file = path.join(run.hosts, maintenance + '.json');
    write(file, bytes);
    run.hostFiles.set(file, bytes);
    run.hostFiles.set(entry.path, read(entry.path));
    expand(run.officialDir, run.official.files);
    assertHosts(run);
    emit('PRIVATE_NATIVE_HOSTS', { originsPerHost: 1, credentialHosts: 2, maintenanceHosts: 1 });
}

function registerLive(run) {
    const script = path.join(run.root, 'proxy-guard.cjs');
    write(script, read(path.join(__dirname, 'proxy-guard.cjs')));
    const quote = word => "'" + word.replaceAll("'", "'\\''") + "'";
    function wrapper(extension) {
        const file = path.join(run.root, 'proxy-' + extension);
        write(file, '#!/bin/sh\nexec ' + [process.execPath, '--no-warnings', script, origin(extension)]
            .map(quote).join(' ') + ' "$@"\n', 0o700);
        return file;
    }
    register(run, { custom: wrapper(id), official: wrapper(officialId) });
    run.hostFiles.set(script, read(script));
}

function own(run) {
    const { lab, browserChild: child } = run;
    check(run.chromeOpen && child.pid > 1 && !child.killed && child.exitCode === null && !child.signalCode &&
        child.spawnfile === run.browserBinary && flagsSafe(child.spawnargs, lab.profile) &&
        run.context === lab.context && lab.context.browser().isConnected() &&
        directory(lab.profile) === path.join(run.root, 'profile') && identity(fs.statSync(lab.profile)) === run.profileId &&
        fs.readlinkSync(path.join(lab.profile, 'SingletonLock')).endsWith('-' + child.pid), 'lost-browser');
    if (run.d) {
        const info = run.d.processIdentity(child.pid);
        check(info.parent === process.pid && info.command.startsWith(run.browserBinary + ' '), 'chrome-parent');
    }
    assertHosts(run);
}

// Only inspect policy names and whether a value is set, never the values.
// A managed restriction or an unrecognizable policy surface blocks the lab.
function policyAllowed(names) {
    return ['ExtensionDeveloperModeSettings', 'ExtensionSettings', 'DeveloperToolsAvailability',
        'IncognitoModeAvailability', 'NativeMessagingBlocklist'].every(name => names.some(p => p.name === name)) &&
        !names.some(p => p.set && /^(Extension|DeveloperToolsAvailability|IncognitoModeAvailability|NativeMessaging|RemoteDebuggingAllowed)/.test(p.name));
}

async function policy(run, first) {
    mark(run, 'CHECK_CHROME_POLICY');
    const tab = run.manager;
    await tab.goto('chrome://policy/');
    const policies = await until(run, async () => {
        const data = await tab.locator('policy-row').evaluateAll(rows => rows.map(r =>
            ({ name: r.policy?.name, set: r.policy?.value !== undefined })));
        return data.some(p => p.name === 'ExtensionSettings') && data;
    });
    check(policyAllowed(policies), 'policy');
    await tab.goto(manager);
    await tab.bringToFront();
    const toggle = tab.locator('#devMode');
    await toggle.waitFor({ state: 'visible' });
    check(await toggle.evaluate(enabled), 'managed-developer-mode');
    if (first) check(await tab.evaluate(async () =>
        !(await chrome.management.getAll()).some(x => x.type === 'extension')), 'nonempty-profile');
    if (!await toggle.evaluate(t => t.checked)) {
        check(first, 'developer-mode-not-retained');
        own(run);
        await toggle.click();
        await tab.locator('#devMode[checked]').waitFor();
        await tab.reload();
    }
    await tab.locator('#devMode[checked]').waitFor();
    const load = tab.locator('#loadUnpacked');
    await load.waitFor({ state: 'visible' });
    check(await load.evaluate(enabled), 'unpacked-policy');
    run.policy = true;
    emit('POLICY_ALLOWED', { initial: first, developerMode: true, loadUnpacked: true,
        version: run.context.browser().version(), launch: run.pids.size });
}

async function open(run, release) {
    mark(run, 'OPEN_PRIVATE_CHROME');
    const { lab } = run;
    check(!run.browserChild && !run.chromeOpen && !run.launchPending &&
        !exists(path.join(lab.profile, 'SingletonLock')) && directory(lab.profile) === path.join(run.root, 'profile') &&
        identity(fs.statSync(lab.profile)) === run.profileId && run.browserBinary === binary(), 'profile');
    const initial = !run.pids.size;
    assertHosts(run);
    if (run.child) {
        run.d.swift(run, 'session');
        run.d.owner(run);
        if (release) guard.authorize(run, release.id);
    }
    const events = channel('tracing:child_process.spawn:end');
    const capture = event => {
        if (event.process?.spawnfile === run.browserBinary && flagsSafe(event.process.spawnargs, lab.profile)) {
            run.browserChild = event.process;
        }
    };
    const env = { ...run.env, NODE_NO_WARNINGS: '1' };
    delete env.CFFIXED_USER_HOME;
    run.launchedAt = performance.now();
    run.launchPending = true;
    events.subscribe(capture);
    try {
        lab.context = run.context = await chromium.launchPersistentContext(lab.profile, {
            channel: 'chromium', executablePath: run.browserBinary, chromiumSandbox: true,
            headless: !run.child, env, ignoreDefaultArgs: ['--disable-extensions'], acceptDownloads: false,
            handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false, timeout: 35000,
            args: ['--enable-automation', '--disable-background-networking', '--disable-component-update', '--disable-sync',
                '--no-first-run', '--no-default-browser-check', '--no-proxy-server', '--disable-save-password-bubble',
                '--disable-breakpad', '--disable-crash-reporter', '--use-mock-keychain', '--password-store=basic',
                '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
        });
    } finally { events.unsubscribe(capture); }
    run.chromeOpen = true;
    lab.context.setDefaultTimeout(13000);
    lab.context.on('console', message => {
        if (run.samples.some(value => message.text().includes(value))) run.leaks++;
    });
    lab.session = await lab.context.browser().newBrowserCDPSession();
    const records = (await lab.session.send('SystemInfo.getProcessInfo')).processInfo.filter(p => p.type === 'browser');
    check(records.length === 1 && records[0].id === run.browserChild?.pid, 'pipe');
    own(run);
    run.launchPending = false;
    check(flagsSafe((await lab.session.send('Browser.getBrowserCommandLine')).arguments, lab.profile) &&
        !run.pids.has(run.browserChild.pid), 'browser-arguments');
    run.pids.add(run.browserChild.pid);
    await lab.context.route(/^https?:\/\//, route => {
        const url = new URL(route.request().url());
        return url.hostname === '127.0.0.1' && [run.server?.origin, run.markerOrigin].includes(url.origin) ?
            route.continue() : route.abort('blockedbyclient');
    });
    run.manager = await lab.context.newPage();
    await run.manager.goto('chrome://version/');
    const profile = (await run.manager.locator('#profile_path').textContent()).trim();
    check(directory(profile) === path.join(lab.profile, 'Default'), 'profile-path');
    await policy(run, initial);
    if (run.server) {
        lab.home = lab.context.pages().find(p => p.url() === 'about:blank') || await lab.context.newPage();
        await lab.home.goto(run.server.origin + '/home');
    }
}

const card = (run, release) => run.manager.locator('extensions-item[id="' + release.id + '"]');
const folder = (run, item) => item.id === officialId ? run.officialDir : run.lab.extension;
async function targets(run, key) {
    const { targetInfos } = await run.lab.session.send('Target.getTargets');
    return targetInfos.filter(t => t.type === 'service_worker' && t.url.startsWith(origin(key)));
}
async function state(run, item, active) {
    const entry = card(run, item);
    await entry.waitFor({ state: 'attached' });
    const location = await until(run, () => entry.evaluate((node, test) => node.data?.id === test.id &&
        node.data.state === test.state && node.data.location === 'UNPACKED' && node.data.version === test.version &&
        node.data.path, { id: item.id, state: active ? 'ENABLED' : 'DISABLED', version: item.version }));
    check(directory(location) === folder(run, item) && await entry.locator('#enableToggle')
        .evaluate(t => t.checked) === active, 'wrong-installation');
}
async function only(run, expected) {
    own(run);
    const active = expected?.id;
    const record = await run.manager.evaluate(async () => (await chrome.management.getAll())
        .filter(item => item.type === 'extension')
        .map(({ id, enabled, installType }) => ({ id, enabled, installType })));
    check(record.length === run.known.size && (!active || run.known.has(active)) &&
        record.every(item => item.installType === 'development' && run.known.has(item.id) &&
            item.enabled === (item.id === active)), 'unexpected-enabled-version');
    for (const item of run.known.values()) await state(run, item, item.id === active);
    for (const key of [officialId, id]) {
        if (key !== active) check(!(await targets(run, key)).length, 'other-worker');
    }
}

async function install(run, item) {
    mark(run, item.id === id ? 'LOAD_CUSTOM' : 'LOAD_OFFICIAL');
    await only(run, null);
    const dir = folder(run, item);
    checkTree(dir, item.files);
    check(!run.known.has(item.id) && !await card(run, item).count(), 'duplicate');
    await run.manager.bringToFront();
    const load = run.manager.locator('#loadUnpacked');
    check(run.manager.url() === manager && await load.isVisible() && await load.evaluate(enabled) &&
        await run.manager.locator('#devMode').evaluate(t => t.checked), 'load-blocked');
    if (run.child) guard.authorize(run, item.id);
    const answer = await within(run.lab.session.send('Extensions.loadUnpacked', { path: dir }));
    check(answer.id === item.id, 'unexpected-id');
    run.known.set(item.id, item);
    await state(run, item, true);
    await only(run, item);
    emit(item.id === id ? 'CUSTOM_INSTALLED' : 'OFFICIAL_INSTALLED', {
        version: item.version, pipeLoad: true, nativePicker: false, correctId: true, activeVersions: 1 });
}

async function toggle(run, item, active) {
    mark(run, active ? 'ENABLE_OFFICIAL' : item.id === id ? 'DISABLE_CUSTOM' : 'DISABLE_OFFICIAL');
    await run.manager.bringToFront();
    await only(run, active ? null : item);
    const control = card(run, item).locator('#enableToggle');
    check(await control.evaluate(enabled), 'managed');
    if (active) {
        check(item.id === officialId && !run.monitor && run.watchStopped, 'updater-running');
        if (run.child) guard.authorize(run, item.id);
    } else if (run.child) guard.revoke(run);
    await control.click();
    await state(run, item, active);
    if (!active) await until(run, async () => !(await targets(run, item.id)).length &&
        (!run.child || !run.d.pids('keepassxc-proxy').length) && (!run.peer || !run.peer.connections));
    await run.manager.reload();
    await state(run, item, active);
    await only(run, active ? item : null);
    emit(item.id === id ? 'CUSTOM_STATE' : 'OFFICIAL_STATE', { active, retained: true, activeVersions: Number(active) });
}

async function permissions(run, first) {
    mark(run, 'CHECK_PERMISSIONS');
    const tab = run.manager;
    await tab.goto(manager + '?id=' + id);
    for (const name of ['allow-incognito', 'pin-to-toolbar']) {
        const control = tab.locator('#' + name + ' cr-toggle');
        await control.waitFor({ state: 'visible' });
        check(await control.evaluate(enabled), 'managed-permission');
        if (!await control.evaluate(t => t.checked)) {
            check(first, 'permission-lost');
            own(run);
            await control.click();
        }
        await tab.locator('#' + name + ' cr-toggle[checked]').waitFor();
    }
    await tab.reload();
    for (const name of ['allow-incognito', 'pin-to-toolbar']) {
        await tab.locator('#' + name + ' cr-toggle[checked]').waitFor();
    }
    await tab.goto(manager);
}

async function reload(run, item) {
    mark(run, 'MANAGER_RELOAD');
    await run.manager.bringToFront();
    await only(run, item);
    const prior = await targets(run, item.id);
    check(prior.length <= 1, 'workers');
    const button = card(run, item).locator('#dev-reload-button');
    check(await button.isVisible() && await button.evaluate(enabled), 'reload-not-allowed');
    await button.click();
    await until(run, async () => !(await targets(run, item.id)).some(t =>
        prior.some(p => p.targetId === t.targetId)));
    await state(run, item, true);
}

async function loaded(run, item, recovery = false) {
    mark(run, 'CHECK_RUNNING_' + item.name.toUpperCase());
    const { lab } = run;
    check(run.known.has(item.id), 'not-installed');
    run.known.set(item.id, item);
    await only(run, item);
    checkTree(folder(run, item), item.files);
    const url = origin(item.id) + item.worker;
    const lookup = async () => until(run, async () => {
        const found = await targets(run, item.id);
        return found.length === 1 && found[0].url === url && lab.context.serviceWorkers().find(w => w.url() === url);
    }, 18000);
    let worker;
    try { worker = await lookup(); }
    catch (error) {
        if (!recovery || error.message !== 'timeout') throw error;
        // The immediately preceding process ran only the fault fixture
        // without a test form. A file rollback never authorizes a live reload.
        const snapshot = await run.api.status(run.device);
        check(snapshot.phase === 'recovery' && !snapshot.verifiedAt && run.faultExited &&
            exists(path.join(run.device, 'RECOVERY.md')), 'no-recovery');
        emit('AUTOMATIC_RESTART_MISSING_WORKER', { automatic: false, recoveryPending: true });
        await reload(run, item);
        worker = await lookup();
        run.manual = true;
    }
    check(await worker.evaluate(({ id, version, worker }) => chrome.runtime.id === id &&
        chrome.runtime.getManifest().version === version && chrome.runtime.getManifest().background.service_worker === worker &&
        self.location.pathname === '/' + worker, { id: item.id, version: item.version, worker: item.worker }), 'wrong-worker');
    if (item.id === id) {
        await within(checkRunningCode(lab.context, item.worker, item.files), 27000);
        if (item.name !== 'fault') {
            await within(worker.evaluate(async () => { await backgroundReady; }));
            check(await worker.evaluate(async () => (await chrome.action.getUserSettings()).isOnToolbar &&
                await new Promise(done => chrome.extension.isAllowedIncognitoAccess(done)) &&
                await chrome.notifications.getPermissionLevel() === 'granted' &&
                await chrome.permissions.contains({ permissions: ['notifications'] })), 'permissions');
            emit('USER_SETTINGS', { incognito: true, pinned: true, notificationPermission: true });
        }
    }
    emit('RUNNING_' + item.name.toUpperCase(), { version: item.version, worker: true,
        actualScriptsChecked: item.id === id, activeVersions: 1, launch: run.pids.size });
    return worker;
}

async function close(run) {
    if (!run.chromeOpen) {
        check(!run.browserChild && !run.launchPending, 'ambiguous-browser');
        return;
    }
    mark(run, 'CLOSE_PRIVATE_CHROME');
    const { lab, browserChild } = run;
    own(run);
    check(!run.closing && !run.launchPending && lab.session, 'ambiguous-browser');
    run.closing = true;
    if (run.child) guard.revoke(run);
    try { await within(lab.session.send('Browser.close'), 5500); }
    catch { /* Require independent process exit and disconnection below. */ }
    await until(run, () => !lab.context.browser()?.isConnected() && browserChild.exitCode === 0 &&
        !browserChild.signalCode && !browserChild.killed && gone(browserChild.pid) &&
        !exists(path.join(lab.profile, 'SingletonLock')) && (!run.peer || !run.peer.connections) &&
        (!run.child || !run.d.pids('keepassxc-proxy').length), 22000);
    run.chromeOpen = run.closing = false;
    for (const key of ['browserChild', 'context', 'manager']) delete run[key];
    for (const key of ['context', 'session', 'home']) delete lab[key];
    emit('BROWSER_EXIT', { normal: true, launch: run.pids.size, profileReleased: true });
}

module.exports = { create, registerLive, register, assertHosts, binary, flagsSafe, policyAllowed, own, open,
    only, install, permissions, toggle, reload, loaded, close };
