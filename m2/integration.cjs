'use strict';

// M1_OUTPUT=/path/to/build M1_HEADLESS=1 node m2/integration.cjs [group ...]
// A new, private Chrome for Testing profile and an encrypted memory peer per
// group. No real host, browser profile, clipboard, trace, video or screenshot.
// All checks below compare synthetic inputs in memory. Print only counts,
// booleans and fixed stage names, including on Playwright or protocol errors.
delete process.env.DEBUG;
delete process.env.PWDEBUG;
process.env.M1_HEADLESS ??= '1';
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { expect } = require('@playwright/test');
const { Lab, Toolbar, root, site, wait } = require('../m1/browser.cjs');
const { createHost } = require('../m1/mock.cjs');

let stage = 'setup';
const check = ok => {
    if (!ok) throw Error('Fixture check failed');
};
const mark = name => {
    stage = name;
};
const uuid = () => randomUUID().replaceAll('-', '');
const auth = 'https://accounts.kpxc.test';
const popupTarget = target => target.url.startsWith(root + 'popups/');
const workerTarget = target => target.type === 'service_worker' && target.url.startsWith(root);
const targets = async (lab, filter) => (await lab.session.send('Target.getTargets')).targetInfos.filter(filter);

async function pointer(channel, point, twice = false) {
    for (let clickCount = 1; clickCount <= (twice ? 2 : 1); clickCount++) {
        for (const type of [ 'mousePressed', 'mouseReleased' ]) {
            await channel.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount });
        }
    }
}

// Chrome's actual action bubble is a browser-owned target. Inspect it through
// CDP but authorize only by dispatching pointer or keyboard input to a visible
// control. Never synthesize a port command, click() in JS, or patch a grant.
class Popup {
    constructor(ui, run) {
        this.ui = ui;
        this.origin = run.lab.server.origin;
        this.fingerprint = run.host.hash.slice(0, 12);
    }
    eval(fn, arg) {
        return this.ui.evaluate(fn, arg);
    }
    has(text) {
        return this.ui.has(text);
    }
    close() {
        return this.ui.close();
    }

    async point(type, key, expires) {
        let point;
        await wait(async () => {
            point = await this.eval(({ type, key, expires }) => {
                const root = document.getElementById('recovery');
                const scope = expires ? Array.from(root.querySelectorAll('article')).find(node =>
                    Number(node.querySelector('time').dataset.deadline) === expires) : root;
                if (!scope || root.hidden) return;
                const candidates = Array.from(scope.querySelectorAll('button,input')).filter(node => {
                    if (node.disabled || !node.checkVisibility()) return false;
                    if (type === 'button') return node.tagName === 'BUTTON' && node.textContent === key;
                    if (node.tagName !== 'INPUT' || node.type !== type) return false;
                    return type === 'radio' ? node.value === key : node.dataset.check === key;
                });
                if (candidates.length !== 1) return;
                const [ node ] = candidates;
                node.scrollIntoView({ block: 'center', behavior: 'instant' });
                const rect = node.getBoundingClientRect();
                const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
                if (node.contains(document.elementFromPoint(x, y))) return { x, y };
            }, { type, key, expires });
            return !!point;
        });
        return point;
    }

    async button(name, expires, twice = false) {
        await pointer(this.ui, await this.point('button', name, expires), twice);
    }
    async select(id) {
        await pointer(this.ui, await this.point('radio', id));
        await this.selected(id);
    }
    async selected(id) {
        await wait(() => this.eval(id => {
            const selected = document.querySelectorAll('#recovery input[type=radio]:checked');
            return selected.length === 1 && selected[0].value === id;
        }, id));
    }
    async consent(keys = [ 'checked' ]) {
        const disabled = () => this.eval(() =>
            document.querySelector('#recovery article .confirmation button')?.disabled === true);
        check(await this.eval(keys => {
            const inputs = Array.from(document.querySelectorAll('#recovery article .confirmation input'));
            return inputs.length === keys.length && inputs.every((input, index) =>
                !input.checked && input.type === 'checkbox' && input.dataset.check === keys[index]);
        }, keys));
        for (const key of keys) {
            check(await disabled());
            await pointer(this.ui, await this.point('checkbox', key));
            check(await this.eval(key => Array.from(document.querySelectorAll('#recovery input'))
                .some(input => input.dataset.check === key && input.checked), key));
        }
        check(!await disabled());
    }
    async assertRow(item, ids = [], kind = 'reset') {
        await wait(() => this.eval(({ item, ids, kind, origin, fingerprint }) => {
            const root = document.getElementById('recovery');
            const cards = root.querySelectorAll('article');
            const card = cards[0];
            if (root.hidden || cards.length !== 1 || card.dataset.kind !== kind) return false;
            const choices = Array.from(card.querySelectorAll('input[type=radio]'), input => input.value).filter(Boolean);
            return card.querySelector('.account')?.textContent === (item.username || '未填写账号') &&
                card.querySelector('strong')?.textContent === origin &&
                root.querySelector('.database')?.textContent.includes(fingerprint) &&
                (!item.expires || Number(card.querySelector('time').dataset.deadline) === item.expires) &&
                !root.querySelector('input:checked') &&
                !root.textContent.includes(item.password) && choices.length === ids.length &&
                ids.every(id => choices.includes(id) && card.textContent.includes(id));
        }, { item, ids, kind, origin: this.origin, fingerprint: this.fingerprint }));
    }
    async noWriteChoice() {
        await wait(() => this.eval(() => !!document.querySelector('#recovery article')));
        check(await this.eval(() => {
            const scope = document.getElementById('recovery');
            return !!scope.querySelector('article') && !scope.querySelector('input[type=radio], .confirmation button') &&
                ![ ...scope.querySelectorAll('button') ].some(n => [ '确认新增', '确认更新' ].includes(n.textContent));
        }));
    }
    async masked(markers) {
        check(await this.eval(() => !document.querySelector('#recovery article')));
        await this.excludes(markers);
    }
    async excludes(markers) {
        check(await this.eval(values => {
            const html = document.documentElement.outerHTML;
            const inputs = Array.from(document.querySelectorAll('input'), input => input.value);
            return !values.some(v => html.includes(v) || inputs.some(value => value.includes(v)));
        }, markers));
        const tree = await this.ui.send('Accessibility.getFullAXTree', {});
        check(tree.nodes.length > 0 && !markers.some(v => JSON.stringify(tree.nodes).includes(v)));
    }
}

async function attach(lab, target) {
    const channel = new Toolbar(lab.session);
    channel.id = (await lab.session.send('Target.attachToTarget', { targetId: target.targetId })).sessionId;
    return channel;
}

