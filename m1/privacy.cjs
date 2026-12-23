'use strict';

// AC-029. Each run gets its own empty profile, synthetic data and mock host.
// Never enable protocol logs, traces, screenshots or a clipboard read.
delete process.env.DEBUG;
delete process.env.PWDEBUG;
process.env.M1_HEADLESS ??= '1';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Lab, Toolbar, site, wait, root } = require('./browser.cjs');
const { createHost } = require('./mock.cjs');
const { id } = require('./identity.cjs');
const sample = () => ({ username: randomUUID(), password: randomUUID() });
const hits = (text, samples) => samples.filter(x => text.includes(x.password) || text.includes(x.username)).length;

async function auditStep(lab, marker) {
    const frame = await lab.context.newPage();
    const url = lab.server.origin + '/step';
    const name = 'registration-steps.regular';
    const wake = 'credential-step-expiry';
    try {
        await frame.route(url, route => route.fulfill({ contentType: 'text/html', body:
            '<form autocomplete="off" onsubmit="event.preventDefault();this.reset()">' +
            '<label>Account<input autocomplete="username" name="account"></label><button>Continue</button></form>' }));
        await frame.goto(url);
        await frame.waitForFunction(() => Array.from(document.querySelectorAll('div')).some(el => el.style.all === 'unset'));
        const before = Date.now();
        await frame.getByLabel('Account').fill(marker);
        await frame.getByRole('button', { name: 'Continue' }).click();
        await wait(() => lab.eval(async wake => Boolean(await chrome.alarms.get(wake)), wake));
        const check = await lab.eval(async ({ name, wake, before, marker, origin }) => {
            const all = await chrome.storage.session.get(null);
            const records = all[name];
            const alarms = await chrome.alarms.getAll();
            const bytes = await chrome.storage.session.getBytesInUse(name);
            const step = records?.[0];
            const allowed = [ 'mode', 'tabId', 'frameId', 'documentId', 'origin', 'topOrigin',
                'createdAt', 'expiresAt', 'username' ];
            const isolated = records?.length === 1 && step.username === marker && step.origin === origin &&
                step.topOrigin === origin && step.mode === 'regular' && step.frameId === 0 &&
                Number.isSafeInteger(step.tabId) && step.tabId > 0 && typeof step.documentId === 'string' &&
                !!step.documentId && Object.keys(step).length === allowed.length && allowed.every(k => Object.hasOwn(step, k));
            const timed = step?.createdAt >= before && step.createdAt <= Date.now() && step.expiresAt === step.createdAt + 120000 &&
                alarms.length === 1 && alarms[0].name === wake && alarms[0].scheduledTime === step.expiresAt;
            delete all[name];
            const other = JSON.stringify([ all, await chrome.storage.sync.get(null), await chrome.storage.local.get(null) ]);
            return { isolated, timed, bounded: bytes > 0 && bytes <= 2048, leak: other.includes(marker),
                hidden: !pendingSession.count('regular') && !pendingSession.count('incognito') };
        }, { name, wake, before, marker, origin: lab.server.origin });
        assert.deepEqual(check, { isolated: true, timed: true, bounded: true, leak: false, hidden: true });
        await lab.advanceAlarm(120001, wake);
        try {
            await wait(() => lab.eval(async marker =>
                !JSON.stringify(await chrome.storage.session.get(null)).includes(marker) &&
                !(await chrome.alarms.getAll()).length, marker));
            await lab.footprint();
        } finally {
            await lab.restoreClock();
        }
    } finally {
        await frame.close();
    }
}

