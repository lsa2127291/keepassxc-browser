'use strict';

// M1_OUTPUT=/path/to/isolated/build M1_HEADLESS=1 node m2/lifecycle.cjs [normal|sleep9|sleep11|extend]
// Real wall clock. In sleep runs the operator sleeps the machine after
// SLEEP_READY and resumes at targetWallMs. Never initiate sleep or lock here.
// API resolution is observable. It does not prove visible OS notification UI.
delete process.env.DEBUG;
delete process.env.PWDEBUG;
process.env.M1_HEADLESS ??= '1';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setTimeout: delay } = require('node:timers/promises');
const { Lab, Toolbar, site, wait } = require('../m1/browser.cjs');
const { createHost } = require('../m1/mock.cjs');
const { id } = require('../m1/identity.cjs');

let stage = 'SETUP';
let start;
function log(name, measurements = {}) {
    stage = name;
    const wallMs = Date.now();
    console.log(JSON.stringify({ stage, wallMs, elapsedMs: start ? wallMs - start : 0, ...measurements }));
}

async function at(ms) {
    while (Date.now() < start + ms) {
        await delay(Math.min(1000, start + ms - Date.now()));
    }
}

async function waitForResume(target) {
    log('SLEEP_READY', { targetWallMs: start + target });
    let before = Date.now();
    let mono = performance.now();
    while (before - start < 480000) {
        await delay(1000);
        const after = Date.now();
        const elapsed = after - before;
        if (after - start >= 480000 && elapsed > 30000) {
            log('RESUMED', { gapMs: elapsed, monotonicGapMs: Math.round(performance.now() - mono) });
            // A scheduler gap alone cannot certify sleep. Correlate with the
            // independent OS sleep/wake events from the test machine.
            assert.ok(Math.abs(after - start - target) <= 30000);
            return;
        }
        before = after;
        mono = performance.now();
    }
    throw new Error('No pause spanning the reminder');
}

async function allowPrivate(lab) {
    const page = await lab.context.newPage();
    await page.goto('chrome://extensions/?id=' + id);
    const toggle = page.locator('#allow-incognito cr-toggle');
    if (await toggle.getAttribute('checked') === null) {
        await toggle.click();
    }
    await page.locator('#allow-incognito cr-toggle[checked]').waitFor();
    await page.reload();
    await page.locator('#allow-incognito cr-toggle[checked]').waitFor();
    await page.close();
    await lab.close();
    await lab.launch();
    assert.ok(await lab.eval(() => new Promise(resolve => chrome.extension.isAllowedIncognitoAccess(resolve))));
}

// The disposable worker keeps the real Chrome API and its exact return value.
// Do not pass a notification ID, text, item or submitted value to Node.
// If the observer is lost, fail the run instead of inferring "zero attempts".
async function installObserver(lab) {
    const attached = await lab.eval(() => {
        const stats = { attempts: 0, accepted: 0, denied: 0, anonymous: 0, alarmEvents: 0, firstAt: 0 };
        const native = chrome.notifications.create.bind(chrome.notifications);
        const create = (key, options) => {
            stats.firstAt ||= Date.now();
            ++stats.attempts;
            if (/^[\da-f-]{36}$/.test(key) && options?.type === 'basic' &&
                options.title === 'KeePassXC-Browser' &&
                options.message === '请回到提交时使用的窗口类型，打开扩展处理。' &&
                options.iconUrl === chrome.runtime.getURL('icons/keepassxc_64x64.png') &&
                Object.keys(options).length === 4) {
                ++stats.anonymous;
            }
            try {
                const reply = native(key, options);
                reply.then(() => ++stats.accepted, () => ++stats.denied);
                return reply;
            } catch (error) {
                ++stats.denied;
                throw error;
            }
        };
        chrome.notifications.create = create;
        chrome.alarms.onAlarm.addListener(alarm => {
            if (alarm.name === 'registration-expiry') ++stats.alarmEvents;
        });
        globalThis.lifecycleObserver = () => chrome.notifications.create === create ? { ...stats } : null;
        return Boolean(globalThis.lifecycleObserver()) && typeof pendingSession.count === 'function';
    });
    assert.ok(attached);
}