class Run {
    constructor(lab, host) {
        this.lab = lab;
        this.host = host;
        this.samples = new Set();
        this.gates = new Set();
        this.stats = { submissions: 0, consoleEvents: 0, debugEvents: 0, leaks: 0, errors: 0 };
    }
    sample() {
        const value = randomUUID();
        this.samples.add(value);
        return value;
    }
    credential(username = this.sample()) {
        return { username, password: this.sample() };
    }
    entry(item, patch = {}) {
        const entry = { login: item.username, password: this.sample(), url: this.lab.server.origin,
            uuid: uuid(), hash: this.host.hash, name: 'Fixture', reference: false, expired: 'false', ...patch };
        this.host.entries.push(entry);
        return entry;
    }
    inspect(value) {
        return Array.from(this.samples).some(marker => value.includes(marker));
    }
    async start(privateAccess, debug) {
        const { lab, host } = this;
        await lab.launch();
        if (privateAccess) await lab.allowPrivate();
        await wait(() => host.connections === 1);
        check(await lab.eval(() => keepass.associate(null)) === 2);
        await wait(async () => await lab.status() === 'ready');
        const observe = value => {
            this.stats.consoleEvents++;
            if (value.includes('[Debug')) this.stats.debugEvents++;
            if (this.inspect(value)) this.stats.leaks++;
        };
        lab.context.on('console', message => observe(message.text()));
        lab.context.on('weberror', () => this.stats.errors++);
        this.debug = debug;
        // Incognito tabs and action bubbles are outside Playwright's regular
        // page list. Inspect their console events in memory at the CDP boundary.
        const observed = new Set();
        lab.session.on('Target.receivedMessageFromTarget', event => {
            if (!observed.has(event.sessionId)) return;
            const message = JSON.parse(event.message);
            if (message.method === 'Runtime.consoleAPICalled') observe(JSON.stringify(message.params.args));
            if (message.method === 'Runtime.exceptionThrown') this.stats.errors++;
        });
        this.monitor = async channel => {
            observed.add(channel.id);
            await channel.send('Runtime.enable', {});
        };
        if (debug || privateAccess) {
            const [ worker ] = await targets(lab, workerTarget);
            await this.monitor(await attach(lab, worker));
        }
        check(await lab.eval(async debug => {
            const { settings } = await chrome.storage.local.get('settings');
            Object.assign(settings, { debugLogging: debug, showLoginNotifications: true,
                autoFillSingleEntry: false, autoSubmit: false, autoReconnect: false });
            await chrome.storage.local.set({ settings });
            await page.initSettings();
            return page.settings.debugLogging === debug && page.settings.showLoginNotifications;
        }, debug));
        check(this.inspect(this.sample()));
    }
    async panel(windowId) {
        const ui = await this.lab.panel(windowId);
        await this.monitor(ui);
        return new Popup(ui, this);
    }
    async count(n, mode = 'regular') {
        await wait(() => this.lab.eval(async ({ n, mode }) => {
            const key = 'registration.' + mode;
            const rows = (await chrome.storage.session.get(key))[key] || [];
            return rows.length === n && rows.every(row => row.route === 'pending' && row.mode === mode);
        }, { n, mode }));
    }
    async expected(items, mode = 'regular') {
        await wait(() => this.lab.eval(async ({ items, mode }) => {
            const key = 'registration.' + mode;
            const records = (await chrome.storage.session.get(key))[key] || [];
            return records.length === items.length && items.every(expected => records.some(item =>
                item.route === 'pending' && item.mode === mode && item.username === expected.username &&
                item.password === expected.password && (!expected.result || item.result === expected.result) &&
                (!expected.phase || item.phase === expected.phase) && (!expected.expires || item.expiresAt === expected.expires) &&
                (!expected.attempts || item.attempts.length === expected.attempts)));
        }, { items, mode }));
    }
    async deadline(item, mode = 'regular') {
        const end = await this.lab.eval(async ({ item, mode }) => {
            const key = 'registration.' + mode;
            const records = (await chrome.storage.session.get(key))[key] || [];
            return records.find(x => x.password === item.password && x.username === item.username)?.expiresAt;
        }, { item, mode });
        check(Number.isSafeInteger(end));
        return end;
    }
    async privateData(absent = []) {
        const audit = await this.lab.eval(async ({ markers, absent }) => {
            const local = await chrome.storage.local.get(null), sync = await chrome.storage.sync.get(null);
            const state = await chrome.storage.session.get(null);
            const live = JSON.stringify(state);
            delete state['registration.regular'];
            delete state['registration.incognito'];
            const other = JSON.stringify([ local, sync, state ]);
            return { leaked: markers.filter(x => other.includes(x)).length,
                retained: absent.filter(x => live.includes(x)).length };
        }, { markers: Array.from(this.samples), absent });
        check(!audit.leaked && !audit.retained && this.stats.leaks === 0);
    }
    async clean() {
        await this.count(0);
        await this.count(0, 'incognito');
        await wait(async () => {
            const meta = await this.lab.metadata();
            return meta.requests === 0 && meta.alarms === 0 && !meta.warning;
        });
        await this.privateData(Array.from(this.samples));
        check(this.stats.errors === 0 && this.host.writes === this.host.additions + this.host.updates);
    }
    async lock() {
        this.host.locked = true;
        await wait(async () => await this.lab.status() === 'locked');
    }
    async idle() {
        await wait(async () => (await this.lab.metadata()).requests === 0);
    }
}

