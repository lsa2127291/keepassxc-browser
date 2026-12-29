'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { wait } = require('../../m1/browser.cjs');
const { check, need } = require('./safety.cjs');
const { openPrivate, closePrivate, submit, content, show, inspect } = require('./forms.cjs');
const { observe, sample, verify, audit } = require('./observe.cjs');
const { reconnect, counters } = require('./peer.cjs');

async function lifecycle(c) {
    c.rows = [];
    await c.open();
    await submit(c, c.regular, 'ignoreFull');
    await submit(c, c.regular, 'ignoreNormal');
    check(c.server.posts === 2, 'ignored-post-count');
    c.report('IGNORE_RULES', { syntheticRules: 2, websitePosts: 2, captured: 0, manualSave: 'BLOCKED' });

    for (const action of ['reload', 'exit']) {
        const tab = await openPrivate(c);
        await submit(c, tab);
        await submit(c, c.regular);
        await closePrivate(c, tab);
        await verify(c, false);
        await audit(c);
        c.report('BEFORE_RESET', { action, regular: 1, incognito: 1, live: true });
        if (action === 'reload') await c.reload();
        else {
            const pid = c.child.pid;
            await c.close();
            await c.open();
            check(c.child.pid !== pid, 'reused-browser-process');
        }
        c.rows = [];
        const after = await verify(c);
        check(!after.alarm, 'stale-alarm');
        await audit(c);
        c.report('AFTER_RESET', { action, regular: 0, incognito: 0, sameProfile: true,
            settingsRetained: true, alarm: false, newProcess: action === 'exit' });
    }
}

// Node's wall and monotonic clocks must advance during the real run. A
// stalled machine yields insufficient evidence for the normal-running case.
async function until(c, deadline) {
    while (Date.now() < deadline) {
        const before = Date.now();
        await delay(Math.max(1, Math.min(deadline - before, 1000)));
        need(!c.interrupted && Date.now() - before < 10000 &&
            Math.abs(Date.now() - c.wall - (performance.now() - c.monotonic)) < 3000, 'clock-or-scheduler-gap');
    }
}

function alerts(calls, rows) {
    check(calls.length === 2 && calls.every(call => call.anonymous && ['accepted', 'denied'].includes(call.result)),
        'notification-count-payload-or-result');
    const offsets = {};
    for (const mode of ['incognito', 'regular']) {
        const matched = calls.filter(call => call.mode === mode);
        const first = Math.min(...rows.filter(r => r.mode === mode).map(r => r.created));
        check(matched.length === 1, 'notification-mode');
        offsets[mode] = matched[0].at - first;
        check(offsets[mode] >= 480000 && offsets[mode] < 540000, 'notification-time');
    }
    return offsets;
}

async function reminders(c) {
    c.step = 'before-reminder';
    await until(c, c.start + 479000);
    const early = await verify(c, false);
    need(early.at < c.start + 480000, 'missed-before-reminder-sample');
    check(!early.observer.calls.length && !early.private && early.observer.openings === 1, 'early-notification-or-window');
    c.report('BEFORE_8_MIN', { elapsedMs: early.at - c.start, calls: 0, privateOpen: 0, focused: early.focused });
    c.step = 'minute-eight';
    await until(c, c.start + 480000);
    let s;
    do {
        s = await sample(c);
        check(!s.private && s.observer.openings === 1, 'notification-opened-window');
        if (s.rows.every(r => r.reminded) && s.observer.calls.length >= 2 &&
            s.observer.calls.every(call => call.result !== 'pending')) break;
        await delay(150);
    } while (Date.now() < c.start + 535000 && !c.interrupted);
    const calls = s.observer.calls;
    const accepted = calls.filter(call => call.result === 'accepted').length;
    c.report('NOTIFICATION_API', { elapsedMs: s.at - c.start, attempts: calls.length, accepted,
        denied: calls.filter(call => call.result === 'denied').length,
        anonymous: calls.filter(call => call.anonymous).length, alarms: s.observer.alarms,
        marked: s.rows.filter(r => r.reminded).length, privateOpen: s.private, osDisplay: 'BLOCKED' });
    const offsets = alerts(calls, c.rows);
    await verify(c, true);
    c.report('MERGED', { firstAfterMs: offsets, privateItems: 3, privateCalls: 1, regularItems: 1, regularCalls: 1 });
    c.denied = accepted !== 2;
    await until(c, c.start + 540000);
}

async function actions(c, tab, timed) {
    await reconnect(c);
    const selected = c.rows[1];
    await show(c, tab, true, async panel => {
        c.step = 'extend-selected';
        // Dispatch the two clicks at the selected button. The popup disables
        // the first control synchronously. Never locate a different row.
        const point = await panel.evaluate(account => {
            const article = [...document.querySelectorAll('#recovery article')]
                .find(a => a.querySelector('.account')?.textContent === account);
            return [...article.querySelectorAll('button')].find(btn => btn.textContent === '延长 10 分钟');
        }, selected.username, true);
        need(point, 'extension-control');
        for (const clickCount of [1, 2]) {
            for (const type of ['mousePressed', 'mouseReleased']) {
                await panel.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount });
            }
        }
        await panel.has('已延长一次');
        selected.extended = true;
        await inspect(c, panel, tab, true);
    });
    await verify(c, timed);
    await show(c, tab, true);
    await show(c, c.regular, true, async panel => {
        c.step = 'regular-clear';
        await panel.click('清空本模式');
        await panel.click('确认清空本模式');
        await wait(() => panel.evaluate(() => document.querySelector('#recovery').hidden));
    });
    c.rows = c.rows.filter(r => r.mode === 'incognito');
    await verify(c, timed);
    await show(c, c.regular, true);
    await show(c, tab, true);
    await audit(c);
    c.report('ISOLATED_ACTIONS', { elapsedMs: Date.now() - c.start, clicks: 2, extended: 1, secondButton: false,
        selectedDeadlineMs: 1200000, otherDeadlineMs: 600000, regularAfterClear: 0, privateAfterClear: 3,
        ...await counters(c) });
}