// Observe the committed snapshot directly. Do not invoke a sweep, panel
// refresh, clock replacement or any other operation that could cause expiry.
async function snapshot(lab) {
    const sample = await lab.eval(async () => {
        const data = await chrome.storage.session.get([ 'registration.regular', 'registration.incognito' ]);
        const items = data['registration.incognito'] || [];
        const windows = await chrome.windows.getAll();
        return {
            count: items.length,
            pending: items.filter(item => item.route === 'pending').length,
            other: data['registration.regular']?.length || 0,
            otherIcon: pendingSession.count('regular'),
            active: pendingSession.count('incognito'),
            createdAt: items[0]?.createdAt, expiresAt: items[0]?.expiresAt,
            reminded: Boolean(items[0]?.reminded),
            times: items.map(({ createdAt, expiresAt, extended, reminded }) =>
                ({ createdAt, expiresAt, extended, reminded })).sort((a, b) => a.createdAt - b.createdAt),
            open: windows.filter(win => win.incognito).length,
            normalOpen: windows.some(win => !win.incognito),
            alarm: Boolean(await chrome.alarms.get('registration-expiry')),
            stats: globalThis.lifecycleObserver?.()
        };
    });
    assert.ok(sample.stats && sample.normalOpen);
    assert.equal(sample.other + sample.otherIcon, 0);
    return sample;
}

async function openWindow(lab, submit = false) {
    const home = lab.server.origin + '/home';
    // A second tab keeps the window alive if the POST response closes its tab.
    const url = submit ? [ lab.server.origin + '/signup', home ] : home;
    const win = await lab.eval(async input => {
        const created = await chrome.windows.create({ incognito: true, url: input.url, focused: input.headless });
        if (Array.isArray(input.url)) {
            const tabs = await chrome.tabs.query({ windowId: created.id });
            const first = tabs.find(tab => tab.index === 0);
            await chrome.tabs.update(first.id, { active: true });
        }
        return created.id;
    }, { url, headless: process.env.M1_HEADLESS === '1' });
    assert.ok(win > 0);
    return win;
}

async function submitForm(lab, url, input) {
    const targets = async () => (await lab.session.send('Target.getTargets')).targetInfos
        .filter(t => t.type === 'page' && t.url === url);
    await wait(async () => (await targets()).length === 1);
    const form = new Toolbar(lab.session);
    form.id = (await lab.session.send('Target.attachToTarget', { targetId: (await targets())[0].targetId })).sessionId;
    await wait(() => form.evaluate(() =>
        Array.from(document.querySelectorAll('div')).some(el => el.style.all === 'unset' || el.className.includes('kpxc'))));
    const point = await form.evaluate(values => {
        const [ account, pass, repeat ] = document.querySelectorAll('input');
        account.value = values?.username || crypto.randomUUID();
        pass.value = repeat.value = values?.password || crypto.randomUUID();
        const rect = document.querySelector('button').getBoundingClientRect();
        return { x: rect.x + 5, y: rect.y + 5 };
    }, input);
    const before = Date.now();
    for (const type of [ 'mousePressed', 'mouseReleased' ]) {
        await form.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
    }
    return before;
}

async function submitOnce(lab, input) {
    const win = await openWindow(lab, true);
    const before = await submitForm(lab, lab.server.origin + '/signup', input);
    await wait(async () => lab.server.posts === 1 && (await snapshot(lab)).pending === 1);
    const result = await snapshot(lab);
    start = result.createdAt;
    assert.ok(Number.isFinite(start) && Math.abs(Date.now() - start) < 15000);
    assert.ok(before <= start && start <= Date.now());
    assert.equal(result.expiresAt, start + 600000);
    assert.equal(result.active, 1);
    assert.equal(result.open, 1);
    assert.equal(result.stats.attempts, 0);
    assert.ok(result.alarm);
    log('COMMITTED', { count: result.count, remainingMs: result.expiresAt - Date.now() });
    return win;
}

async function closeLast(lab, win, expected = 1) {
    await lab.eval(id => chrome.windows.remove(id), win);
    await wait(async () => (await snapshot(lab)).open === 0);
    const sample = await snapshot(lab);
    assert.equal(sample.pending, expected);
    assert.equal(sample.count, expected);
    assert.equal(sample.expiresAt, start + 600000);
    assert.equal(sample.stats.attempts, 0);
    log('CLOSED', { count: sample.count, remainingMs: sample.expiresAt - Date.now() });
}