// Each page owns its transaction, expected body and release gate. Every page
// and receipt is fulfilled in memory, including the one tested HTTPS origin.
async function form(run, item, { kind = 'reset', origin = run.lab.server.origin, verdict, hold = false } = {}) {
    const page = await run.lab.context.newPage();
    const transaction = uuid();
    const address = origin + '/form/' + transaction;
    const action = origin + '/session/' + transaction + '/' + kind;
    const title = { register: 'Create account', login: 'Log in', reset: 'Reset password' }[kind];
    const login = kind === 'login';
    const account = item.username ? '<label>Account<input name="account" autocomplete="username"></label>' : '';
    const copy = login ? '' : '<label>Repeat<input name="repeat" type="password" autocomplete="new-password"></label>';
    const html = `<!doctype html><meta charset="utf-8"><style>input { display:block; width:250px; height:32px }</style>
        <form autocomplete="off" action="${action}" method="post">${account}
        <label>Password<input type="password" name="password" autocomplete="${login ? 'current' : 'new'}-password"></label>
        ${copy}<button>${title}</button></form>
        <script>window.sent=0;window.received=0;
        document.forms[0].addEventListener('submit', event => {
            event.preventDefault();
            window.sent++;
            const form = event.target;
            const body = new URLSearchParams({account:form.elements.account?.value || '',password:form.elements.password.value});
            fetch(form.action, {method:'POST',body,cache:'no-store'})
                .then(response => response.text()).then(() => window.received++);
            for (const input of document.querySelectorAll('input')) input.value = '';
        });</script>`;
    const gate = Promise.withResolvers();
    if (!hold) gate.resolve();
    else run.gates.add(gate);
    let posted = 0;
    async function serve(route) {
        const req = route.request();
        const headers = { 'cache-control': 'no-store' };
        if (req.method() === 'GET' && req.url() === address) {
            return route.fulfill({ status: 200, headers, contentType: 'text/html', body: html });
        }
        if (req.method() !== 'POST' || req.url() !== action) return route.fulfill({ status: 404, body: '' });
        const values = new URLSearchParams(req.postData());
        check(values.size === 2 && values.get('account') === item.username && values.get('password') === item.password);
        check(++posted === 1);
        run.stats.submissions++;
        await gate.promise;
        if (verdict) headers['server-timing'] = 'auth-transaction;desc="' + transaction +
            '", auth-status;desc="' + verdict + '"';
        return route.fulfill({ headers, status: verdict ? 200 : 403, contentType: 'text/plain', body: 'done' });
    }
    await page.route(origin + '/**', route => serve(route).catch(() => {
        run.stats.errors++;
        return route.abort().catch(() => {});
    }));
    page.setDefaultTimeout(10000);
    await page.goto(address);
    await page.waitForFunction(() => Array.from(document.querySelectorAll('div')).some(node => node.style.all === 'unset'));
    const password = page.getByLabel('Password', { exact: true });
    const user = page.getByLabel('Account');
    const submitted = async () => {
        await page.waitForFunction(() => window.received === 1);
        if (origin === auth) {
            // Chrome may not finalize resource timing until the body is read.
            // Check the independent server transaction and status, including
            // the 403 controls that have no verdict.
            await page.waitForFunction(({ action, transaction, verdict }) => {
                const entries = performance.getEntriesByName(action, 'resource');
                const [ entry ] = entries;
                if (entries.length !== 1 || entry.initiatorType !== 'fetch') return false;
                const values = name => entry.serverTiming.filter(metric => metric.name === name).map(m => m.description);
                if (!verdict) return entry.responseStatus === 403 && !values('auth-status').length;
                return entry.responseStatus === 200 && entry.transferSize > 0 &&
                    values('auth-transaction').join() === transaction && values('auth-status').join() === verdict;
            }, { action, transaction, verdict });
            run.stats.receipts = (run.stats.receipts || 0) + 1;
        }
        check(posted === 1 && await page.evaluate(() => window.sent === 1 &&
            Array.from(document.querySelectorAll('input')).every(input => input.value === '')));
    };
    return {
        page, user, password,
        async submit() {
            await page.bringToFront();
            if (item.username) await user.fill(item.username);
            await password.fill(item.password);
            if (!login) await page.getByLabel('Repeat').fill(item.password);
            await page.getByRole('button', { name: title, exact: true }).click();
            await wait(() => posted === 1);
            if (!hold) await submitted();
        },
        async release() {
            await page.bringToFront(); gate.resolve(); run.gates.delete(gate); await submitted();
        }
    };
}

function holdReview(host) {
    const normal = host.review;
    const gate = Promise.withResolvers();
    let held = false;
    host.review = async entries => {
        held = true;
        await gate.promise;
        return normal ? normal(entries) : entries;
    };
    return { started: () => wait(() => held), release() {
        host.review = normal; gate.resolve();
    } };
}

async function resetReview(run, item, ids) {
    await (await form(run, item)).submit();
    await run.expected([ item ]);
    const ui = await run.panel();
    await ui.assertRow(item, ids);
    await run.idle();
    return ui;
}

async function updates(run) {
    const { host } = run;
    mark('updates-two-namesakes');
    const item = run.credential();
    const first = run.entry(item), second = run.entry(item), unrelated = run.entry(run.credential());
    const before = structuredClone(host.entries);
    const choices = [ first.uuid, second.uuid ];
    const ui = await resetReview(run, item, choices);
    check(await ui.eval(({ unrelated, choices }) => {
        const root = document.getElementById('recovery');
        return choices.every(id => root.textContent.includes(id)) && !root.textContent.includes(unrelated) &&
            !root.querySelector('.confirmation button');
    }, { unrelated: unrelated.uuid, choices }));
    check(host.writes === 0);
    await run.privateData(before.map(entry => entry.password));

    mark('updates-target-swapped-before-write');
    await ui.select(second.uuid);
    await ui.consent();
    second.password = run.sample();
    const old = second.password;
    const reads = host.reviews;
    await ui.button('确认更新');
    await wait(() => host.reviews > reads);
    await ui.has('未执行操作');
    await ui.assertRow(item, choices);
    check(host.writes === 0 && second.password === old);

    mark('updates-disappeared-never-add');
    await ui.select(second.uuid);
    await ui.consent();
    host.entries.splice(1, 1);
    await ui.button('确认更新');
    await ui.assertRow(item, [ first.uuid ]);
    check(host.writes === 0 && host.entries.length === 2);
    host.entries.splice(1, 0, second);
    await ui.button('再核对');
    await ui.assertRow(item, choices);
    await run.idle();

    mark('updates-reselect-delayed-proof');
    await ui.select(first.uuid);
    await ui.consent();
    const delayed = holdReview(host);
    try {
        await ui.button('确认更新');
        await delayed.started();
        await ui.select(second.uuid);
        check(await ui.eval(() => !document.querySelector('#recovery input[type=checkbox]:checked')));
    } finally {
        delayed.release();
    }
    await run.idle();
    await ui.selected(second.uuid);
    check(host.writes === 0);
    await ui.consent();

    mark('updates-exact-uuid-double-click');
    const double = holdReview(host);
    try {
        await ui.button('确认更新', null, true);
        await double.started();
        check(host.writes === 0);
    } finally {
        double.release();
    }
    await ui.has('当前库已查到匹配条目');
    await run.count(0);
    check(host.writes === 1 && host.updates === 1 && host.additions === 0);
    check(host.entries.length === 3 && second.password === item.password && second.login === item.username &&
        second.uuid === before[1].uuid && JSON.stringify(first) === JSON.stringify(before[0]) &&
        JSON.stringify(unrelated) === JSON.stringify(before[2]));
    await ui.close();

    mark('updates-existing-not-prompted');
    const prior = host.reviews;
    await (await form(run, item, { kind: 'login' })).submit();
    await wait(() => host.reviews > prior);
    await run.count(0);
    await run.idle();
    check(host.writes === 1 && host.entries.length === 3);
}