// Observe deletion in raw storage with all popups closed. Never call any
// extension sweep, refresh a popup or change the clock to force expiration.
async function expire(c, extended) {
    c.step = extended ? 'minute-twenty' : 'minute-ten';
    const due = c.rows.filter(r => r.extended === extended);
    const duration = extended ? 1200000 : 600000;
    const first = Math.min(...due.map(r => r.created)) + duration;
    const last = Math.max(...due.map(r => r.created)) + duration;
    await until(c, first - 2000);
    const before = await verify(c, true);
    need(before.at < first, 'missed-before-expiry-sample');
    check(before.observer.calls.length === 2 && before.alarm, 'repeat-reminder-or-no-expiry-alarm');
    const removed = new Map();
    let state;
    do {
        state = await sample(c);
        for (const [index, r] of c.rows.entries()) {
            const present = state.rows.some(x => x.index === index);
            if (present) check(!removed.has(index), 'expired-item-returned');
            else if (!removed.has(index)) {
                check(r.extended === extended && state.at >= r.created + duration, 'removed-too-early-or-wrong-row');
                removed.set(index, state.at - r.created);
            }
        }
        if (removed.size === due.length && state.alarm === (c.rows.length > due.length)) break;
        await delay(100);
    } while (Date.now() < last + 15000 && !c.interrupted);
    check(removed.size === due.length, 'expiry-not-observed');
    c.rows = c.rows.filter(r => r.extended !== extended);
    const after = await verify(c, true);
    check(after.alarm === !!c.rows.length && after.observer.calls.length === 2, 'alarm-or-repeat-reminder');
    c.report(extended ? 'EXPIRED_20_MIN' : 'EXPIRED_10_MIN', { beforeMs: before.at - c.start,
        removalAfterMs: [...removed.values()], remaining: c.rows.length, alarm: after.alarm, attempts: 2 });
    await audit(c);
}

async function scenario(c) {
    await lifecycle(c);
    const timed = c.input.mode !== 'quick';
    c.step = 'observe-browser-apis';
    c.observing = await c.eval(observe);
    need(c.observing, 'api-observer');
    const tab = await openPrivate(c);
    c.wall = Date.now();
    c.monotonic = performance.now();
    c.start = await submit(c, tab);
    await submit(c, tab);
    await submit(c, tab);
    await submit(c, c.regular);
    const offsets = c.rows.map(r => r.created - c.start);
    check(offsets.every((v, i) => i ? v > offsets[i - 1] && v < 30000 : v === 0), 'submission-window');
    await content(c);
    await audit(c);
    await show(c, tab, false);
    const initial = await verify(c, false);
    check(initial.alarm && initial.private === 1 && initial.observer.openings === 1 && !initial.observer.calls.length,
        'initial-session');
    c.report('COMMITTED', { firstWallMs: c.start, offsetsMs: offsets, private: 3, regular: 1,
        websitePosts: c.server.posts, alarm: true, timed });
    if (timed) await until(c, c.start + 120000);
    await closePrivate(c, tab);
    const closed = await verify(c, false);
    check(closed.private === 0 && !closed.observer.calls.length && closed.observer.openings === 1, 'last-private-close');
    if (timed) need(closed.at - c.start < 130000, 'missed-two-minute-close');
    c.report('CLOSED', { elapsedMs: closed.at - c.start, privateOpen: 0, privateRetained: 3,
        regular: 1, focused: closed.focused });
    await show(c, c.regular, false);
    if (timed) await reminders(c);
    const preOpen = await verify(c, timed);
    check(preOpen.private === 0 && preOpen.observer.openings === 1 &&
        preOpen.observer.calls.length === (timed ? 2 : 0), 'unexpected-private-window-or-reminder');
    const reopened = await openPrivate(c);
    const after = await verify(c, timed);
    const remaining = c.start + 600000 - after.at;
    check(after.private === 1 && after.observer.openings === 2, 'reopened-window');
    if (timed) need(remaining > 45000 && remaining <= 60000, 'missed-nine-minute-reopen');
    await show(c, reopened, false);
    c.report('REOPENED', { elapsedMs: after.at - c.start, remainingMs: remaining, private: 3, regular: 1,
        focused: after.focused, realPopup: true, glyphSizes: [16, 20, 32] });
    if (c.input.mode !== 'offline') await actions(c, reopened, timed);
    if (timed) {
        await expire(c, false);
        if (c.input.mode !== 'offline') {
            await until(c, c.rows[0].created + 1081000);
            check((await verify(c, true)).observer.calls.length === 2, 'second-extension-reminder');
            await expire(c, true);
            c.report('FINAL_PEER', await counters(c));
        }
        await show(c, reopened, c.input.mode !== 'offline');
        await show(c, c.regular, c.input.mode !== 'offline');
    }
    check(c.server.posts === 10 && !c.leaks, 'final-post-count-or-console-leak');
}

module.exports = { scenario, alerts };
