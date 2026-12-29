'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { Lab, wait } = require('../../m1/browser.cjs');
const { host } = require('../../m1/identity.cjs');
const { submit, inspect } = require('../session/forms.cjs');
const { verify, audit } = require('../session/observe.cjs');
const { need, check, preflight } = require('../session/safety.cjs');
const { install } = require('./peer.cjs');

const metadata = c => Lab.prototype.metadata.call(c);
async function peer(c, action = 'stats', row = c.rows[0]) {
    need(!c.interrupted, 'interrupted');
    const s = await c.eval(args => globalThis.m5Recovery?.(args), { action, row });
    need(s, 'lost-test-peer');
    check(!s.errors, 'unexpected-native-request');
    return s;
}

async function prepare(c, first) {
    c.step = 'initial-condition';
    if (!first) {
        await peer(c, 'lock');
        await wait(() => c.eval(() => keepass.isConnected && keepass.isDatabaseClosed));
    }
    const created = await submit(c, c.regular);
    need(c.redirects === c.server.posts && c.landings === c.server.posts, 'missing-redirect-evidence');
    const panel = await c.panel();
    if (first) {
        await inspect(c, panel, c.regular, false);
        c.step = 'toolbar-reconnect-and-associate';
        await peer(c, 'deny');
        await peer(c, 'online');
        await panel.click('重连');
        await panel.click('前往关联');
        await panel.has('无法核实条目');
        check((await peer(c)).denied > 0 && !await panel.visible('确认新增'), 'denied-read-offers-add');
        await peer(c, 'allow');
        await panel.click('再核对');
    } else {
        c.step = 'locked-popup';
        await panel.has('密码库已锁定');
        check(!await panel.visible(c.rows[0].username) && !await panel.visible(c.server.origin) &&
            !await panel.visible(c.rows[0].password), 'locked-disclosure');
        await peer(c, 'unlock');
    }
    await inspect(c, panel, c.regular, true);
    await panel.close();
    await verify(c, false);
    c.step = 'reopen-before-confirmation';
    const reopened = await c.panel();
    await inspect(c, reopened, c.regular, true);
    await audit(c);
    c.report('HANDOFF', { scenario: c.scenario, from: first ? 'disconnected' : 'locked', pending: 1,
        cumulativePosts: c.server.posts, redirects303: c.redirects, landings: c.landings,
        closed: true, originalDeadline: true, afterMs: Date.now() - created });
    return reopened;
}

async function confirm(c, panel, outcome, before, retry = false) {
    c.step = retry ? 'new-consent' : 'consent';
    const disabled = () => panel.evaluate(() =>
        document.querySelector('#recovery article .confirmation button')?.disabled);
    await panel.has('确认新增');
    check(await disabled(), 'enabled-without-consent');
    await panel.click('我已核实注册成功');
    if (retry) {
        check(await disabled(), 'retry-without-resolution');
        await panel.click('我已排除故障');
        check(await disabled(), 'retry-without-nonwrite');
        await panel.click('我已核实上次没有写入');
    }
    const s = await peer(c, outcome);
    check(await disabled() === false && s.writes === before.writes && s.entries === before.entries && !s.matches,
        'early-write-or-invalid-consent');
    c.step = 'confirm-' + outcome;
    if (outcome === 'drop') {
        // Like session's extension test, dispatch both clicks to the original
        // button location. No second lookup, script click or direct command.
        const point = await panel.evaluate(() => document.querySelector('#recovery article .confirmation button'), null, true);
        need(point, 'confirmation-control');
        for (const clickCount of [1, 2]) {
            for (const type of ['mousePressed', 'mouseReleased']) {
                await panel.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount });
            }
        }
    } else await panel.click('确认新增');
    await wait(async () => {
        const now = await peer(c);
        return outcome === 'hold-read' ? now.held : now.writes > before.writes;
    });
    const now = await peer(c);
    check(now.reviews > s.reviews && now.writes - before.writes === Number(outcome !== 'hold-read'),
        'missing-fresh-review-or-repeat');
    return s;
}

async function outstanding(c, panel, phase) {
    await panel.has(phase === 'waiting' ? '等待 KeePassXC 确认' : '写入待核实');
    const m = await metadata(c);
    check(m.pending === 1 && m.phase === phase && m.expires === c.rows[0].created + 600000 &&
        !await panel.visible('当前库已查到') && !await panel.visible('确认新增') && !await panel.visible('确认更新'),
        'unverified-write-state');
}

async function lostReceipt(c, panel, before) {
    c.step = 'unacknowledged-write';
    await outstanding(c, panel, 'waiting');
    const sent = await c.eval(async () => (await chrome.storage.session.get('registration.regular'))
        ['registration.regular'][0].sentAt);
    const start = performance.now(), wall = Date.now();
    const s = await peer(c);
    check(Number.isSafeInteger(sent) && sent >= s.delivered && sent <= wall, 'invalid-delivery-time');
    check(s.matches === 1 && !s.readBack && s.drops === before.drops + 1 &&
        s.receipts === before.receipts, 'drop-fixture');
    await panel.close();
    panel = await c.panel();
    await outstanding(c, panel, 'waiting');
    c.step = 'real-time-wait';
    while (Date.now() - sent < 30000) {
        const at = Date.now();
        const m = await metadata(c);
        if (Date.now() - sent < 30000) check(m.phase === 'waiting' && m.pending === 1, 'early-timeout');
        need(!c.interrupted && Math.abs(Date.now() - wall - (performance.now() - start)) < 2000,
            'clock-or-scheduler-gap');
        await delay(Math.max(1, Math.min(500, sent + 30000 - at)));
    }
    await outstanding(c, panel, 'unknown');
    const failed = await peer(c);
    await panel.click('再核对');
    await outstanding(c, panel, 'unknown');
    const retried = await peer(c, 'allow');
    check(retried.denied > failed.denied && failed.denied > before.denied && !retried.readBack &&
        retried.writes === s.writes && retried.receipts === s.receipts, 'unverified-retry');
    c.report('LOST_RECEIPT', { clicks: 2, writes: retried.writes - before.writes, entries: retried.matches,
        receipts: retried.receipts - before.receipts, resends: retried.writes - s.writes,
        deniedReviews: retried.denied - before.denied, pending: 1, elapsedMs: Date.now() - s.delivered });
    await panel.click('再核对');
    return panel;
}