async function correction(run) {
    const { host } = run;
    mark('correction-blank-account');
    const blank = run.credential('');
    const corrected = { username: run.sample(), password: blank.password };
    const original = run.entry(corrected);
    const old = original.password;
    const other = run.entry(run.credential());
    const untouched = structuredClone(other);
    // Mirror the actual 2.8.0 shape. No exact URL, database or reference.
    host.review = entries => entries.map(({ login, password, uuid, name, group }) =>
        ({ login, password, uuid, name, group }));
    const ui = await resetReview(run, blank, []);
    const expires = await run.deadline(blank);
    check(await ui.eval(() => !!document.querySelector('#recovery input[data-check=blankChecked]')));

    mark('correction-recheck');
    await ui.button('补全账号');
    await wait(() => ui.eval(() => document.activeElement === document.querySelector('#recovery input[type=text]')));
    await ui.ui.send('Input.insertText', { text: corrected.username });
    const before = host.reviews;
    await ui.button('应用并重新核对');
    await ui.assertRow(corrected, [ original.uuid ]);
    check(host.reviews > before && host.writes === 0 && await run.deadline(corrected) === expires);
    await ui.has('桌面端未提供完整网址');
    await ui.select(original.uuid);
    await ui.consent([ 'checked', 'desktopChecked' ]);
    await run.privateData([ old, other.password ]);

    mark('correction-failure');
    host.outcome = 'failed';
    await ui.button('确认更新');
    await ui.has('明确报告写入失败');
    await run.expected([ { ...corrected, phase: 'failed', expires } ]);
    check(host.writes === 1 && original.password === old && host.entries.length === 2);
    await ui.close();

    mark('correction-new-consent');
    const retry = await run.panel();
    await retry.assertRow(corrected, [ original.uuid ]);
    await retry.select(original.uuid);
    await retry.consent([ 'checked', 'desktopChecked', 'resolved', 'notWritten' ]);
    check(host.writes === 1 && original.password === old);
    host.outcome = 'success';
    await retry.button('确认更新');
    await retry.has('核实匹配');
    await retry.has('写入待核实');
    await run.expected([ { ...corrected, phase: 'unknown', expires } ]);
    check(host.writes === 2 && host.updates === 2 && original.password === corrected.password &&
        JSON.stringify(other) === JSON.stringify(untouched) && host.entries.length === 2);

    mark('correction-manual-readback');
    await retry.select(original.uuid);
    await retry.consent();
    const reads = host.reviews;
    await retry.button('核实并移除');
    await retry.has('当前库已查到匹配条目');
    check(host.writes === 2 && host.reviews > reads);
    await retry.close();
}

async function blocked(run) {
    const { host } = run;
    const item = run.credential();
    const original = run.entry(item);
    const unchanged = structuredClone(host.entries);
    mark('blocked-access-denied');
    host.review = () => null;
    const ui = await resetReview(run, item, []);
    await ui.has('无法核实条目');
    await ui.noWriteChoice();
    for (const [ fault, patch ] of [
        [ 'read-only', { readOnly: true } ], [ 'reference', { reference: true } ],
        [ 'database', { hash: uuid() } ], [ 'foreign-origin', { url: auth } ]
    ]) {
        mark('blocked-' + fault);
        host.review = entries => entries.map(entry => ({ ...entry, ...patch }));
        const before = host.reviews;
        await ui.button('再核对');
        await wait(() => host.reviews > before);
        await ui.has('无法核实条目');
        await ui.noWriteChoice();
        check(host.writes === 0 && JSON.stringify(unchanged) === JSON.stringify(host.entries));
    }
    mark('blocked-permission-revoked-at-send');
    host.review = null;
    await ui.button('再核对');
    await ui.assertRow(item, [ original.uuid ]);
    await ui.select(original.uuid);
    await ui.consent();
    host.review = () => null;
    await ui.button('确认更新');
    await ui.has('未执行操作');
    await ui.has('无法核实条目');
    await ui.noWriteChoice();
    await ui.button('放弃');
    await run.count(0);
    check(host.writes === 0 && JSON.stringify(unchanged) === JSON.stringify(host.entries));
    await ui.close();
}

async function readback(run) {
    const { host } = run;
    mark('readback-send');
    const item = run.credential();
    const original = run.entry(item);
    const replacement = uuid();
    const ui = await resetReview(run, item, [ original.uuid ]);
    await ui.select(original.uuid);
    await ui.consent();
    // The caller gets a successful native receipt and a seemingly identical
    // credential. The only visible difference is the UUID in the fresh read.
    host.review = entries => host.writes ? entries.map(entry => ({ ...entry, uuid: replacement })) : entries;
    await ui.button('确认更新');
    mark('readback-wrong-uuid');
    await ui.has('写入待核实');
    await ui.has('未核实原 UUID');
    await ui.noWriteChoice();
    await run.expected([ { ...item, phase: 'unknown' } ]);
    check(host.writes === 1 && host.updates === 1 && original.password === item.password &&
        host.entries.length === 1 && !await ui.ui.visible('当前库已查到'));
    const prior = host.reviews;
    await ui.button('再核对');
    await wait(() => host.reviews > prior);
    await ui.has('写入待核实');
    await ui.close();
    const reopened = await run.panel();
    await reopened.has('写入待核实');
    await reopened.noWriteChoice();
    await run.count(1);
    check(host.writes === 1);

    mark('readback-original-uuid');
    host.review = null;
    await reopened.button('再核对');
    await reopened.has('当前库已查到匹配条目');
    await reopened.has('文件保存和设备同步请在桌面端另行确认');
    await run.count(0);
    check(host.writes === 1);
    await reopened.close();
}

async function withdrawal(run) {
    const { host, lab } = run;
    for (const cause of [ 'discard', 'close', 'lock', 'expire' ]) {
        mark('withdrawal-' + cause);
        const item = run.credential();
        const entry = run.entry(item);
        const old = entry.password;
        const ui = await resetReview(run, item, [ entry.uuid ]);
        await ui.select(entry.uuid);
        await ui.consent();
        const delayed = holdReview(host);
        let checks;
        try {
            await ui.button('确认更新');
            await delayed.started();
            checks = host.checks;
            if (cause === 'discard') await ui.button('放弃');
            if (cause === 'close') await ui.close();
            if (cause === 'lock') {
                host.locked = true;
                await ui.has('密码库已锁定');
                await ui.masked([ item.username, item.password, old, entry.uuid ]);
            }
            if (cause === 'expire') await lab.advanceAlarm(600001);
            await run.count([ 'discard', 'expire' ].includes(cause) ? 0 : 1);
        } finally {
            delayed.release();
        }
        // Wait for the stale read's post-lookup association check. A lock
        // invalidates the channel immediately and may skip that check.
        if (cause !== 'lock') await wait(() => host.checks > checks);
        await run.idle();
        check(host.writes === 0 && entry.password === old);
        if (cause === 'lock') {
            host.locked = false;
            await ui.assertRow(item, [ entry.uuid ]);
            await ui.button('放弃');
            await run.count(0);
        }
        if (cause === 'close') {
            const next = await run.panel();
            await next.assertRow(item, [ entry.uuid ]);
            await next.button('放弃');
            await run.count(0);
            await next.close();
        } else {
            await ui.close();
        }
        await run.count(0);
        check(host.writes === 0 && entry.password === old);
    }
}