async function auditStorage(lab, regular, privateItem, debug, expiredStep) {
    const result = await lab.eval(async ({ regular, privateItem, debug, origin, expiredStep }) => {
        const areas = await Promise.all([ chrome.storage.local.get(null), chrome.storage.sync.get(null) ]);
        const state = await chrome.storage.session.get(null);
        const stale = JSON.stringify([ ...areas, state ]).includes(expiredStep);
        const probes = [ ...regular, privateItem ];
        const matches = (text, item) => text.includes(item.password) || text.includes(item.username);
        const keys = [ 'id', 'mode', 'origin', 'topOrigin', 'username', 'password', 'route', 'createdAt', 'expiresAt',
            'extended', 'reminded', 'attempts', 'result', 'phase', 'rev' ];
        const attemptKeys = [ 'id', 'documentId', 'tabId', 'frameId', 'topOrigin', 'at', 'formId', 'kind', 'result', 'ended' ];
        let accepted = 0;
        let malformed = 0;
        for (const [ mode, expected ] of Object.entries({ regular, incognito: [ privateItem ] })) {
            const name = 'registration.' + mode;
            const rows = state[name] || [];
            accepted += expected.filter(item => rows.some(row =>
                row.username === item.username && row.password === item.password)).length;
            if (rows.length !== expected.length) ++malformed;
            for (const row of rows) {
                const { username, password, ...rest } = row;
                if (!username || !password || row.mode !== mode || row.origin !== origin || row.topOrigin !== origin ||
                    row.route !== 'pending' || row.phase !== 'idle' || row.attempts.length !== 1 ||
                    row.attempts[0].kind !== 'register' || row.attempts[0].topOrigin !== origin ||
                    Object.keys(row).some(key => !keys.includes(key)) ||
                    Object.keys(row.attempts[0]).some(key => !attemptKeys.includes(key)) ||
                    probes.some(item => matches(JSON.stringify(rest), item))) ++malformed;
            }
            delete state[name];
        }
        const outside = JSON.stringify([ ...areas, state ]);
        return {
            accepted, malformed, stale, leaks: probes.filter(item => matches(outside, item)).length,
            originLeak: outside.includes(origin), listener: browser.runtime.onMessage.hasListener(kpxcEvent.onMessage),
            settings: areas[0].settings.debugLogging === debug && page.settings.debugLogging === debug
        };
    }, { regular, privateItem, debug, origin: lab.server.origin, expiredStep });
    assert.deepEqual(result, { accepted: 11, malformed: 0, stale: false, leaks: 0, originLeak: false, listener: true, settings: true });
    return result;
}

async function auditContent(lab, debug) {
    // Run in the installed content script's actual isolated world. A page's
    // main world lacking Chrome APIs would not prove this access boundary.
    const session = await lab.context.newCDPSession(lab.home);
    try {
        const worlds = [];
        session.on('Runtime.executionContextCreated', ({ context }) => {
            if (context.auxData?.type === 'isolated') worlds.push(context.id);
        });
        await session.send('Runtime.enable');
        const evaluate = async (contextId, fn) => {
            const reply = await session.send('Runtime.evaluate', {
                expression: '(' + fn.toString() + ')()', contextId, awaitPromise: true, returnByValue: true
            });
            assert.ok(!reply.exceptionDetails);
            return reply.result.value;
        };
        const owned = [];
        for (const world of worlds) {
            if (await evaluate(world, () => typeof kpxc === 'object' && globalThis.chrome?.runtime?.id) === id) {
                owned.push(world);
            }
        }
        assert.equal(owned.length, 1);
        const result = await evaluate(owned[0], async () => {
            let denied = !chrome.storage.session;
            if (!denied) {
                try {
                    await chrome.storage.session.get(null);
                } catch (_denied) {
                    denied = true;
                }
            }
            const send = action => chrome.runtime.sendMessage({ action });
            const legacy = await send('page_get_submitted');
            const tab = await send('get_tab_information');
            const queries = await Promise.all([ 'pending_list', 'pending_clear', 'pending_open' ].map(send));
            const allowed = [ 'allowIframes', 'basicAuthLogins', 'credentials', 'errorMessage', 'iframeDetected',
                'loginList', 'loginId', 'usernameFieldDetected' ];
            return {
                denied, legacyEmpty: Boolean(legacy) && Object.keys(legacy).length === 0,
                safeTab: Boolean(tab) && Object.keys(tab).every(key => allowed.includes(key)) &&
                    tab.credentials.length === 0 && tab.loginList.length === 0 && tab.basicAuthLogins.loginList.length === 0,
                deniedQueries: queries.every(response => response === undefined || response === null ||
                    (response?.ignored === true && Object.keys(response).length === 1)),
                debug: kpxc.settings.debugLogging
            };
        });
        assert.deepEqual(result, { denied: true, legacyEmpty: true, safeTab: true, deniedQueries: true, debug });
    } finally {
        await session.detach();
    }
}

