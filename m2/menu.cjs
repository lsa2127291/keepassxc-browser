'use strict';

// G-04 / AC-020, unlocked macOS desktop only. From the repository root:
//   export M1_OUTPUT="$(mktemp -d)"
//   node build.js --skip-translations
//   M1_HEADLESS=0 node m2/menu.cjs --observe
// Within two minutes of ready=true, right-click inside the upper password
// field A, then choose KeePassXC-Browser > 保存凭据 (Save Credentials) once.
// Do not type, submit, use a shortcut or click the popup. After the native
// event the test confirms ONLY inside Chrome's own extension popup via its
// target-specific CDP session. No desktop input or synthetic menu commands.
// The account is intentionally empty. Both passwords stay masked.
// Failure steps: 0 setup, 1 native choice, 2 popup, 3 add, 4 verify.

const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const url = 'https://menu.kpxc.test/';
let step = 0;
const check = condition => { if (!condition) throw Error('Menu check failed'); };
const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<title>G-04 · 右键保存测试</title>
<style>
body{max-width:550px;margin:5vh auto;padding:0 22px;font:17px/1.6 system-ui;color:#183634}
h1{font-size:25px}label{display:block;font-weight:600;margin-top:18px}
input{display:block;box-sizing:border-box;width:100%;height:46px;padding:10px;border-radius:7px;
font-size:17px;border:1px solid #82938f}#a{border:3px solid #087759;background:#ecfaf5}
p{padding:12px;background:#eef3f4}small{color:#49605d}
</style>
<h1>原生右键菜单测试</h1><p id="status">正在准备，请稍候。</p>
<section role="form"><label>目标 A · 在此框内右键
<input id="a" type="password" autocomplete="current-password"></label></section>
<section role="form"><label>对照 B · 请勿操作
<input id="b" type="password" autocomplete="current-password"></label></section>
<small>无需输入。选择菜单后，脚本将在测试弹窗确认一次模拟写入。请保持窗口在前台，勿操作弹窗。</small>
</html>`;

// Observe Chrome's own events. A command shortcut, a DOM contextmenu alone,
// a message sent to a tab, or a later clean snapshot cannot pass this check.
async function observe(url) {
    const tabs = (await chrome.tabs.query({})).filter(t => !t.incognito && t.active && t.url === url);
    if (tabs.length !== 1 || page.settings.showLoginNotifications !== false) return false;
    const [ tab ] = tabs;
    const frame = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 });
    if (!frame?.documentId || frame.url !== url) return false;
    const ids = new Set();
    let clicks = 0, unexpected = 0;
    chrome.contextMenus.onClicked.addListener((item, source) => {
        if (item.menuItemId === 'save_credentials' && item.editable && item.pageUrl === url &&
            (item.frameId ?? 0) === 0 && source?.id === tab.id && source.windowId === tab.windowId) clicks++;
        else unexpected++;
    });
    chrome.commands.onCommand.addListener(() => { unexpected++; });
    chrome.storage.session.onChanged.addListener(changes => {
        for (const [ key, change ] of Object.entries(changes)) {
            const value = change.newValue;
            if (key === 'registration.regular') {
                if (value?.length > 1) unexpected++;
                for (const row of value || []) {
                    ids.add(row.id);
                    const attempt = row.attempts[0];
                    if (clicks !== 1 || row.route !== 'pending' || row.attempts.length !== 1 ||
                        attempt.kind !== 'manual' || attempt.tabId !== tab.id || attempt.frameId !== 0 ||
                        attempt.documentId !== frame.documentId) unexpected++;
                }
            } else if (((key === 'registration.incognito' || key.startsWith('registration-steps.')) && value?.length) ||
                ((key.startsWith('registration-error.') || /^\d+$/.test(key)) && value)) {
                unexpected++;
            }
        }
    });
    globalThis.menuEvidence = () => ({ clicks, unexpected, candidates: ids.size, windowId: tab.windowId });
    return true;
}

async function snapshot({ target, other, url }) {
    const data = await chrome.storage.session.get(null);
    const rows = data['registration.regular'] || [];
    const [ item ] = rows;
    const origin = new URL(url).origin;
    return { ...globalThis.menuEvidence(), count: rows.length,
        clean: page.settings.showLoginNotifications === false && !data['registration.incognito']?.length &&
            !data['registration-steps.regular']?.length && !data['registration-steps.incognito']?.length &&
            !data['registration-error.regular'] && !data['registration-error.incognito'] &&
            !JSON.stringify(data).includes(other),
        matched: rows.length === 1 && item.mode === 'regular' && item.origin === origin && item.topOrigin === origin &&
            item.route === 'pending' && item.phase === 'idle' && item.attempts?.length === 1 &&
            item.attempts[0].kind === 'manual' && item.username === '' &&
            item.password === target && target !== other };
}

async function setup(context, config, host) {
    const { wait } = require('../m1/browser.cjs');
    context.setDefaultTimeout(15000);
    const target = 'chrome-extension://' + config.id + '/background/background_service.js';
    const worker = context.serviceWorkers().find(w => w.url() === target) ||
        await context.waitForEvent('serviceworker', { predicate: w => w.url() === target });
    await worker.evaluate(() => backgroundReady);
    await wait(() => worker.evaluate(({ name, hash }) => keepassClient.nativeHostName === name &&
        keepass.databaseHash === hash && keepass.isConnected && keepass.isKeePassXCAvailable,
    { name: config.name, hash: host.hash }));
    check(host.connections === 1 && await worker.evaluate(() => keepass.associate(null)) === 2);
    check(await worker.evaluate(async () => {
        const { settings } = await chrome.storage.local.get('settings');
        Object.assign(settings, { showLoginNotifications: false, autoFillSingleEntry: false, autoSubmit: false,
            autoFillAndSend: false, showNotifications: false, debugLogging: false, showLoginFormIcon: true });
        await chrome.storage.local.set({ settings });
        await page.initSettings();
        return page.settings.showLoginNotifications === false && (await pendingHost.status()).status === 'ready';
    }));
    // Fulfil the only document entirely in memory. No input ever leaves it
    // over HTTP. There is no form submit button and no actual web server.
    await context.route(/^https?:/, route => route.request().url() === url && route.request().method() === 'GET' ?
        route.fulfill({ contentType: 'text/html; charset=utf-8', headers: { 'cache-control': 'no-store' },
            body: html }) :
        route.abort());
    const tab = await context.newPage();
    await tab.goto(url);
    await tab.bringToFront();
    await tab.waitForFunction(() => Array.from(document.querySelectorAll('div')).some(e => e.style.all === 'unset'));
    check(await worker.evaluate(observe, url));
    const expected = { target: randomUUID(), other: randomUUID(), url };
    await tab.evaluate(({ target, other }) => {
        document.getElementById('a').value = target;
        document.getElementById('b').value = other;
        window.gestures = { target: 0, wrong: 0 };
        window.addEventListener('contextmenu', event => {
            if (event.isTrusted && event.target === document.getElementById('a')) window.gestures.target++;
            else window.gestures.wrong++;
        }, true);
        window.addEventListener('submit', () => window.gestures.wrong++, true);
        window.addEventListener('input', () => window.gestures.wrong++, true);
    }, expected);
    const read = () => worker.evaluate(snapshot, expected);
    const before = await read();
    check(before.clean && !before.count && !before.clicks && !before.candidates && !before.unexpected &&
        !host.writes && !host.entries.length && !host.unlocks);
    return { worker, tab, expected, read, windowId: before.windowId };
}

async function interact(context, host, fixture) {
    const { Toolbar, wait } = require('../m1/browser.cjs');
    const { expect } = require('@playwright/test');
    const { worker, tab, expected, read, windowId } = fixture;
    step = 1;
    await tab.evaluate(() => {
        document.getElementById('status').textContent =
            '已就绪。请在两分钟内右键点击绿色 A 框中部，选择 KeePassXC-Browser → 保存凭据（Save Credentials）。';
    });
    console.log({ ready: true });
    const selected = async () => {
        const s = await read();
        check(s.clean && !s.unexpected && s.clicks <= 1 && s.candidates <= 1 && !host.writes && !host.unlocks);
        check(!s.count || s.matched);
        return s.clicks === 1 && s.candidates === 1 && s.matched;
    };
    await expect.poll(selected, { timeout: 120000, intervals: [ 200 ] }).toBe(true);
    check(await tab.evaluate(() => window.gestures.target === 1 && !window.gestures.wrong));
    console.log({ nativeMenu: true, candidates: 1, targetMatched: true, writesBefore: host.writes });

    step = 2;
    const session = await context.browser().newBrowserCDPSession();
    await worker.evaluate(id => chrome.action.openPopup({ windowId: id }), windowId);
    const popup = await new Toolbar(session).attach(windowId);
    await popup.has('待保存 · 1');
    await wait(() => popup.evaluate(() => {
        const rows = document.querySelectorAll('#recovery article');
        const checks = rows[0]?.querySelectorAll('.confirmation input[type=checkbox]');
        return rows.length === 1 && rows[0].dataset.kind === 'manual' && rows[0].dataset.phase === 'idle' &&
            checks.length === 2 && Array.from(checks).every(input => !input.checked) &&
            rows[0].querySelector('.confirmation button')?.disabled === true;
    }));
    await popup.click('我已核实本次账号和密码');
    await popup.click('我确认这个条目的账号应为空');
    check(await popup.evaluate(() => document.querySelector('#recovery .confirmation button')?.disabled === false));
    check(await selected() && !host.entries.length);
    step = 3;
    host.outcome = 'success';
    await popup.click('确认新增');
    await popup.has('核实匹配');
    const entry = host.entries[0];
    check(host.writes === 1 && host.additions === 1 && !host.updates && host.entries.length === 1 &&
        entry.login === '' && entry.password === expected.target && entry.password !== expected.other &&
        entry.url === new URL(url).origin && entry.hash === host.hash);
    // Blank usernames deliberately require an explicit check of the UUID.
    // Only do this after the independent in-memory peer has verified the write.
    step = 4;
    const reviews = host.reviews;
    await popup.click('UUID ' + entry.uuid);
    await popup.click('我已在桌面核实所选 UUID');
    await popup.click('核实并移除');
    await popup.has('当前库已查到匹配条目');
    const after = await read();
    check(after.clean && after.clicks === 1 && after.candidates === 1 && !after.unexpected && !after.count &&
        host.writes === 1 && !host.unlocks && host.entries.length === 1 && host.reviews > reviews);
    await popup.close();
    return { nativeMenu: true, matched: true, writesBefore: 0, writes: host.writes, remaining: after.count };
}

async function run() {
    const repo = fs.realpathSync(path.resolve(__dirname, '..'));
    const output = fs.realpathSync(process.env.M1_OUTPUT);
    check(output !== repo && !output.startsWith(repo + path.sep));
    const { prepare, launch } = require('./compat.cjs');
    const { createHost } = require('../m1/mock.cjs');
    const tmp = fs.realpathSync(fs.mkdtempSync('/tmp/kpxc-menu-'));
    let context, host, timer;
    try {
        host = await createHost(tmp);
        host.outcome = 'failed';
        const config = prepare(tmp, host.proxy, false);
        const dir = path.join(config.profile, 'Default');
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, 'Preferences'), JSON.stringify({ credentials_enable_service: false,
            profile: { password_manager_enabled: false }, extensions: { pinned_extensions: [ config.id ] } }),
        { flag: 'wx', mode: 0o600 });
        context = await launch(config, { headless: false });
        return await Promise.race([
            setup(context, config, host).then(fixture => interact(context, host, fixture)),
            new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Timeout')), 180000); })
        ]);
    } finally {
        clearTimeout(timer);
        try {
            await context?.close();
        } finally {
            try {
                await host?.close();
            } finally {
                fs.rmSync(tmp, { recursive: true, force: true });
            }
        }
    }
}

if (require.main === module) {
    if (process.platform !== 'darwin' || process.argv.length !== 3 || process.argv[2] !== '--observe' ||
        process.env.M1_HEADLESS !== '0' || !path.isAbsolute(process.env.M1_OUTPUT || '')) {
        console.error({ accepted: false });
        process.exitCode = 2;
    } else {
        run().then(result => console.log({ ok: true, ...result })).catch(() => {
            console.error({ ok: false, step });
            process.exitCode = 1;
        });
    }
}

// Isolated headless smoke checks can inspect the pre-interaction state.
// No CLI path invokes the operator flow without both opt-ins.
module.exports = { setup };