async function ordering(run) {
    const { host } = run;
    mark('ordering-merge-two-documents');
    await run.lock();
    const shared = run.credential();
    const registered = await form(run, shared, { kind: 'register', origin: auth, verdict: 'authenticated', hold: true });
    const rejected = await form(run, shared, { kind: 'login', origin: auth, verdict: 'password-rejected', hold: true });
    mark('ordering-first-submit');
    await registered.submit();
    mark('ordering-first-record');
    await run.expected([ { ...shared, attempts: 1 } ]);
    shared.expires = await run.deadline(shared);
    mark('ordering-next-submit');
    await rejected.submit();
    mark('ordering-next-record');
    await run.expected([ { ...shared, attempts: 2 } ]);
    mark('ordering-release-rejected');
    await rejected.release();
    mark('ordering-only-first-survives');
    await run.expected([ { ...shared, attempts: 1, result: 'unconfirmed' } ]);
    mark('ordering-release-accepted');
    await registered.release();
    mark('ordering-confirmed-first');
    shared.result = 'success';
    await run.expected([ shared ]);

    mark('ordering-add-different-values');
    const success = { ...run.credential(), result: 'success' };
    run.entry(success, { url: auth });
    const unknown = [ run.credential(shared.username), run.credential(shared.username), run.credential(shared.username) ];
    const stored = run.credential();
    run.entry(stored, { url: auth, password: stored.password });
    const all = [ shared ];
    for (const item of [ success, ...unknown, stored ]) {
        const formPage = await form(run, item, { origin: auth, kind: 'login',
            verdict: item === success ? 'authenticated' : undefined });
        await formPage.submit();
        item.result ??= 'unconfirmed';
        all.push(item);
        await run.expected(all);
        item.expires = await run.deadline(item);
    }
    check(host.writes === 0 && new Set(all.map(item => item.expires)).size === all.length);
    mark('ordering-recover-and-remove-existing');
    const ui = await run.panel();
    await ui.has('密码库已锁定');
    await ui.masked(Array.from(run.samples));
    host.locked = false;
    const sorted = [ success, shared, ...unknown.slice().reverse() ];
    await run.expected(sorted);
    await wait(() => ui.eval(expected => {
        const list = Array.from(document.querySelectorAll('#recovery article'));
        return list.length === expected.length && !document.querySelector('#recovery input:checked') &&
            expected.every(({ username, expires, result }, i) =>
                list[i].querySelector('.account')?.textContent === username &&
                list[i].dataset.result === result && Number(list[i].querySelector('time').dataset.deadline) === expires);
    }, sorted.map(({ username, expires, result }) => ({ username, expires, result }))));
    await ui.has('建议新增');
    await ui.has('建议更新');
    check(!await ui.ui.visible(stored.username));
    mark('ordering-drop-only-selected');
    await ui.button('放弃', unknown[1].expires);
    await run.expected(sorted.filter(x => x !== unknown[1]));
    await ui.has('待保存 · 4');
    await ui.button('清空本模式');
    await ui.button('确认清空本模式');
    await run.count(0);
    check(host.writes === 0 && host.entries.length === 2 && run.stats.submissions === 7);
    await ui.close();
}

// Probe the extension's actual isolated world. Return permission booleans,
// never a session object or a copy of any legacy response.
async function contentDenied(lab, page) {
    const dev = await lab.context.newCDPSession(page);
    const worlds = [];
    dev.on('Runtime.executionContextCreated', ({ context }) => {
        if (context.auxData?.type === 'isolated') worlds.push(context.id);
    });
    try {
        await dev.send('Runtime.enable');
        let found = 0;
        for (const contextId of worlds) {
            const response = await dev.send('Runtime.evaluate', { contextId, awaitPromise: true, returnByValue: true,
                expression: `(async () => {
                    if (typeof chrome === 'undefined' || chrome.runtime?.id !== ${JSON.stringify(root.split('/')[2])}) return null;
                    const legacy = await chrome.runtime.sendMessage({action:'page_get_submitted'});
                    const list = await chrome.runtime.sendMessage({action:'pending_read',args:{mode:'incognito'}});
                    let readable = false;
                    try {
                        await chrome.storage.session.get('registration.regular');
                        readable = true;
                    } catch {}
                    return !readable && !Object.keys(legacy || {}).length && !Object.keys(list || {}).length;
                })()` });
            check(!response.exceptionDetails);
            if (response.result.value !== null) {
                check(response.result.value === true);
                found++;
            }
        }
        check(found === 1);
    } finally {
        await dev.detach();
    }
}

async function privateWindow(lab, address) {
    const win = await lab.eval(async url => (await chrome.windows.create({ incognito: true, url, focused: true })).id, address);
    await wait(() => lab.eval(async id => {
        const win = await chrome.windows.get(id);
        return win.incognito && win.focused;
    }, win));
    return win;
}

async function incognitoSubmit(run, item) {
    const { lab } = run;
    const address = lab.server.origin + '/stay?private';
    const win = await privateWindow(lab, address);
    const match = () => targets(lab, target => target.url === address && target.type === 'page');
    await wait(async () => (await match()).length === 1);
    const tab = await attach(lab, (await match())[0]);
    try {
        await run.monitor(tab);
        await wait(() => tab.evaluate(() => Array.from(document.querySelectorAll('div'))
            .some(node => node.style.all === 'unset')));
        await tab.evaluate(trackSubmissions, lab.server.origin);
        for (const name of [ 'account', 'new', 'repeat', 'button' ]) {
            const point = await tab.evaluate(name => {
                const node = name === 'button' ? document.querySelector('button') : document.forms[0].elements.namedItem(name);
                const { x, y, width, height } = node.getBoundingClientRect();
                const point = { x: x + width / 2, y: y + height / 2 };
                if (node.contains(document.elementFromPoint(point.x, point.y))) return point;
            }, name);
            check(!!point);
            await pointer(tab, point);
            if (name !== 'button') await tab.send('Input.insertText', { text: name === 'account' ? item.username : item.password });
        }
        await run.expected([ item ], 'incognito');
        check(await tab.evaluate(() => window.siteSubmissions === 1));
        run.stats.submissions++;
    } finally {
        await lab.session.send('Target.detachFromTarget', { sessionId: tab.id });
    }
    return win;
}

function trackSubmissions(origin) {
    if (location.origin !== origin || location.pathname !== '/stay' || window.siteSubmissions !== undefined) return;
    window.siteSubmissions = 0;
    window.addEventListener('submit', event => {
        if (event.isTrusted) ++window.siteSubmissions;
    }, true);
}