async function checkAlert(lab) {
    await wait(async () => {
        const { stats } = await snapshot(lab);
        return stats.accepted + stats.denied > 0;
    });
    const { stats, reminded, open, expiresAt } = await snapshot(lab);
    const { attempts, accepted, denied, anonymous, firstAt, alarmEvents } = stats;
    log('ALERT_API', { attempts, accepted, denied, anonymous, alarmEvents, firstMs: firstAt - start });
    assert.equal(attempts, 1);
    assert.equal(anonymous, 1);
    assert.equal(accepted + denied, 1);
    assert.ok(firstAt >= start + 480000 && firstAt < start + 600000);
    assert.ok(reminded);
    assert.equal(open, 0);
    assert.equal(expiresAt, start + 600000);
}

async function reopen(lab) {
    const win = await openWindow(lab);
    const sample = await snapshot(lab);
    const remainingMs = sample.expiresAt - Date.now();
    log('REOPENED', { count: sample.count, remainingMs });
    assert.equal(sample.open, 1);
    assert.equal(sample.active, 1);
    assert.equal(sample.pending, 1);
    assert.equal(sample.expiresAt, start + 600000);
    assert.ok(remainingMs > 0 && remainingMs <= 90000);

    // Never bring an application to the front. A headed run can inspect the
    // toolbar manually when the lab's own window does not have focus.
    const visible = await lab.eval(async id => {
        const win = await chrome.windows.get(id);
        if (!win.incognito || !win.focused || !chrome.action.openPopup) return false;
        return chrome.action.openPopup({ windowId: id }).then(() => true, () => false);
    }, win);
    if (visible) {
        const panel = await new Toolbar(lab.session).attach();
        await panel.has('待保存 · 1');
        const deadline = await panel.evaluate(() => Number(document.querySelector('#recovery time')?.dataset.deadline));
        assert.equal(deadline, start + 600000);
        await panel.close();
    }
    log('CHECKED', { panelChecks: Number(visible) });
}

// A second real submission with an independent deadline, in the same private
// window. Different creation times let the observer identify each record
// without exporting its ID or any submitted value from session storage.
async function submitSecond(lab, win, input) {
    const url = lab.server.origin + '/signup?next';
    await lab.eval(({ win, url }) => chrome.tabs.create({ windowId: win, url, active: true }).then(() => true),
        { win, url });
    const before = await submitForm(lab, url, input);
    await wait(async () => lab.server.posts === 2 && (await snapshot(lab)).pending === 2);
    const sample = await snapshot(lab);
    const [ first, second ] = sample.times;
    assert.equal(sample.count, 2);
    assert.equal(sample.open, 1);
    assert.equal(first.createdAt, start);
    assert.ok(before <= second.createdAt && second.createdAt <= Date.now());
    assert.ok(second.createdAt > start && second.createdAt - start < 30000);
    assert.equal(sample.stats.attempts, 0);
    for (const item of sample.times) {
        assert.equal(item.expiresAt, item.createdAt + 600000);
        assert.ok(!item.extended && !item.reminded);
    }
    log('BOTH_COMMITTED', { count: sample.count, gapMs: second.createdAt - start });
    return second.createdAt;
}

async function regularPanel(lab, inputs, locked) {
    const panel = await lab.panel();
    try {
        // Wait for a real host status, not just the initially hidden section.
        await wait(() => panel.evaluate(locked => document.readyState === 'complete' &&
            document.getElementById(locked ? 'database-not-opened' : 'configured-and-associated')?.checkVisibility(), locked));
        const snapshot = await panel.evaluate(() => {
            const section = document.getElementById('recovery');
            return { empty: section.hidden && section.childNodes.length === 0,
                html: document.documentElement.outerHTML,
                values: Array.from(document.querySelectorAll('input,textarea'), control => control.value) };
        });
        const tree = await panel.send('Accessibility.getFullAXTree', {});
        assert.ok(snapshot.empty && tree.nodes.length > 0);
        const text = JSON.stringify([ snapshot, tree ]);
        assert.ok(!text.includes(lab.server.origin) &&
            inputs.every(input => !text.includes(input.username) && !text.includes(input.password)));
        log('REGULAR_EMPTY', { visibleRecords: 0 });
    } finally {
        await panel.close();
    }
}