async function auditExports(lab, samples, debug) {
    const options = await lab.context.newPage();
    try {
        await options.goto(root + 'options/options.html#about');
        await options.waitForFunction(() => document.querySelector('#versionInfo .kpxcbrVersion')?.textContent);
        const result = await options.evaluate(async () => {
            let copied, blob, copies = 0, downloads = 0;
            const fake = { writeText: async value => {
                copied = value;
                ++copies;
            } };
            // Intercept at the external boundary. The real buttons generate
            // their normal data, but no OS clipboard or file is touched.
            Object.defineProperty(navigator, 'clipboard', { value: fake });
            const capture = file => {
                blob = file;
                return 'blob:captured';
            };
            URL.createObjectURL = capture;
            const prevent = function() {
                if (this.download === 'keepassxc-browser_settings.json') ++downloads;
            };
            HTMLAnchorElement.prototype.click = prevent;
            if (navigator.clipboard !== fake || HTMLAnchorElement.prototype.click !== prevent ||
                URL.createObjectURL !== capture) throw Error('Could not isolate export sinks');
            document.getElementById('copyVersionToClipboard').click();
            document.getElementById('exportSettingsButton').click();
            return { copies, downloads, same: copied === document.getElementById('versionInfo').innerText,
                report: copied, exported: await blob.text() };
        });
        assert.equal(result.copies, 1);
        assert.equal(result.downloads, 1);
        assert.ok(result.same && result.report.includes('KeePassXC-Browser') &&
            result.report.includes(require('../package.json').version));
        assert.equal(JSON.parse(result.exported).debugLogging, debug);
        const text = result.report + result.exported;
        assert.equal(hits(text, samples), 0);
        assert.ok(!text.includes(lab.server.origin));
    } finally {
        await options.close();
    }
}

async function watch(lab, samples, debug) {
    let leaks = 0, positive = 0, active = 0, outgoing = 0;
    const control = 'isolated-console-control';
    const debugControl = 'isolated-debug-control';
    const scan = text => {
        leaks += hits(text, samples);
    };
    lab.context.on('console', event => scan(event.text()));
    lab.context.on('weberror', event => scan(event.error().message));
    lab.context.on('request', request => {
        const url = request.url();
        scan(url);
        if (request.method() === 'POST' && url !== lab.server.origin + '/submit') ++outgoing;
    });
    // Playwright page console events alone need not include the MV3 worker.
    const { targetInfos } = await lab.session.send('Target.getTargets');
    const targets = targetInfos.filter(t => t.type === 'service_worker' && t.url.startsWith(root));
    assert.equal(targets.length, 1);
    const worker = new Toolbar(lab.session);
    worker.id = (await lab.session.send('Target.attachToTarget', { targetId: targets[0].targetId })).sessionId;
    lab.session.on('Target.receivedMessageFromTarget', event => {
        const data = JSON.parse(event.message);
        if (![ 'Runtime.consoleAPICalled', 'Runtime.exceptionThrown', 'Log.entryAdded' ].includes(data.method)) return;
        scan(event.message);
        if (event.sessionId === worker.id && event.message.includes(control)) ++positive;
        if (event.sessionId === worker.id && event.message.includes(debugControl)) ++active;
    });
    await worker.send('Runtime.enable', {});
    await lab.eval(({ control, debugControl }) => {
        console.debug(control);
        logDebug(debugControl);
    }, { control, debugControl });
    await wait(() => positive === 1 && active === Number(debug));
    return () => {
        assert.equal(positive, 1);
        assert.equal(active, Number(debug));
        assert.equal(leaks, 0);
        assert.equal(outgoing, 0);
    };
}

