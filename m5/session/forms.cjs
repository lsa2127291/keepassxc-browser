'use strict';

const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { id } = require('../../m1/identity.cjs');
const { Toolbar, wait } = require('../../m1/browser.cjs');
const { sample, verify, icon } = require('./observe.cjs');
const { need, check } = require('./safety.cjs');

async function focus(c, tab) {
    await c.eval(async ({ id, windowId }) => {
        await chrome.windows.update(windowId, { focused: true });
        await chrome.tabs.update(id, { active: true });
    }, tab);
    await wait(() => c.eval(async ({ id, windowId, incognito }) => {
        const t = await chrome.tabs.get(id);
        return t.incognito === incognito && t.windowId === windowId && t.active && t.status === 'complete' &&
            (await chrome.windows.get(windowId)).focused;
    }, tab));
}
async function openPrivate(c) {
    c.step = 'open-private-window';
    const tab = await c.eval(async url => {
        const [t] = (await chrome.windows.create({ incognito: true, url, focused: true })).tabs;
        return { id: t.id, windowId: t.windowId, incognito: t.incognito };
    }, c.server.origin + '/home');
    check(tab.incognito && tab.windowId !== c.regular.windowId, 'private-window');
    await focus(c, tab);
    return tab;
}
async function closePrivate(c, tab) {
    c.step = 'close-last-private-window';
    await c.eval(windowId => chrome.windows.remove(windowId), tab.windowId);
    await wait(async () => (await sample(c)).private === 0);
    await focus(c, c.regular);
}

// A fresh tab submits to the M1 loopback POST counter. Its reply redirects
// and closes the tab. No query string, trace or network-body recording.
async function submit(c, window, ignored) {
    const mode = window.incognito ? 'incognito' : 'regular';
    const url = c.server.origin + '/' + (ignored || 'signup');
    const before = c.server.posts;
    const input = { username: randomUUID(), password: randomUUID() };
    c.markers.push(input.username, input.password);
    c.step = 'open-' + mode + '-form';
    const tab = await c.eval(async ({ windowId, url }) => {
        const t = await chrome.tabs.create({ url, windowId, active: true });
        return { id: t.id, windowId: t.windowId, incognito: t.incognito };
    }, { windowId: window.windowId, url });
    check(window.incognito === tab.incognito && window.windowId === tab.windowId, 'form-owner');
    await focus(c, tab);
    let target;
    await wait(async () => {
        const targets = (await c.session.send('Target.getTargets')).targetInfos.filter(t => t.type === 'page' && t.url === url);
        need(targets.length < 2, 'ambiguous-form');
        target = targets[0];
        return !!target;
    });
    const form = new Toolbar(c.session);
    form.id = (await c.session.send('Target.attachToTarget', { targetId: target.targetId })).sessionId;
    c.step = 'ready-' + mode + '-form';
    await wait(() => form.evaluate(full => document.readyState === 'complete' && document.hasFocus() && !document.hidden &&
        (full || Array.from(document.querySelectorAll('div')).some(el => el.style.all === 'unset')), ignored === 'ignoreFull'));
    const point = await form.evaluate(({ username, password }) => {
        const [account, pass, repeat] = document.querySelectorAll('input');
        if (account.value || pass.value || repeat.value) return;
        account.value = username;
        pass.value = repeat.value = password;
        const button = document.querySelector('button');
        const box = button.getBoundingClientRect();
        const x = box.x + box.width / 2, y = box.y + box.height / 2;
        return document.elementFromPoint(x, y) === button ? { x, y } : null;
    }, input);
    check(point, 'obstructed-or-prefilled');
    c.step = 'submit-' + mode;
    const click = Date.now();
    for (const type of ['mousePressed', 'mouseReleased']) {
        await form.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
    }
    c.step = 'website-post';
    await wait(() => c.server.posts >= before + 1);
    c.step = 'redirect-close';
    // A tab created by chrome.tabs.create can reject window.close(). Close
    // it as soon as Chrome commits /done, before reading any pending state.
    await wait(() => c.eval(async ({ id, done }) => {
        const current = await chrome.tabs.get(id).catch(() => null);
        if (!current) return true;
        if (current.url !== done) return false;
        await chrome.tabs.remove(id).catch(() => {});
        return !await chrome.tabs.get(id).catch(() => null);
    }, { id: tab.id, done: c.server.origin + '/done' }));
    check(c.server.posts === before + 1, 'site-count');
    if (ignored) {
        await delay(500);
        await verify(c);
        return;
    }
    c.step = 'verify-' + mode + '-handoff';
    const index = c.rows.length;
    const row = { ...input, mode, extended: false };
    c.rows.push(row);
    let observed;
    await wait(async () => {
        observed = (await sample(c)).rows.find(r => r.index === index);
        return !!observed;
    });
    row.created = observed.created;
    check(row.created >= click && row.created <= Date.now(), 'handoff-clock');
    await verify(c, false);
    return row.created;
}