async function privacy(run) {
    const { lab, host } = run;
    const regular = run.credential(), hidden = run.credential();
    const markers = [ regular.username, regular.password, hidden.username, hidden.password ];
    mark('privacy-regular');
    await run.lock();
    await lab.context.addInitScript(trackSubmissions, lab.server.origin);
    const signed = await lab.register({ stay: true, signup: regular });
    await run.expected([ regular ]);
    check(await signed.page.evaluate(() => window.siteSubmissions === 1));
    run.stats.submissions++;
    await wait(() => host.unlocks === 1);
    regular.expires = await run.deadline(regular);

    mark('privacy-private');
    const win = await incognitoSubmit(run, hidden);
    await wait(() => host.unlocks === 2);
    hidden.expires = await run.deadline(hidden, 'incognito');
    check(await lab.eval(async ({ regular, hidden }) => {
        const state = await chrome.storage.session.get([ 'registration.regular', 'registration.incognito' ]);
        const visible = JSON.stringify(state['registration.regular']);
        const other = JSON.stringify(state['registration.incognito']);
        return !visible.includes(hidden.username) && !visible.includes(hidden.password) &&
            !other.includes(regular.username) && !other.includes(regular.password);
    }, { regular, hidden }));
    await run.privateData();

    mark('privacy-isolated-world');
    await contentDenied(lab, signed.page);
    mark('privacy-private-projection');
    const ui = await run.panel(win);
    await ui.has('密码库已锁定');
    await ui.masked([ ...markers, lab.server.origin ]);
    host.locked = false;
    await ui.assertRow(hidden, [], 'register');
    await ui.excludes([ regular.username, regular.password, hidden.password ]);
    await ui.button('延长 10 分钟');
    await ui.has('已延长一次');
    hidden.expires += 600000;
    await run.expected([ hidden ], 'incognito');
    await run.expected([ regular ]);

    mark('privacy-relock');
    host.locked = true;
    await ui.has('密码库已锁定');
    await ui.masked([ ...markers, lab.server.origin ]);
    await ui.close();
    await lab.eval(id => chrome.windows.remove(id), win);
    await run.expected([ hidden ], 'incognito');
    await lab.home.bringToFront();

    mark('privacy-regular-only');
    const visible = await run.panel();
    await visible.has('密码库已锁定');
    await visible.masked(markers);
    host.locked = false;
    await visible.assertRow(regular, [], 'register');
    await visible.excludes([ hidden.username, hidden.password, regular.password ]);
    await visible.button('清空本模式');
    await visible.button('确认清空本模式');
    await run.count(0);
    await run.expected([ hidden ], 'incognito');
    await visible.close();

    mark('privacy-reopen');
    const reopened = await privateWindow(lab, lab.server.origin + '/home');
    const privatePanel = await run.panel(reopened);
    await privatePanel.assertRow(hidden, [], 'register');
    await privatePanel.has('已延长一次');
    await privatePanel.button('放弃');
    await run.count(0, 'incognito');
    await privatePanel.close();
    await lab.eval(id => chrome.windows.remove(id), reopened);
    check(host.writes === 0 && host.unlocks === 2 && run.stats.consoleEvents > 0);
    check((run.stats.debugEvents > 0) === run.debug);
    run.stats.contentDenied = true;
    run.stats.relocked = true;
}

async function throttle(run) {
    const { host, lab } = run;
    mark('throttle-focus');
    await run.lock();
    const servers = [ lab.server ];
    const items = [];
    const anchor = Date.now();
    // Same loopback host, three independent ephemeral ports. Freeze only the
    // clock in the disposable worker, never the system or the site clock.
    const clock = delta => lab.eval(value => {
        Date.now = () => value;
    }, anchor + delta);
    try {
        servers.push(await site());
        servers.push(await site());
        await clock(0);
        const first = run.credential();
        const initial = await form(run, first, { kind: 'login' });
        await run.idle();
        let checks = host.checks;
        await initial.password.click();
        await wait(() => host.checks > checks);
        await run.idle();
        check(host.unlocks === 0 && (await lab.metadata()).count === 0);
        await initial.user.click();
        checks = host.checks;
        await initial.page.keyboard.press('Tab');
        await wait(() => host.checks > checks);
        check(await initial.password.evaluate(field => field === document.activeElement));
        await run.idle();
        check(host.unlocks === 0 && (await lab.metadata()).count === 0);

        let expected = 0;
        async function submit(page, item, shouldPrompt) {
            const before = host.checks;
            await page.submit();
            items.push(item);
            await run.expected(items);
            await wait(() => host.checks > before);
            if (shouldPrompt) {
                ++expected;
                await wait(() => host.unlocks === expected);
            }
            await run.idle();
            check(host.unlocks === expected);
        }

        mark('throttle-initial-ports');
        await submit(initial, first, true);
        for (const server of servers.slice(1)) {
            const item = run.credential();
            await submit(await form(run, item, { kind: 'login', origin: server.origin }), item, true);
        }
        for (const [ index, delta ] of [ 299999, 300000, 300001 ].entries()) {
            mark('throttle-' + delta);
            await clock(delta);
            const item = run.credential();
            const next = await form(run, item, { kind: 'login', origin: servers[index].origin });
            await submit(next, item, delta >= 300000);
        }
        check(expected === 5 && host.unlocks === 5 && host.writes === 0);
        mark('throttle-manual-unlock');
        const ui = await run.panel();
        for (let i = 0; i < 2; ++i) {
            await ui.has('密码库已锁定');
            await ui.button('解锁');
            await wait(() => host.unlocks === 6 + i);
            await run.idle();
        }
        await ui.has('密码库已锁定');
        host.locked = false;
        await ui.has('待保存 · 6');
        await ui.button('清空本模式');
        await ui.button('确认清空本模式');
        await run.count(0);
        await ui.close();
        check(host.writes === 0 && host.unlocks === 7);
        run.stats.autoUnlocks = 5;
        run.stats.manualUnlocks = 2;
    } finally {
        for (const server of servers.slice(1)) server.close();
    }
}