async function popupData(panel) {
    // Include live input values and the accessibility tree. Neither is
    // necessarily visible in outerHTML after editing or hiding a row.
    const dom = await panel.evaluate(() => [ document.documentElement.outerHTML,
        ...Array.from(document.querySelectorAll('input,textarea'), input => input.value) ]);
    const ax = await panel.send('Accessibility.getFullAXTree', {});
    return JSON.stringify([ dom, ax ]);
}

async function lockedPanel(panel, samples, origin, count) {
    await panel.has('密码库已锁定');
    assert.equal(await panel.evaluate(() => document.querySelector('#recovery h2')?.textContent), '待保存 · ' + count);
    const snapshot = await popupData(panel);
    assert.equal(hits(snapshot, samples), 0);
    assert.ok(!snapshot.includes(origin));
    assert.equal(await panel.evaluate(() => document.querySelectorAll('#recovery article,#recovery input').length), 0);
}

async function readyPanel(panel, expected, other) {
    await panel.send('Runtime.enable', {});
    await wait(async () => await panel.visible(expected[0].username));
    const snapshot = await popupData(panel);
    assert.ok(expected.every(item => snapshot.includes(item.username) && !snapshot.includes(item.password)));
    assert.equal(hits(snapshot, other), 0);
    assert.equal(await panel.evaluate(() => document.querySelectorAll('#recovery article').length), expected.length);
}

async function auditNotifications(lab) {
    // Negative permission branch in a real loaded extension. Reject inside
    // the disposable worker, before any desktop notification can be created.
    assert.ok(await lab.eval(() => {
        const stats = { calls: 0, anonymous: 0 };
        const reject = async (key, opts) => {
            ++stats.calls;
            if (/^[a-f0-9-]{36}$/.test(key) && opts?.title === 'KeePassXC-Browser' && opts.type === 'basic' &&
                opts.iconUrl === chrome.runtime.getURL('icons/keepassxc_64x64.png') && Object.keys(opts).length === 4 &&
                opts.message === '请回到提交时使用的窗口类型，打开扩展处理。') ++stats.anonymous;
            throw Error('Notifications denied by the isolated fixture');
        };
        chrome.notifications.create = reject;
        globalThis.privacyAlertStats = stats;
        return chrome.notifications.create === reject;
    }));
    await lab.advanceAlarm(480001);
    await wait(async () => (await lab.eval(() => globalThis.privacyAlertStats?.calls)) === 2);
    await wait(async () => (await lab.metadata()).next > Date.now() + 480000);
    const audit = await lab.footprint({ regular: 10, incognito: 1, notice: true });
    assert.equal(audit.markers, 4);
    assert.deepEqual(await lab.eval(() => globalThis.privacyAlertStats), { calls: 2, anonymous: 2 });
}

const workerIds = async lab => (await lab.session.send('Target.getTargets')).targetInfos
    .filter(t => t.type === 'service_worker' && t.url.startsWith(root)).map(t => t.targetId);

async function management(lab) {
    const extensions = await lab.context.newPage();
    extensions.setDefaultTimeout(10000);
    await extensions.goto('chrome://extensions/');
    const dev = extensions.locator('#devMode');
    if (await dev.getAttribute('aria-pressed') !== 'true' && await dev.getAttribute('aria-checked') !== 'true') {
        await dev.click();
    }
    const entry = extensions.locator('extensions-item[id="' + id + '"]');
    await entry.waitFor();
    const toggle = entry.locator('#enableToggle');
    const verify = async (enabled, version) => {
        await wait(() => toggle.evaluate((control, expected) =>
            !control.disabled && control.checked === expected, enabled));
        await wait(() => entry.evaluate((item, { enabled, version, id }) =>
            item.data.id === id && item.data.version === version &&
            item.data.state === (enabled ? 'ENABLED' : 'DISABLED'), { enabled, version, id }));
        const location = await entry.evaluate(item => item.data.path);
        assert.ok(fs.realpathSync(location) === fs.realpathSync(lab.extension));
        return entry.evaluate(item => item.data.state);
    };
    return { extensions, entry, toggle, verify };
}

