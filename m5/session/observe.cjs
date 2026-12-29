'use strict';

const { wait } = require('../../m1/browser.cjs');
const { check, need } = require('./safety.cjs');

// M2 lifecycle and toolbar observations, with per-mode API correlation. Leave
// Chrome's real notification, alarm, icon and window operations in place.
// Keep the random notification IDs in the worker, never in the evidence.
function observe() {
    const attempts = [], icons = new Map();
    let openings = 0, alarms = 0, globalIcons = 0;
    const notify = chrome.notifications.create.bind(chrome.notifications);
    const create = (...args) => {
        const [key, data] = args;
        const anonymous = args.length === 2 && typeof key === 'string' &&
            /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(key) &&
            data?.title === 'KeePassXC-Browser' && data.type === 'basic' &&
            data.message === '请回到提交时使用的窗口类型，打开扩展处理。' &&
            data.iconUrl === chrome.runtime.getURL('icons/keepassxc_64x64.png') && Object.keys(data).length === 4;
        const call = { key, at: Date.now(), anonymous, result: 'pending' };
        attempts.push(call);
        // Never forward a non-anonymous payload, even from a faulty build.
        if (!anonymous) {
            call.result = 'blocked';
            throw Error('Unexpected notification payload');
        }
        try {
            const reply = notify(...args);
            reply.then(id => { call.result = id === key ? 'accepted' : 'unexpected-id'; },
                () => { call.result = 'denied'; });
            return reply;
        } catch (error) {
            call.result = 'denied';
            throw error;
        }
    };
    chrome.notifications.create = create;
    chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === 'registration-expiry') alarms++; });
    chrome.windows.onCreated.addListener(win => { if (win.incognito) openings++; });
    const draw = browser.action.setIcon.bind(browser.action);
    function glyph(image) {
        if (!image) return -1;
        const { width, data } = image;
        const px = x => Math.floor((x + 0.5) * width / 16);
        const pixels = [];
        for (let y = 1; y <= 5; y++) {
            let line = '';
            for (let x = 12; x <= 14; x++) {
                const i = 4 * (px(y) * width + px(x));
                const rgb = data[i] << 16 | data[i + 1] << 8 | data[i + 2];
                line += rgb === 0xffe236 ? '#' : '.';
            }
            pixels.push(line);
        }
        return ['.../.../.../.../...', '.#./##./.#./.#./###', '###/..#/###/#../###',
            '###/..#/###/..#/###'].indexOf(pixels.join('/'));
    }
    const setIcon = update => {
        const values = [16, 20, 32].map(size => update.path ? 0 : glyph(update.imageData?.[size]));
        const label = values.every(v => v === values[0]) ? values[0] : -1;
        if (!(update.tabId > 0) && label !== 0) globalIcons++;
        const result = draw(update);
        Promise.resolve(result).then(() => icons.set(update.tabId, label), () => icons.delete(update.tabId));
        return result;
    };
    browser.action.setIcon = setIcon;
    globalThis.m5Observe = (data, tabId) => {
        if (chrome.notifications.create !== create || browserActionWrapper.setIcon !== setIcon) return null;
        const calls = attempts.map(call => {
            call.mode ||= ['regular', 'incognito'].find(mode => data['registration-notice.' + mode]?.id === call.key);
            return { mode: call.mode, at: call.at, anonymous: call.anonymous, result: call.result };
        });
        return { calls, alarms, openings, globalIcons, label: icons.get(tabId) };
    };
    return Boolean(globalThis.m5Observe({}));
}

// No pendingSession.execute(), panel refresh, fake alarms or time overrides.
// Only return timing metadata and equality results from session storage.
async function sample(c, tab) {
    const state = await c.eval(async ({ rows, origin, tab }) => {
        const data = await chrome.storage.session.get(null);
        const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
        const result = { at: Date.now(), rows: [], warnings: 0, normal: 0, private: 0,
            alarm: Boolean(await chrome.alarms.get('registration-expiry')), observer: globalThis.m5Observe?.(data, tab) };
        for (const win of windows) {
            if (win.incognito) result.private++;
            else result.normal++;
            if (win.focused) result.focused = win.incognito ? 'incognito' : 'regular';
        }
        for (const mode of ['regular', 'incognito']) {
            if (data['registration-error.' + mode]) result.warnings++;
            result[mode] = pendingSession.count(mode);
            for (const item of data['registration.' + mode] || []) {
                const index = rows.findIndex(v => v.mode === mode && v.username === item.username && v.password === item.password);
                const valid = item.mode === mode && item.route === 'pending' && item.phase === 'idle' &&
                    item.origin === origin && item.topOrigin === origin && item.attempts.length === 1 &&
                    item.attempts[0].kind === 'register' && item.result === 'unconfirmed';
                result.rows.push({ index, valid, created: item.createdAt, end: item.expiresAt,
                    extended: item.extended, reminded: item.reminded, mode });
            }
        }
        return result;
    }, { rows: c.rows, origin: c.server.origin, tab: tab?.id });
    need(state.normal > 0 && (!c.observing || state.observer), 'lost-window-or-observer');
    check(!state.warnings && !state.observer?.globalIcons, 'session-warning-or-global-count');
    return state;
}

function correct(state, expected, reminded) {
    return state.rows.length === expected.length &&
        ['regular', 'incognito'].every(mode => state[mode] === expected.filter(v => v.mode === mode).length) &&
        expected.every((e, index) => {
            const item = state.rows.find(i => i.index === index);
            return item?.valid && item.mode === e.mode && item.created === e.created &&
                item.extended === e.extended && item.end === e.created + (e.extended ? 1200000 : 600000) &&
                (reminded === undefined || item.reminded === reminded);
        });
}
async function verify(c, reminded) {
    const state = await sample(c);
    check(correct(state, c.rows, reminded), 'unexpected-candidate-or-deadline');
    return state;
}
async function audit(c) {
    const result = await c.eval(async markers => {
        const local = JSON.stringify(await chrome.storage.local.get(null));
        const sync = JSON.stringify(await chrome.storage.sync.get(null));
        const state = await chrome.storage.session.get(null);
        const count = text => markers.filter(m => text.includes(m)).length;
        const pending = count(JSON.stringify([state['registration.incognito'], state['registration.regular']]));
        delete state['registration.incognito'];
        delete state['registration.regular'];
        return { pending, local: count(local), sync: count(sync), otherSession: count(JSON.stringify(state)) };
    }, c.markers);
    check(result.pending === c.rows.length * 2 && !result.local && !result.sync && !result.otherSession &&
        !c.leaks && c.positives > 0, 'candidate-outside-trusted-storage');
    c.report('PRIVACY', { ...result, console: c.leaks, positiveConsole: c.positives, debug: true });
}
async function icon(c, tab, expected) {
    await wait(async () => (await sample(c, tab)).observer?.label === expected);
    check(await c.eval(async tabId => await chrome.action.getBadgeText({ tabId }) === '', tab.id), 'badge-overwritten');
}
module.exports = { observe, sample, correct, verify, audit, icon };