async function waiting(run) {
    const { host } = run;
    mark('waiting-native-dialog');
    const item = run.credential();
    const entry = run.entry(item);
    const prior = entry.password;
    const ui = await resetReview(run, item, [ entry.uuid ]);
    item.expires = await run.deadline(item);
    host.outcome = 'pending';
    const modal = Promise.withResolvers();
    host.modal = modal.promise;
    await ui.select(entry.uuid);
    await ui.consent();
    const start = performance.now();
    await ui.button('确认更新');
    await ui.has('等待 KeePassXC 确认');
    await wait(() => host.blockedChecks === 1);
    await ui.masked([ item.username, item.password, prior, entry.uuid ]);
    check(await ui.eval(() => !document.querySelector('#recovery :is(input,button)')));
    await run.expected([ { ...item, phase: 'waiting' } ]);
    check(host.updates === 1 && host.writes === 1);
    mark('waiting-real-timeout');
    // Let the actual native timeout and the worker's own deadline race.
    // Never advance a clock, invoke a sweep or force a popup refresh here.
    try {
        await expect.poll(() => ui.ui.visible('写入待核实'), {
            timeout: 45000, intervals: [ 250, 500, 1000 ]
        }).toBe(true);
        run.stats.elapsedMs = Math.round(performance.now() - start);
        check(performance.now() - start >= 30000 && host.blockedChecks === 1);
        await ui.masked([ item.username, item.password, prior, entry.uuid ]);
        check(await run.lab.eval(() => keepass.isConnected && !keepassClient.needsNewPort()));
    } finally {
        host.modal = null;
        modal.resolve();
    }
    await run.expected([ { ...item, phase: 'unknown' } ]);
    await ui.noWriteChoice();
    await ui.button('再核对');
    await ui.has('写入待核实');
    await ui.noWriteChoice();
    await ui.button('已核查，移除暂存');
    await run.count(0);
    check(host.writes === 1 && host.entries.length === 1 && entry.password === prior);
    await ui.close();
    run.stats.realTimeout = true;
}

async function regularFocus(lab) {
    await lab.home.bringToFront();
    const windowId = await lab.eval(async home => (await chrome.tabs.query({}))
        .find(tab => tab.url === home && !tab.incognito)?.windowId, lab.home.url());
    check(windowId > 0);
    await wait(() => lab.eval(async expected => {
        const win = await chrome.windows.getLastFocused();
        return win.focused && !win.incognito && win.id === expected;
    }, windowId));
    return windowId;
}

async function recovery(run) {
    const { host, lab } = run;
    mark('recovery-native-pending');
    const item = run.credential();
    const original = run.entry(item);
    const old = original.password;
    const ui = await resetReview(run, item, [ original.uuid ]);
    item.expires = await run.deadline(item);
    host.outcome = 'pending';
    await ui.select(original.uuid);
    await ui.consent();
    await ui.button('确认更新');
    await ui.has('等待 KeePassXC 确认');
    await ui.noWriteChoice();
    await run.expected([ { ...item, phase: 'waiting' } ]);
    check(host.writes === 1 && original.password === old);

    mark('recovery-disconnected');
    host.offline = true;
    await ui.has('连接已断开');
    await ui.masked([ item.username, item.password, old, original.uuid ]);
    await run.expected([ { ...item, phase: 'unknown' } ]);
    await ui.close();
    const windowId = await regularFocus(lab);
    // Observe the actual alarm service and the independently observable
    // native boundary. No simulated clock, page reload or manual reconnect.
    await wait(async () => {
        const meta = await lab.metadata();
        return !host.connections && meta.alarms === 1 && meta.next <= Date.now() + 31000 &&
            meta.next > Date.now() && meta.requests === 0;
    });
    mark('recovery-stop-worker');
    // Chrome may reuse the CDP target id for this registered worker. Require
    // both its actual stopped event (Lab.stopWorker) and loss of a realm-only
    // sentinel before accepting a successful recovery.
    check(await lab.eval(() => {
        globalThis.beforeSuspension = true;
        return globalThis.beforeSuspension;
    }));
    await lab.stopWorker();

    mark('recovery-unassisted-wakeup');
    const before = host.checks;
    const restoredAt = performance.now();
    host.offline = false;
    // Query only Chrome's browser-owned target inventory until the popup
    // appears. Calling into the worker here would itself risk waking it.
    await expect.poll(async () => host.connections === 1 && host.checks > before &&
        (await targets(lab, popupTarget)).length === 1, {
        timeout: 60000, intervals: [ 100, 250, 500, 1000 ]
    }).toBe(true);
    mark('recovery-worker-replaced');
    check((await targets(lab, workerTarget)).length === 1);
    check(await lab.eval(() => !Object.hasOwn(globalThis, 'beforeSuspension')));
    mark('recovery-attach');
    const recovered = new Popup(await new Toolbar(lab.session).attach(windowId), run);
    await run.monitor(recovered.ui);
    mark('recovery-unknown-view');
    await recovered.has('写入待核实');
    check(performance.now() - restoredAt <= 60000);
    await recovered.noWriteChoice();
    mark('recovery-preserved');
    await run.expected([ { ...item, phase: 'unknown' } ]);
    check(host.writes === 1 && original.password === old);

    mark('recovery-no-replay');
    const reads = host.reviews;
    await recovered.button('再核对');
    await wait(() => host.reviews > reads);
    await recovered.has('写入待核实');
    await recovered.noWriteChoice();
    await recovered.button('已核查，移除暂存');
    await run.count(0);
    check(host.writes === 1 && host.updates === 1 && original.password === old);
    await recovered.close();
    run.stats.coldPopup = true;
}

async function fallback(run) {
    const { host, lab } = run;
    mark('fallback-locked');
    await run.lock();
    const item = run.credential();
    await (await form(run, item)).submit();
    await run.expected([ item ]);
    const windowId = await regularFocus(lab);
    await wait(() => lab.eval(async () => {
        const key = 'registration-recover.regular';
        return (await chrome.storage.session.get(key))[key] === true;
    }));
    await run.idle();

    // Refuse just the automatic API call in this disposable worker. Keep the
    // real icon API and record only whether a per-tab bitmap was submitted.
    mark('fallback-inject-rejection');
    check(await lab.eval(async ({ windowId, home }) => {
        const tab = (await chrome.tabs.query({ windowId })).find(tab => tab.url === home);
        if (!tab || tab.incognito) return false;
        const open = chrome.action.openPopup;
        const draw = chrome.action.setIcon;
        let attempted = 0, scoped = 0, painted = 0, badges = 0;
        const refuse = async opts => {
            ++attempted;
            if (opts?.windowId === windowId) ++scoped;
            throw Error('Test popup refusal');
        };
        const paint = function(options) {
            const icon = options?.imageData?.[16];
            if (options?.tabId === tab.id && icon?.width === 16) {
                ++painted;
                let yellow = 0;
                for (let y = 0; y < 7; y++) {
                    for (let x = 8; x < 16; x++) {
                        const i = 4 * (y * 16 + x);
                        if (icon.data[i] >= 240 && icon.data[i + 1] >= 205 && icon.data[i + 2] < 110) ++yellow;
                    }
                }
                if (yellow >= 3) ++badges;
            }
            return draw.call(chrome.action, options);
        };
        chrome.action.openPopup = refuse;
        chrome.action.setIcon = paint;
        globalThis.checkFallback = finish => {
            if (chrome.action.openPopup !== refuse || chrome.action.setIcon !== paint) return null;
            if (finish) {
                chrome.action.openPopup = open;
                chrome.action.setIcon = draw;
                delete globalThis.checkFallback;
            }
            return { attempted, scoped, painted, badges };
        };
        return !!globalThis.checkFallback(false);
    }, { windowId, home: lab.home.url() }));
    host.locked = false;
    await wait(() => lab.eval(() => {
        const events = globalThis.checkFallback?.(false);
        return events?.attempted > 0 && events.badges > 0;
    }));
    mark('fallback-real-popup');
    const counts = await lab.eval(() => globalThis.checkFallback(true));
    check(counts.attempted === 1 && counts.scoped === 1 && counts.badges > 0);
    check(!(await targets(lab, popupTarget)).length && host.writes === 0);
    const popup = await run.panel(windowId);
    await popup.assertRow(item);
    await popup.button('放弃');
    await run.count(0);
    await popup.close();
    check(host.writes === 0);
    run.stats.refused = counts.attempted;
    run.stats.tabPaints = counts.painted;
    run.stats.yellowBadges = counts.badges;
    run.stats.manualFallback = true;
}