async function cleanSession(lab, version, debug, profileToken, forbidden) {
    // A fresh extension document avoids inspecting a stale Playwright worker
    // handle. Check the raw session before opening a popup or asking for data.
    const auditPage = await lab.context.newPage();
    try {
        await auditPage.goto(root + 'options/getting_started.html');
        // Startup can still be creating the two fixed error flags. Old
        // candidates and transient keys must already be absent on first read.
        const residue = await auditPage.evaluate(async () => {
            const data = await chrome.storage.session.get(null);
            return {
                candidates: (data['registration.regular']?.length || 0) + (data['registration.incognito']?.length || 0),
                extraKeys: Object.keys(data).filter(name =>
                    name !== 'registration-error.regular' && name !== 'registration-error.incognito').length
            };
        });
        assert.deepEqual(residue, { candidates: 0, extraKeys: 0 });
        await wait(() => auditPage.evaluate(async () => {
            const data = await chrome.storage.session.get(null);
            return Object.keys(data).sort().join(',') === 'registration-error.incognito,registration-error.regular' &&
                Object.values(data).every(flag => flag === false) && !(await chrome.alarms.getAll()).length;
        }));
        const valid = await auditPage.evaluate(async ({ id, version, debug, profileToken, forbidden, origin }) => {
            const local = await chrome.storage.local.get(null);
            const sync = await chrome.storage.sync.get(null);
            const session = await chrome.storage.session.get(null);
            const all = JSON.stringify([ local, sync, session ]);
            if (chrome.runtime.id !== id || chrome.runtime.getManifest().version !== version ||
                local.settings.debugLogging !== debug || local.ac029Profile !== profileToken ||
                all.includes(origin) || forbidden.some(marker => all.includes(marker))) return false;
            // This non-secret positive control was only needed to demonstrate
            // that clearing did not come from replacing the browser profile.
            await chrome.storage.local.remove('ac029Profile');
            return !Object.hasOwn(await chrome.storage.local.get('ac029Profile'), 'ac029Profile') &&
                await new Promise(resolve => chrome.extension.isAllowedIncognitoAccess(resolve));
        }, { id, version, debug, profileToken, forbidden, origin: lab.server.origin });
        assert.ok(valid);
    } finally {
        await auditPage.close();
    }
    const remaining = await lab.eval(() => pendingSession.count('regular') + pendingSession.count('incognito'));
    assert.equal(remaining, 0);
    return remaining;
}

async function reload(lab, debug, samples) {
    const before = await workerIds(lab);
    assert.equal(before.length, 1);
    const { extensions, entry } = await management(lab);
    try {
        await entry.locator('#dev-reload-button').click({ timeout: 5000 });
        await wait(async () => !(await workerIds(lab)).includes(before[0]));
        await wait(async () => (await workerIds(lab)).length === 1);
        await lab.home.reload();
        return await cleanSession(lab, require('../package.json').version, debug, undefined,
            samples.flatMap(item => [ item.username, item.password ]));
    } finally {
        await extensions.close();
    }
}

async function processIdentity(lab) {
    const { processInfo } = await lab.session.send('SystemInfo.getProcessInfo');
    const browsers = processInfo.filter(info => info.type === 'browser');
    assert.equal(browsers.length, 1);
    const pid = browsers[0].id;
    assert.ok(Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid);
    const details = await lab.context.newPage();
    try {
        await details.goto('chrome://version/');
        const profile = (await details.locator('#profile_path').textContent()).trim();
        assert.ok(fs.realpathSync(path.dirname(profile)) === fs.realpathSync(lab.profile));
        assert.ok(await details.evaluate(folder =>
            document.getElementById('command_line').textContent.includes('--load-extension=' + folder), lab.extension));
        const info = fs.statSync(profile);
        return { pid, directory: info.dev + '/' + info.ino };
    } finally {
        await details.close();
    }
}