async function checkDeadlines(lab, second, extended, otherAlive = true) {
    const current = await snapshot(lab);
    const expected = otherAlive ? 2 : 1;
    assert.equal(current.count, expected);
    assert.equal(current.active, expected);
    assert.equal(current.pending, expected);
    assert.equal(current.stats.attempts, 1);
    assert.ok(current.alarm && current.times.every(item => item.reminded));
    const [ selected, other ] = current.times;
    assert.equal(selected.createdAt, start);
    assert.equal(selected.extended, extended);
    assert.equal(selected.expiresAt, start + (extended ? 1200000 : 600000));
    if (otherAlive) {
        assert.equal(other.createdAt, second);
        assert.equal(other.expiresAt, second + 600000);
        assert.equal(other.extended, false);
    }
    return current;
}

async function checkRows(panel, inputs, second, extended) {
    const expected = [ start + (extended ? 1200000 : 600000), second + 600000 ];
    await wait(() => panel.evaluate(({ inputs, expected, extended }) => {
        const rows = Array.from(document.querySelectorAll('#recovery article'));
        if (rows.length !== 2 || document.querySelector('#recovery input:checked')) return false;
        const markup = JSON.stringify([ document.documentElement.outerHTML,
            ...Array.from(document.querySelectorAll('input,textarea'), field => field.value) ]);
        return inputs.every((input, index) => {
            const row = rows.find(item => item.querySelector('.account')?.textContent === input.username);
            if (!row || markup.includes(input.password)) return false;
            const buttons = Array.from(row.querySelectorAll('button')).filter(button =>
                button.textContent === '延长 10 分钟');
            const done = extended && index === 0;
            return Number(row.querySelector('time').dataset.deadline) === expected[index] &&
                row.textContent.includes('已延长一次') === done && buttons.length === (done ? 0 : 1) &&
                buttons.every(button => !button.disabled && button.checkVisibility());
        });
    }, { inputs, expected, extended }));
}

async function extendOne(lab, host, win, inputs, second) {
    const panel = await lab.panel(win);
    try {
        await panel.has('待保存 · 2');
        await panel.has('密码库已锁定');
        const before = host.unlocks;
        await panel.click('解锁');
        await wait(() => host.unlocks === before + 1);
        await panel.has('密码库已锁定');
        await wait(async () => (await lab.metadata()).requests === 0);
        assert.ok(host.locked && !host.writes);
        // The mock responds "database not open". This is not evidence of a
        // person dismissing the real KeePassXC unlock dialog.
        log('MOCK_STILL_LOCKED', { manualAttempts: host.unlocks - before, writes: host.writes });
        host.locked = false;
        await checkRows(panel, inputs, second, false);
        await panel.click('延长 10 分钟', inputs[0].username);
        await checkRows(panel, inputs, second, true);
        assert.equal(host.writes, 0);
    } finally {
        await panel.close();
    }
    // A fresh popup must not offer a second extension for the selected row.
    const next = await lab.panel(win);
    try {
        await checkRows(next, inputs, second, true);
    } finally {
        await next.close();
    }
}