// The native context menu is outside CDP. Use Chrome's own shortcut editor
// in this throwaway profile to exercise the official save command end to end.
// The binding is browser-local and disappears with the profile.
async function manual(run) {
    const { host, lab } = run;
    mark('manual-assign-shortcut');
    const settings = await lab.context.newPage();
    settings.setDefaultTimeout(10000);
    await settings.goto('chrome://extensions/shortcuts');
    const label = await lab.eval(() => chrome.i18n.getMessage('contextMenuSaveCredentials'));
    const command = settings.getByText(label, { exact: true });
    await command.waitFor();
    const assigned = () => lab.eval(async () =>
        !!(await chrome.commands.getAll()).find(command => command.name === 'save_credentials')?.shortcut);
    check(!await assigned());
    await command.locator('..').locator('cr-icon-button:not([disabled])').click();
    await settings.keyboard.press('Control+Shift+Y');
    await wait(assigned);
    await settings.close();
    await lab.eval(async () => {
        const { settings } = await chrome.storage.local.get('settings');
        settings.showLoginNotifications = false;
        await chrome.storage.local.set({ settings });
        await page.initSettings();
    });

    mark('manual-disabled-banner');
    await run.lock();
    const item = run.credential();
    const doc = await form(run, item, { kind: 'login' });
    await doc.user.fill(item.username);
    await doc.password.click();
    await doc.password.fill(item.password);
    check(await doc.password.evaluate(field => field === document.activeElement && document.hasFocus()));
    check((await lab.metadata()).count === 0 && !host.writes && !host.unlocks);

    mark('manual-command');
    const keys = await lab.context.newCDPSession(doc.page);
    try {
        // Control + Shift + Y. The macOS browser accelerator needs the native
        // key code as well as the web key, unlike ordinary page text input.
        for (const type of [ 'rawKeyDown', 'keyUp' ]) {
            await keys.send('Input.dispatchKeyEvent', { type, modifiers: 10, key: 'Y', code: 'KeyY',
                windowsVirtualKeyCode: 89, nativeVirtualKeyCode: process.platform === 'darwin' ? 16 : 89 });
        }
    } finally {
        await keys.detach();
    }
    await run.expected([ { ...item, attempts: 1 } ]);
    check(await doc.page.evaluate(() => window.sent === 0));
    await run.idle();
    check(host.unlocks === 0 && host.writes === 0 && host.entries.length === 0);
    const ui = await run.panel();
    await ui.has('密码库已锁定');
    await ui.masked([ item.username, item.password ]);
    host.locked = false;
    await ui.assertRow(item, [], 'manual');
    await ui.has('待确认');
    await ui.consent();
    check(host.unlocks === 0 && host.writes === 0);

    mark('manual-add-after-consent');
    await ui.button('确认新增');
    await ui.has('当前库已查到匹配条目');
    await run.count(0);
    check(host.writes === 1 && host.additions === 1 && host.entries.length === 1 &&
        host.entries[0].login === item.username && host.entries[0].password === item.password &&
        host.entries[0].url === lab.server.origin);
    await ui.close();
    run.stats.nativeShortcut = true;
    run.stats.nativeMenuClick = false;
}

const groups = { updates, correction, blocked, readback, withdrawal, ordering, privacy, quiet: privacy,
    throttle, manual, waiting, recovery, fallback };

async function runGroup(name) {
    mark(name + '-setup');
    const tmp = fs.mkdtempSync('/tmp/kpxc-integration-');
    let lab, host, server, run;
    try {
        server = await site();
        host = await createHost(tmp);
        lab = new Lab(tmp, host.proxy, server);
        run = new Run(lab, host);
        await run.start(groups[name] === privacy, name !== 'recovery' && name !== 'quiet');
        await groups[name](run);
        mark(name + '-cleanup');
        await run.clean();
        return { ...run.stats, checks: host.checks, unlocks: host.unlocks, reviews: host.reviews,
            writes: host.writes, updates: host.updates, additions: host.additions };
    } catch (error) {
        if (name === 'recovery' && lab?.context && run) {
            console.log(JSON.stringify({ stage: 'recovery-counts', pass: false,
                connections: host.connections, checks: host.checks, reviews: host.reviews, writes: host.writes,
                workers: (await targets(lab, workerTarget)).length, popups: (await targets(lab, popupTarget)).length }));
        }
        if (name === 'ordering' && lab?.context && run) {
            const summary = await lab.eval(async () => {
                const rows = (await chrome.storage.session.get('registration.regular'))['registration.regular'] || [];
                const attempts = rows.flatMap(row => row.attempts);
                return { rows: rows.length, attempts: attempts.length, login: attempts.filter(a => a.kind === 'login').length,
                    ended: attempts.filter(a => a.ended).length, success: attempts.filter(a => a.result === 'success').length,
                    unconfirmed: attempts.filter(a => a.result === 'unconfirmed').length };
            }).catch(() => ({}));
            console.log(JSON.stringify({ stage: 'receipt-counts', pass: false, ...summary, ...run.stats }));
        }
        throw error;
    } finally {
        try {
            for (const gate of run?.gates || []) gate.resolve();
            await lab?.close();
        } finally {
            try {
                server?.close();
                await host?.close();
            } finally {
                fs.rmSync(tmp, { recursive: true, force: true });
            }
        }
    }
}

async function main() {
    check(process.env.M1_HEADLESS === '1');
    const selected = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(groups);
    for (const name of selected) {
        check(Object.hasOwn(groups, name));
        const stats = await runGroup(name);
        console.log(JSON.stringify({ stage: name, pass: true, ...stats }));
    }
}

main().catch(() => {
    console.error(JSON.stringify({ stage, pass: false }));
    process.exitCode = 1;
});