async function restart(lab, host, pid) {
    const browser = lab.context.browser();
    await lab.close();
    assert.ok(!browser.isConnected());
    await wait(() => {
        try {
            // Signal zero only checks existence of the observed lab process.
            process.kill(pid, 0);
            return false;
        } catch (error) {
            if (error.code !== 'ESRCH') throw error;
            return host.connections === 0;
        }
    });
    await lab.launch();
}

async function disable(lab, host, version) {
    const { extensions, toggle, verify } = await management(lab);
    try {
        await verify(true, version);
        await toggle.click();
        await verify(false, version);
        await wait(async () => host.connections === 0 && (await workerIds(lab)).length === 0);
        // A second WebUI load must independently report the disabled state.
        await extensions.reload();
        const disabled = await verify(false, version);
        await toggle.click();
        await verify(true, version);
        await lab.home.reload();
        return disabled === 'DISABLED';
    } finally {
        await extensions.close();
    }
}

async function updateUnpacked(lab, version) {
    const { extensions, entry, verify } = await management(lab);
    try {
        await verify(true, version);
        const file = path.join(lab.extension, 'manifest.json');
        const stat = fs.lstatSync(file);
        assert.ok(stat.isFile() && stat.nlink === 1 &&
            fs.realpathSync(file) === path.join(fs.realpathSync(lab.tmp), 'unpacked', 'manifest.json'));
        const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
        assert.equal(manifest.version, version);
        const parts = version.split('.').map(Number);
        parts[parts.length - 1]++;
        assert.ok(parts.at(-1) <= 65535);
        const next = parts.join('.');
        // Only the disposable unpacked copy changes version. Observe the
        // browser's own install event, independently of the reloaded worker.
        await extensions.evaluate(({ id, next }) => {
            const observed = { installed: 0, updated: 0, removed: 0 };
            chrome.management.onInstalled.addListener(info => {
                if (info.id === id) {
                    ++observed.installed;
                    if (info.version === next) ++observed.updated;
                }
            });
            chrome.management.onUninstalled.addListener(removed => {
                if (removed === id) ++observed.removed;
            });
            globalThis.updateEvidence = observed;
        }, { id, next });
        fs.writeFileSync(file, JSON.stringify({ ...manifest, version: next, 'version_name': next }));
        await entry.locator('#dev-reload-button').click({ timeout: 5000 });
        await verify(true, next);
        await wait(() => extensions.evaluate(() => globalThis.updateEvidence.updated === 1));
        assert.deepEqual(await extensions.evaluate(() => globalThis.updateEvidence),
            { installed: 1, updated: 1, removed: 0 });
        await lab.home.reload();
        return next;
    } finally {
        await extensions.close();
    }
}