async function exercise(c, name, index) {
    c.scenario = name;
    if (process.platform === 'darwin') preflight(c.input);
    const before = await peer(c, 'ok');
    let panel = await prepare(c, index === 0);
    const row = c.rows[0];
    const consent = await confirm(c, panel, ['disconnected', 'locked'].includes(name) ? 'ok' : name, before);
    c.step = 'settle-' + name;
    if (name === 'failed') {
        await panel.has('明确报告写入失败');
        const failed = await peer(c);
        check(failed.entries === before.entries && failed.writes === before.writes + 1, 'failed-write');
        await confirm(c, panel, 'ok', failed, true);
    } else if (name === 'drop') {
        panel = await lostReceipt(c, panel, before);
    } else if (name === 'cancel') {
        await outstanding(c, panel, 'unknown');
        const prior = await peer(c);
        await panel.click('再核对');
        await outstanding(c, panel, 'unknown');
        check((await peer(c)).reviews > prior.reviews, 'stale-cancel-review');
        await panel.click('已核查，移除暂存');
    } else if (name === 'hold-read' || name === 'hold-write') {
        if (name === 'hold-write') await outstanding(c, panel, 'waiting');
        const held = await peer(c);
        check(held.held && !held.matches && held.entries === before.entries && held.receipts === before.receipts,
            'no-outstanding-request');
        await panel.click(name === 'hold-read' ? '放弃' : '已核查，移除暂存');
        await wait(async () => (await metadata(c)).count === 0);
        if (name === 'hold-write') {
            const unsettled = await c.eval(async () => (await chrome.storage.session.get('registration-delivery'))
                ['registration-delivery'] === true);
            check(unsettled, 'missing-unsettled-marker');
        }
        await peer(c, 'release');
    }
    c.step = 'reconcile-' + name;
    const addition = !['cancel', 'hold-read'].includes(name);
    const verifyMatch = addition && name !== 'hold-write';
    if (verifyMatch) await panel.has('当前库已查到匹配条目');
    await wait(async () => {
        const m = await metadata(c);
        return !m.count && !m.requests && !m.alarms && c.eval(async () =>
            !('registration-delivery' in await chrome.storage.session.get('registration-delivery')));
    });
    const after = await peer(c);
    await panel.close();
    const reopened = await c.panel();
    c.rows = [];
    await wait(() => reopened.evaluate(() => Boolean(document.querySelector('#maintenance h2'))));
    await inspect(c, reopened, c.regular, true);
    await reopened.close();
    await verify(c);
    await audit(c);
    const final = await peer(c, 'stats', row);
    const writes = name === 'failed' ? 2 : Number(name !== 'hold-read');
    check(after.entries === before.entries + Number(addition) && after.matches === Number(addition) &&
        (!verifyMatch || after.readBack) && after.writes === before.writes + writes &&
        final.writes === after.writes && final.entries === after.entries && final.matches === after.matches &&
        final.receipts - before.receipts === writes - Number(name === 'drop') &&
        final.associations === 1 && !final.held && c.server.posts === index + 1, 'independent-reconciliation');
    c.report('CASE', { scenario: name, sitePosts: c.server.posts - index, preConfirmWrites: consent.writes - before.writes,
        writes: final.writes - before.writes, receipts: final.receipts - before.receipts,
        entryDeltas: [consent, after, final].map(s => s.entries - before.entries), matches: final.matches,
        freshReadBack: after.readBack, reviews: final.reviews - before.reviews, deniedReviews: final.denied - before.denied,
        lastWriteAfterCaptureMs: writes ? final.delivered - row.created : null, pendingAfterReopen: 0 });
}

async function scenario(c) {
    c.rows = [];
    await c.open();
    c.step = 'memory-transport';
    preflight(c.input);
    need(await c.eval(install, { host, origin: c.server.origin }), 'test-peer-unavailable');
    // Count the redirect and landing independently of the site's POST counter.
    // Never request headers or bodies, and never pause a response.
    c.redirects = c.landings = 0;
    c.context.on('response', response => {
        if (response.url() === c.server.origin + '/submit' && response.status() === 303) c.redirects++;
        if (response.url() === c.server.origin + '/done' && response.status() === 200) c.landings++;
    });
    const cases = ['disconnected', 'locked', 'drop', 'cancel', 'failed', 'hold-read', 'hold-write'];
    for (const [i, name] of cases.entries()) await exercise(c, name, i);
    const s = await peer(c);
    check(s.writes === 7 && s.entries === 5 && s.drops === 1 && s.receipts === 6 && !c.leaks &&
        c.server.posts === cases.length && c.redirects === cases.length && c.landings === cases.length,
        'final-counter-or-console');
    c.report('MEMORY_TOTALS', { cases: cases.length, sitePosts: c.server.posts, redirects303: c.redirects,
        landings: c.landings, writes: s.writes,
        entries: s.entries, receipts: s.receipts, drops: s.drops, deniedReviews: s.denied, errors: s.errors });
}

module.exports = { scenario };