// Resolve the extension's real isolated world. The main world having no
// chrome.storage would be insufficient evidence of the access boundary.
async function content(c) {
    c.step = 'content-script-access';
    const session = await c.context.newCDPSession(c.home);
    const worlds = [];
    session.on('Runtime.executionContextCreated', ({ context }) => {
        if (context.auxData?.type === 'isolated') worlds.push(context.id);
    });
    try {
        await session.send('Runtime.enable');
        const evaluate = async (contextId, fn) => {
            const answer = await session.send('Runtime.evaluate', {
                contextId, expression: '(' + fn.toString() + ')()', awaitPromise: true, returnByValue: true
            });
            need(!answer.exceptionDetails, 'isolated-script');
            return answer.result.value;
        };
        const owned = [];
        for (const world of worlds) {
            if (await evaluate(world, () => typeof kpxc === 'object' && chrome?.runtime?.id) === id) owned.push(world);
        }
        need(owned.length === 1, 'isolated-world');
        const denied = await evaluate(owned[0], async () => {
            let denied = !chrome.storage.session;
            if (!denied) {
                try { await chrome.storage.session.get(null); } catch { denied = true; }
            }
            const send = action => chrome.runtime.sendMessage({ action });
            const legacy = await send('page_get_submitted');
            const queries = await Promise.all(['pending_list', 'pending_open', 'pending_clear', 'pending_extend'].map(send));
            return denied && kpxc.settings.debugLogging && !!legacy && !Object.keys(legacy).length &&
                queries.every(r => r == null || (r.ignored === true && Object.keys(r).length === 1));
        });
        check(denied, 'content-read-or-operation');
        await verify(c);
        c.report('CONTENT_BOUNDARY', { isolatedWorld: true, reads: 0, operations: 0, debug: true });
    } finally { await session.detach(); }
}

async function inspect(c, panel, tab, ready) {
    const mode = tab.incognito ? 'incognito' : 'regular';
    const own = c.rows.filter(r => r.mode === mode);
    const other = c.rows.filter(r => r.mode !== mode);
    c.step = (ready ? 'ready-' : 'disconnected-') + mode + '-panel';
    await wait(() => panel.evaluate(({ expected, ready, origin, foreign }) => {
        const root = document.querySelector('#recovery');
        const rows = Array.from(root.querySelectorAll('article'));
        const body = JSON.stringify([document.body.outerHTML, ...Array.from(document.querySelectorAll('input'), i => i.value)]);
        if (document.readyState !== 'complete' || foreign.some(r => body.includes(r.username) || body.includes(r.password)) ||
            expected.some(r => body.includes(r.password))) return false;
        if (!expected.length) return root.hidden && !root.childElementCount;
        if (root.hidden || root.querySelector('h2')?.innerText !== '待保存 · ' + expected.length) return false;
        if (!ready) {
            return !rows.length && !root.querySelector('input') && root.innerText.includes('连接已断开') &&
                !body.includes(origin) && !expected.some(r => body.includes(r.username)) &&
                Number(root.querySelector('time')?.dataset.deadline) === Math.min(...expected.map(r => r.created + 600000));
        }
        return rows.length === expected.length && expected.every(r => {
            const item = rows.find(el => el.querySelector('.account')?.textContent === r.username);
            const buttons = item && Array.from(item.querySelectorAll('button')).filter(b => b.textContent === '延长 10 分钟');
            return !!item && item.querySelector('strong')?.textContent === origin &&
                Number(item.querySelector('time').dataset.deadline) === r.created + (r.extended ? 1200000 : 600000) &&
                item.textContent.includes('已延长一次') === r.extended && buttons.length === (r.extended ? 0 : 1) &&
                buttons.every(b => !b.disabled && b.checkVisibility());
        });
    }, { expected: own, ready, origin: c.server.origin, foreign: other }));
    const tree = await panel.send('Accessibility.getFullAXTree', {});
    const text = JSON.stringify(tree);
    check(tree.nodes.length && c.rows.every(r => !text.includes(r.password)) &&
        other.every(r => !text.includes(r.username)) && (ready || !text.includes(c.server.origin) &&
            own.every(r => !text.includes(r.username))), 'accessible-tree-leak');
}

async function show(c, tab, ready, action) {
    c.step = 'focus-panel';
    await focus(c, tab);
    const count = c.rows.filter(r => (r.mode === 'incognito') === tab.incognito).length;
    c.step = 'toolbar-glyph';
    await icon(c, tab, count);
    c.step = 'action-popup';
    const panel = await c.panel(tab.windowId);
    try {
        await inspect(c, panel, tab, ready);
        if (action) await action(panel);
    } finally { await panel.close(); }
}
module.exports = { focus, openPrivate, closePrivate, submit, content, show, inspect };