async function boundary(lab, host, debug, action, protectedSamples) {
    const version = require('../package.json').version;
    const before = await processIdentity(lab);
    const controls = [ sample(), sample() ];
    const markers = [ ...protectedSamples, ...controls ];
    const checkEvents = await watch(lab, markers, debug);
    const posts = lab.server.posts;
    const profileToken = randomUUID();
    const sessionToken = randomUUID();
    await wait(async () => await lab.status() === 'locked');
    await lab.register({ signup: controls[0] });
    await wait(async () => (await lab.metadata()).pending === 1);
    const win = await lab.registerPrivate(controls[1]);
    await wait(() => lab.eval(async () => {
        const data = await chrome.storage.session.get(null);
        return [ 'regular', 'incognito' ].every(mode => data['registration-recover.' + mode] === true &&
            !!data['registration-unlock.' + mode] && pendingSession.count(mode) === 1);
    }));
    await lab.eval(windowId => chrome.windows.remove(windowId), win);
    const footprint = await lab.footprint({ regular: 1, incognito: 1 });
    assert.equal(footprint.limits, 2);
    assert.equal(footprint.markers, 2);
    assert.equal(lab.server.posts, posts + 2);
    const positive = await lab.eval(async ({ id, version, controls, sessionToken, profileToken }) => {
        if (chrome.runtime.id !== id || chrome.runtime.getManifest().version !== version) return null;
        await chrome.storage.local.set({ ac029Profile: profileToken });
        await chrome.storage.session.set({ ac029Transient: sessionToken });
        const all = await chrome.storage.session.get(null);
        const outside = JSON.stringify([ await chrome.storage.local.get(null), await chrome.storage.sync.get(null) ]);
        if (all.ac029Transient !== sessionToken || outside.includes(sessionToken) ||
            controls.some(item => outside.includes(item.username) || outside.includes(item.password))) return null;
        const ends = [ 'regular', 'incognito' ].map((mode, index) => {
            const rows = all['registration.' + mode];
            const row = rows?.[0];
            return rows?.length === 1 && row.mode === mode && row.route === 'pending' &&
                row.username === controls[index].username && row.password === controls[index].password ? row.expiresAt : 0;
        });
        return { count: ends.filter(end => end > Date.now()).length, deadline: Math.min(...ends) };
    }, { id, version, controls, sessionToken, profileToken });
    assert.ok(positive?.count === 2 && positive.deadline > Date.now() && host.writes === 0);
    let expected = version;
    let disabledObserved = false;
    if (action === 'disable') disabledObserved = await disable(lab, host, version);
    else if (action === 'restart') await restart(lab, host, before.pid);
    else if (action === 'update') expected = await updateUnpacked(lab, version);
    else throw Error('Unknown session boundary');

    await wait(async () => (await workerIds(lab)).length === 1 && host.connections === 1);
    const remaining = await cleanSession(lab, expected, debug, profileToken,
        [ sessionToken, ...markers.flatMap(item => [ item.username, item.password ]) ]);
    const after = await processIdentity(lab);
    assert.ok(after.directory === before.directory);
    assert.equal(disabledObserved, action === 'disable');
    assert.equal(expected !== version, action === 'update');
    assert.equal(after.pid !== before.pid, action === 'restart');
    assert.ok(Date.now() < positive.deadline);
    assert.equal(lab.server.posts, posts + 2);
    assert.equal(host.writes, 0);
    checkEvents();
    protectedSamples.push(...controls);
    return { positive: positive.count, remaining, sameProfile: after.directory === before.directory,
        processChanged: after.pid !== before.pid, disabledObserved, versionChanged: expected !== version };
}