async function extensionScenario(lab, host) {
    const inputs = Array.from({ length: 2 }, () => ({ username: crypto.randomUUID(), password: crypto.randomUUID() }));
    const win = await submitOnce(lab, inputs[0]);
    await at(1000);
    const second = await submitSecond(lab, win, inputs[1]);
    await at(120000);
    await closeLast(lab, win, 2);
    await regularPanel(lab, inputs, true);
    await at(479000);
    assert.equal((await snapshot(lab)).stats.attempts, 0);
    await at(480000);
    await checkAlert(lab);
    await at(540000);
    const before = await checkDeadlines(lab, second, false);
    assert.equal(before.open, 0);
    const reopened = await openWindow(lab);
    const active = await checkDeadlines(lab, second, false);
    assert.ok(active.open === 1 && Date.now() < start + 600000);
    log('REOPENED', { count: active.count, remainingMs: start + 600000 - Date.now() });
    await extendOne(lab, host, reopened, inputs, second);
    const after = await checkDeadlines(lab, second, true);
    log('EXTENDED', { extensions: after.times.filter(item => item.extended).length,
        firstDeadlineMs: after.times[0].expiresAt - start, otherDeadlineMs: after.times[1].expiresAt - second });

    // Close the popup before every timed boundary. Only the extension's own
    // timers / alarms may clean records, never a panel refresh from the test.
    await at(second - start + 598000);
    await checkDeadlines(lab, second, true);
    await at(second - start + 600000);
    await wait(async () => (await snapshot(lab)).count === 1);
    const remaining = await checkDeadlines(lab, second, true, false);
    log('OTHER_EXPIRED', { count: remaining.count, otherElapsedMs: Date.now() - second, writes: host.writes });
    await regularPanel(lab, inputs, false);
    await at(1081000);
    const late = await checkDeadlines(lab, second, true, false);
    log('NO_SECOND_REMINDER', { attempts: late.stats.attempts, writes: host.writes });
    await at(1198000);
    await checkDeadlines(lab, second, true, false);
    await at(1200000);
}

async function run(scenario) {
    assert.ok([ 'normal', 'sleep9', 'sleep11', 'extend' ].includes(scenario));
    assert.ok([ '0', '1' ].includes(process.env.M1_HEADLESS));
    const extend = scenario === 'extend';
    if (extend) assert.equal(process.env.M1_HEADLESS, '1');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm2-life-'));
    let lab, host, server;
    try {
        host = await createHost(tmp);
        server = await site();
        lab = new Lab(tmp, host.proxy, server);
        assert.ok(fs.existsSync(path.join(lab.extension, 'background', 'pendingRecovery.js')));
        log('LAUNCH');
        await lab.launch();
        log('CONFIGURE');
        await allowPrivate(lab);
        if (extend) {
            assert.equal(await lab.eval(() => keepass.associate(null)), 2);
            await wait(async () => await lab.status() === 'ready');
        }
        host.locked = true;
        await wait(async () => (await lab.status()) === 'locked');
        log('OBSERVE');
        await installObserver(lab);
        log('READY');
        if (extend) {
            await extensionScenario(lab, host);
        } else {
            const win = await submitOnce(lab);
            if (scenario === 'normal') await at(120000);
            await closeLast(lab, win);
            if (scenario === 'normal') {
                await at(479000);
                assert.equal((await snapshot(lab)).stats.attempts, 0);
                await at(480000);
            } else {
                await waitForResume(scenario === 'sleep9' ? 540000 : 660000);
            }
            if (scenario !== 'sleep11') {
                await checkAlert(lab);
                if (scenario === 'normal') await at(540000);
                await reopen(lab);
                await at(600000);
            }
        }
        await wait(async () => {
            const sample = await snapshot(lab);
            return !sample.count && !sample.alarm;
        });
        await delay(1000);
        const sample = await snapshot(lab);
        const { attempts, accepted, denied, anonymous, alarmEvents } = sample.stats;
        assert.equal(sample.count + sample.active, 0);
        assert.equal(attempts, scenario === 'sleep11' ? 0 : 1);
        assert.equal(anonymous, attempts);
        assert.equal(lab.server.posts, extend ? 2 : 1);
        assert.equal(host.writes, 0);
        if (extend) {
            const audit = await lab.footprint();
            assert.equal(audit.limits + audit.markers, 0);
            assert.equal((await lab.metadata()).alarms, 0);
            assert.equal(host.entries.length, 0);
        }
        log('EXPIRED', { attempts, accepted, denied, alarmEvents, count: sample.count, writes: host.writes });
        if (denied) process.exitCode = 2;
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

if (process.argv[2] === '--help') {
    console.log('M1_OUTPUT=<build> M1_HEADLESS=1 node m2/lifecycle.cjs [normal|sleep9|sleep11|extend]');
} else {
    run(process.argv[2] || 'normal').catch(() => {
        log('FAILED_AFTER_' + stage);
        process.exitCode = 1;
    });
}