async function run(debug) {
    let stage = 'setup';
    const tmp = fs.mkdtempSync('/tmp/m2-privacy-');
    let host, server, lab;
    try {
        host = await createHost(tmp);
        server = await site();
        lab = new Lab(tmp, host.proxy, server);
        await lab.launch();
        await lab.allowPrivate();
        assert.equal(await lab.eval(() => keepass.associate(null)), 2);
        assert.equal(await lab.eval(async enabled => {
            await chrome.storage.local.set({ settings: { ...page.settings, debugLogging: enabled } });
            return (await page.initSettings()).debugLogging;
        }, debug), debug);
        await lab.home.reload();
        const regular = Array.from({ length: 10 }, sample);
        const privateItem = sample();
        const step = sample();
        const samples = [ ...regular, privateItem ];
        const durations = [];
        assert.equal(hits(JSON.stringify(samples), samples), 11);
        stage = 'observers';
        const checkEvents = await watch(lab, [ ...samples, step ], debug);
        host.locked = true;
        await wait(async () => await lab.status() === 'locked');
        stage = 'split login metadata';
        await auditStep(lab, step.username);
        for (let i = 0; i < regular.length; ++i) {
            stage = 'navigation ' + i;
            const { start } = await lab.register({ signup: regular[i] });
            durations.push(Math.round(performance.now() - start));
            await wait(async () => (await lab.metadata()).pending === i + 1);
        }
        stage = 'mode separation';
        const win = await lab.registerPrivate(privateItem);
        await wait(async () => lab.eval(() => pendingSession.count('incognito') === 1));
        const inc = await lab.panel(win);
        await lockedPanel(inc, samples, server.origin, 1);
        await inc.close();
        await lab.eval(windowId => chrome.windows.remove(windowId), win);
        const locked = await lab.panel();
        await lockedPanel(locked, samples, server.origin, 10);
        await locked.close();
        stage = 'storage';
        const audit = await auditStorage(lab, regular, privateItem, debug, step.username);
        const state = await lab.footprint({ regular: 10, incognito: 1 });
        assert.equal(state.limits, 2);
        assert.equal(state.markers, 2);
        stage = 'content access';
        await auditContent(lab, debug);
        assert.equal(hits(await lab.home.content(), samples), 0);
        stage = 'diagnostics';
        await auditExports(lab, [ ...samples, step ], debug);
        checkEvents();

        stage = 'editable projection';
        host.locked = false;
        await wait(async () => await lab.status() === 'ready');
        const view = await lab.panel();
        await view.has('待保存 · 10');
        await readyPanel(view, regular, [ privateItem ]);
        await view.click('修改账号', regular[0].username);
        await wait(() => view.evaluate(() => Boolean(document.querySelector('#recovery input[aria-label="账号"]')?.value)));
        stage = 'relock';
        host.locked = true;
        await lockedPanel(view, samples, server.origin, 10);
        await view.close();
        stage = 'reopen other mode';
        const next = await lab.eval(async url => (await chrome.windows.create({ incognito: true, url })).id,
            server.origin + '/home');
        const reopened = await lab.panel(next);
        await lockedPanel(reopened, samples, server.origin, 1);
        host.locked = false;
        await wait(async () => await lab.status() === 'ready');
        await readyPanel(reopened, [ privateItem ], regular);
        host.locked = true;
        await lockedPanel(reopened, samples, server.origin, 1);
        await reopened.close();
        await lab.eval(windowId => chrome.windows.remove(windowId), next);
        stage = 'anonymous notification denial';
        await auditNotifications(lab);
        await auditStorage(lab, regular, privateItem, debug, step.username);
        assert.equal(server.posts, 11);
        assert.equal(host.writes, 0);
        stage = 'reload';
        const afterReload = await reload(lab, debug, [ ...samples, step ]);
        checkEvents();
        assert.equal(host.writes, 0);
        stage = 'archive';
        for (const name of fs.readdirSync(lab.extension, { recursive: true })) {
            const file = path.join(lab.extension, name);
            if (fs.statSync(file).isFile()) assert.equal(hits(fs.readFileSync(file), samples), 0);
        }
        const boundaries = {};
        const protectedSamples = [ ...samples, step ];
        for (const action of [ 'disable', 'restart', 'update' ]) {
            stage = 'boundary ' + action;
            boundaries[action] = await boundary(lab, host, debug, action, protectedSamples);
        }
        assert.equal(server.posts, 17);
        assert.equal(host.writes, 0);
        console.log('PASS', { debug, ...audit, posts: server.posts, writes: host.writes, afterReload,
            consoleHits: 0, lockedDOMHits: 0, anonymousAttempts: 2, clickToCloseMs: durations, boundaries });
    } catch (error) {
        console.error('FAIL', { debug, stage, error: error.name,
            lines: error.stack?.split('\n').map(line => line.match(/(?:privacy|browser)\.cjs:\d+/)?.[0]).filter(Boolean) });
        process.exitCode = 1;
    } finally {
        try {
            await lab?.close();
        } finally {
            server?.close();
            try {
                await host?.close();
            } finally {
                fs.rmSync(tmp, { recursive: true, force: true });
            }
        }
    }
}

Promise.all([ run(false), run(true) ]).catch(() => {
    console.error('FAIL privacy cleanup');
    process.exitCode = 1;
});
