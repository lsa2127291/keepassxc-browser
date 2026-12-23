'use strict';

// M1_OUTPUT=/path/to/build M1_HEADLESS=1 node m2/forms.cjs
// An ephemeral Chrome for Testing profile loads the unmodified archive.
// The .test documents and HTTPS responses are all fulfilled in memory.
// No traces, screenshots, page contents, credentials or exception strings.
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { Lab, site, wait } = require('../m1/browser.cjs');
const { createHost } = require('../m1/mock.cjs');
const auth = 'https://accounts.kpxc.test';
const outer = 'https://outer.kpxc.test';
const manual = 'https://manual.kpxc.test';
const ignored = 'https://ignored.kpxc.test';
const identifier = () => randomUUID().replaceAll('-', '');
let stage = 'setup';

function check(ok) {
    if (!ok) throw Error('Fixture assertion failed');
}

function view({ flow, url, send, embedded, sandbox }) {
    if (embedded) return '<!doctype html><iframe width="950" height="600" ' +
        (sandbox ? 'sandbox="allow-forms allow-scripts" ' : '') + 'src="' + embedded + '"></iframe>';
    const account = '<input id="account" name="account" autocomplete="username">';
    const password = '<input type="password" name="password" id="password" autocomplete="current-password">';
    const fresh = '<input type="password" name="new" id="password" autocomplete="new-password">';
    const repeat = '<input type="password" name="repeat" id="repeat" autocomplete="new-password">';
    const old = '<input type="password" name="oldPassword" id="old" autocomplete="current-password">';
    const otp = '<input type="password" name="otp" id="otp" autocomplete="one-time-code">';
    const fields = {
        fill: [ account + password, 'Log in' ],
        login: [ account + password + otp, 'Log in' ],
        register: [ account + fresh + repeat, 'Create account' ],
        reset: [ account + repeat + fresh, 'Reset password' ],
        change: [ account + repeat + old + fresh + otp, 'Change password' ],
        step: [ account, 'Continue' ],
        second: [ password, 'Log in' ],
        spa: [ password, 'Log in' ],
        manual: [ password, 'Unrecognized' ],
        excluded: [ account + otp + '<input type="password" name="cvv" id="cvv" autocomplete="cc-csc">', 'Log in' ]
    };
    const [ inputs, title ] = fields[flow];
    const native = ![ 'spa', 'manual' ].includes(flow);
    const start = native ? '<form method="post" autocomplete="off" action="' + url + '">' : '<div role="form">';
    const end = native ? '</form>' : '</div>';
    return '<!doctype html><meta charset="utf-8"><style>input {width:210px;height:28px;display:block;margin:8px}</style>' +
        '<div role="alert">Password incorrect</div>' + start + inputs +
        '<button id="go" type="' + (native ? 'submit' : 'button') + '"><span>' + title + '</span></button>' + end +
        '<script>window.submits=0;window.responses=0;window.rightClicks=0;' +
        'window.addEventListener("contextmenu",e=>{if(e.isTrusted&&e.target.id==="password")window.rightClicks++});' +
        'const button=document.getElementById("go");const form=button.form;' +
        '(form||button).addEventListener(form?"submit":"click",event=>{' +
        'event.preventDefault();window.submits++;' +
        // An unsolicited page event and old error must not decide the result.
        'window.dispatchEvent(new CustomEvent("pending_result",{detail:{result:"rejected"}}));' +
        (send ? 'const body=new URLSearchParams({account:form.elements.account.value,password:form.elements.password.value});' +
            // Closing the document after headers alone can discard the
            // resource-timing entry before the extension sees the receipt.
            'fetch(form.action,{method:"POST",body,cache:"no-store"})' +
            '.then(response=>response.text()).then(()=>{window.responses++});' : '') +
        'for(const input of document.querySelectorAll("input"))input.value="";' +
        '});</script>';
}

// Each transaction is minted and consumed by this independent test server.
// Headers are returned only on the prearranged single-use POST. The extension
// never initiates that request or tells the page which attempt is in storage.
function fixture() {
    const documents = new Map();
    const endpoints = new Map();
    let posts = 0;
    function create(flow, { origin = auth, verdict, status = 200, embedded, sandbox, hold = false } = {}) {
        const id = identifier();
        const kind = [ 'register', 'reset', 'change' ].includes(flow) ? flow : 'login';
        const url = origin + '/session/' + id + '/' + kind;
        const address = origin + '/form/' + documents.size;
        let release;
        const gate = hold ? new Promise(resolve => { release = resolve; }) : Promise.resolve();
        if (verdict) {
            const statuses = Array.isArray(verdict) ? verdict : [ verdict ];
            const metrics = [ 'auth-transaction;desc="' + id + '"',
                ...statuses.map(value => 'auth-status;desc="' + value + '"') ];
            endpoints.set(url, { gate, status, timing: metrics.join(', ') });
        }
        documents.set(address, view({ flow, url, send: !!verdict, embedded, sandbox }));
        return {
            address, release,
            expectSubmission({ username, password }) {
                const endpoint = endpoints.get(url);
                if (!endpoint) throw Error('No server endpoint');
                endpoint.matches = body => body.size === 2 && body.get('account') === username &&
                    body.get('password') === password;
            }
        };
    }

    async function serve(route) {
        const request = route.request();
        const url = request.url();
        const headers = { 'cache-control': 'no-store' };
        if (request.method() === 'GET' && documents.has(url)) {
            return route.fulfill({ status: 200, headers, contentType: 'text/html', body: documents.get(url) });
        }
        const entry = endpoints.get(url);
        if (request.method() === 'POST' && entry) {
            // No body is logged or reflected. Receipt issuance requires the
            // account and password independently chosen before this click.
            if (!entry.matches?.(new URLSearchParams(request.postData()))) {
                return route.fulfill({ status: 400, headers, body: '' });
            }
            endpoints.delete(url);
            posts++;
            await entry.gate;
            headers['server-timing'] = entry.timing;
            return route.fulfill({ status: entry.status, headers, contentType: 'text/plain', body: 'done' });
        }
        return route.fulfill({ status: 404, headers, body: '' });
    }
    return { create, serve, posts: () => posts };
}

async function selectionCommand(lab, address, frameId = 0) {
    // Chrome's native menu itself is outside Playwright. A real trusted
    // right click selects the field, then issue the exact tab/frame message
    // used by init.js. The separate dispatch test invokes its actual listener.
    await lab.eval(async ({ url, frameId }) => {
        const matches = (await chrome.tabs.query({})).filter(tab => tab.url === url);
        if (matches.length !== 1) throw Error('Expected one fixture tab');
        await chrome.tabs.sendMessage(matches[0].id, {
            action: 'save_credentials', args: { source: 'contextmenu' }
        }, { frameId });
    }, { url: address, frameId });
}

// Exercise the browser command itself, including the listener and its
// broadcast to the focused child. The binding lives only in Lab's profile.
async function bindShortcut(lab, tab) {
    const settings = await lab.context.newPage();
    settings.setDefaultTimeout(10000);
    try {
        await settings.goto('chrome://extensions/shortcuts');
        const label = await lab.eval(() => chrome.i18n.getMessage('contextMenuSaveCredentials'));
        const command = settings.getByText(label, { exact: true });
        await command.waitFor();
        const assigned = () => lab.eval(async () =>
            !!(await chrome.commands.getAll()).find(item => item.name === 'save_credentials')?.shortcut);
        check(!await assigned());
        await command.locator('..').locator('cr-icon-button:not([disabled])').click();
        await settings.keyboard.press('Control+Shift+Y');
        await wait(assigned);
    } finally {
        await settings.close();
        await tab.bringToFront();
    }
}

async function shortcutCommand(lab, tab, count) {
    const keys = await lab.context.newCDPSession(tab);
    try {
        for (const type of [ 'rawKeyDown', 'keyUp' ]) {
            await keys.send('Input.dispatchKeyEvent', { type, modifiers: 10, key: 'Y', code: 'KeyY',
                windowsVirtualKeyCode: 89, nativeVirtualKeyCode: process.platform === 'darwin' ? 16 : 89 });
        }
    } finally {
        await keys.detach();
    }
    await wait(() => lab.eval(n => globalThis.m2FrameProbe.shortcuts === n, count));
}

// Compare inside the trusted worker, returning a boolean only. Expectations
// are generated by the fixture before dispatch, never derived from the SUT.
async function matches(lab, expected, excluded) {
    return lab.eval(async ({ expected, excluded }) => {
        const session = await chrome.storage.session.get(null);
        const items = session['registration.regular'] || [];
        const raw = JSON.stringify(session);
        return items.length === expected.length && !session['registration.incognito']?.length &&
            excluded.every(value => !raw.includes(value)) &&
            expected.every(row => {
                const item = items.find(i => i.password === row.password);
                const attempt = item?.attempts?.[0];
                return attempt && item.username === row.username && item.origin === row.origin &&
                    item.topOrigin === row.topOrigin && item.route === 'pending' && item.attempts.length === 1 &&
                    item.result === row.result && attempt.result === (row.attempt || row.result) &&
                    attempt.kind === row.kind && !!attempt.fromStep === !!row.fromStep &&
                    (attempt.frameId > 0) === (row.origin !== row.topOrigin) &&
                    (!row.target || (row.target.frameId === attempt.frameId && row.target.documentId === attempt.documentId)) &&
                    !!attempt.formId && attempt.formId !== attempt.id && !!attempt.documentId;
            });
    }, { expected, excluded });
}

async function run(lab, host) {
    const control = fixture();
    let unexpected = 0;
    let consoleLeaks = 0;
    let interactions = 0;
    const excluded = [];
    const samples = [];
    const expected = [];
    const sample = () => {
        const value = randomUUID();
        samples.push(value);
        return value;
    };
    const checkState = () => wait(() => matches(lab, expected, excluded));
    await lab.launch();
    await lab.context.route(/^https:\/\/[a-z]+\.kpxc\.test\//, route =>
        control.serve(route).catch(() => { unexpected++; }));
    lab.context.on('console', message => {
        if (samples.some(value => message.text().includes(value))) consoleLeaks++;
    });
    lab.context.on('weberror', () => { unexpected++; });
    check(await lab.eval(() => keepass.associate(null)) === 2);
    await wait(async () => await lab.status() === 'ready');
    const allow = { url: outer + '/*', allowIframes: true, ignore: 'ignoreNothing' };
    const childNormal = { url: manual + '/*', ignore: 'ignoreNormal' };
    const childFull = { url: ignored + '/*', ignore: 'ignoreFull' };
    async function configure(sitePreferences = [ allow, childNormal, childFull ], show = true) {
        await lab.eval(async ({ sitePreferences, show }) => {
            const { settings } = await chrome.storage.local.get('settings');
            Object.assign(settings, {
                debugLogging: true, showLoginNotifications: show, autoFillSingleEntry: true,
                autoSubmit: false, autoFillAndSend: false, sitePreferences
            });
            await chrome.storage.local.set({ settings });
            await page.initSettings();
        }, { sitePreferences, show });
    }
    await configure();

    const tab = await lab.context.newPage();
    tab.setDefaultTimeout(10000);
    async function open(flow, options = {}) {
        const doc = control.create(flow, options);
        const top = options.frame ? control.create('login', {
            origin: outer, embedded: doc.address, sandbox: options.sandbox
        }) : doc;
        await tab.goto(top.address);
        const frame = options.frame ? tab.frames().find(f => f.url() === doc.address) : tab;
        check(!!frame);
        // An upstream icon confirms that this frame's listener and fill
        // pipeline are running. Fully ignored sites intentionally have none.
        if (options.origin !== ignored && !options.sandbox) {
            await frame.waitForFunction(() => Array.from(document.querySelectorAll('div'))
                .some(node => node.style.all === 'unset'));
        }
        return { ...doc, frame, topAddress: top.address };
    }

    async function values(frame, { username = sample(), password = sample(), mismatch = false } = {}) {
        for (const id of [ 'account', 'password', 'old', 'repeat', 'otp', 'cvv' ]) {
            const input = frame.locator('#' + id);
            if (!await input.count()) continue;
            if (id === 'account') {
                await input.fill(username);
            } else if (id === 'password' || (id === 'repeat' && !mismatch)) {
                await input.fill(password);
            } else {
                const value = sample();
                excluded.push(value);
                await input.fill(value);
            }
        }
        return { username, password };
    }

    async function submit(frame, key = false) {
        const count = await frame.evaluate(() => window.submits);
        if (key) {
            await frame.locator('#password').press('Enter');
        } else {
            await frame.locator('#go span').click();
        }
        check(await frame.evaluate(before => window.submits === before + 1 &&
            Array.from(document.querySelectorAll('input')).every(field => field.value === ''), count));
        interactions++;
    }

    stage = 'normal fill and exact match';
    const stored = { login: sample(), password: sample(), url: auth, hash: await lab.eval(() => keepass.databaseHash),
        uuid: identifier(), name: 'Fixture', reference: false, expired: 'false', stringFields: [] };
    host.entries.push(stored);
    const filled = await open('fill');
    await wait(() => filled.frame.evaluate(({ username, password }) =>
        document.querySelector('#account').value === username &&
        document.querySelector('#password').value === password, { username: stored.login, password: stored.password }));
    const reads = host.reads;
    await submit(filled.frame);
    await wait(() => host.reads > reads);
    await checkState();
    check(host.writes === 0);

    stage = 'lock';
    host.locked = true;
    await wait(async () => await lab.status() === 'locked');
    const row = (kind, values, { origin = auth, frame = false, fromStep = false } = {}) => ({
        ...values, kind, result: 'unconfirmed', origin, topOrigin: frame ? outer : origin, fromStep
    });

    stage = 'native and scripted submission';
    const login = await open('login');
    const initial = await values(login.frame);
    excluded.push(initial.password);
    await login.frame.evaluate(() => {
        document.forms[0].requestSubmit(document.getElementById('go'));
        document.getElementById('go').click();
        document.forms[0].dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    });
    check(await login.frame.evaluate(() => window.submits === 3));
    const first = await values(login.frame);
    await submit(login.frame, true);
    expected.push(row('login', first));
    await checkState();

    for (const kind of [ 'change', 'reset', 'register', 'spa' ]) {
        stage = 'form ' + kind;
        const doc = await open(kind);
        const data = await values(doc.frame);
        if (kind === 'spa') data.username = '';
        await submit(doc.frame);
        expected.push(row(kind === 'spa' ? 'login' : kind, data));
        await checkState();
    }

    stage = 'excluded codes and mismatch';
    const codes = await open('excluded');
    await values(codes.frame);
    await submit(codes.frame);
    const bad = await open('register');
    const mismatch = await values(bad.frame, { mismatch: true });
    excluded.push(mismatch.password);
    await submit(bad.frame);
    await wait(async () => (await lab.metadata()).warning);
    await checkState();

    for (const ambiguous of [ false, true ]) {
        stage = ambiguous ? 'ambiguous split login' : 'split login';
        const begin = await open('step');
        const account = (await values(begin.frame)).username;
        await submit(begin.frame);
        const staged = name => lab.eval(async username => {
            const area = await chrome.storage.session.get('registration-steps.regular');
            const steps = area['registration-steps.regular'];
            return steps?.length === 1 && steps[0].username === username;
        }, name);
        await wait(() => staged(account));
        if (ambiguous) {
            await values(begin.frame);
            await submit(begin.frame);
            await wait(() => staged(''));
        }
        const finish = await open('second');
        const data = await values(finish.frame, { username: ambiguous ? '' : account });
        await submit(finish.frame);
        expected.push(row('login', data, { fromStep: !ambiguous }));
        await checkState();
    }

    stage = 'embedded actual origin';
    const frameLogin = await open('login', { frame: true });
    const embedded = await values(frameLogin.frame);
    await submit(frameLogin.frame);
    expected.push(row('login', embedded, { frame: true }));
    await checkState();

    stage = 'ignore rules and context selection';
    for (const origin of [ ignored, manual ]) {
        const suppressed = await open('login', { origin });
        excluded.push((await values(suppressed.frame)).password);
        await submit(suppressed.frame);
    }
    const menu = await open('manual', { origin: manual });
    const selected = await values(menu.frame, { username: '' });
    await menu.frame.locator('#password').click({ button: 'right', position: { x: 12, y: 10 } });
    await selectionCommand(lab, menu.address);
    expected.push(row('manual', selected, { origin: manual }));
    await checkState();
    check(host.writes === 0);
    const replaced = await values(menu.frame);
    excluded.push(replaced.password);
    await menu.frame.locator('#password').click({ button: 'right', position: { x: 12, y: 10 } });
    await menu.frame.evaluate(() => {
        const input = document.getElementById('password');
        const replacement = input.cloneNode();
        replacement.value = input.value;
        input.replaceWith(replacement);
        replacement.focus();
    });
    await selectionCommand(lab, menu.address);
    await checkState();

    // Observe message categories only, without replacing a handler, replying
    // to a request, or recording any payload. A rejected submit alone would
    // not prove that disabled automation never handed values to the worker.
    stage = 'child frame shortcut binding';
    await bindShortcut(lab, tab);
    stage = 'child frame observer';
    await lab.eval(() => {
        const probe = { counts: new Map(), shortcuts: 0 };
        chrome.commands.onCommand.addListener((name, tab) => {
            if (name === 'save_credentials' && tab?.active) probe.shortcuts++;
        });
        chrome.runtime.onMessage.addListener((message, sender) => {
            if (!(sender.frameId > 0) || !sender.documentId) return;
            const row = probe.counts.get(sender.documentId) || { ready: false, policy: 0, manual: 0, other: 0 };
            if (message.action === 'is_firefox') row.ready = true;
            if (message.action === 'pending_frame_policy' && message.args === undefined) row.policy++;
            else if (message.action === 'pending_submit' && message.args?.kind === 'manual') row.manual++;
            else if (message.action?.startsWith('pending_')) row.other++;
            probe.counts.set(sender.documentId, row);
        });
        globalThis.m2FrameProbe = probe;
    });
    const topRule = { url: outer + '/form/*', allowIframes: false, ignore: 'ignoreNormal' };
    const cases = [
        { name: 'global off', show: false, rules: [ allow, { ...topRule, ignore: 'ignoreNothing' } ],
            allowed: true, fillDenied: true },
        { name: 'top overlapping ignoreNormal', rules: [ allow, topRule ], allowed: true, fillDenied: true },
        { name: 'top combined ignoreNormal', rules: [ { ...allow, ignore: 'ignoreNormal' } ], allowed: true },
        { name: 'child ignoreNormal', origin: manual, rules: [ allow, childNormal ], allowed: true },
        { name: 'top ignoreFull', rules: [ allow, { ...topRule, ignore: 'ignoreFull' } ] },
        { name: 'child ignoreFull', origin: ignored, rules: [ allow, childFull ] },
        { name: 'ungranted', rules: [], fillDenied: true },
        { name: 'sandbox', rules: [ allow ], sandbox: true }
    ];
    let frameSelections = 0;
    let frameManual = 0;
    let frameShortcuts = 0;
    const observations = [];
    for (const { name, show, rules, allowed, origin = auth, sandbox, fillDenied } of cases) {
        stage = 'child frame setup ' + name;
        await configure(rules, show);
        const doc = await open('login', { frame: true, origin, sandbox });
        const target = await lab.eval(async ({ top, url, fillDenied }) => {
            const tabs = (await chrome.tabs.query({})).filter(t => t.url === top);
            if (tabs.length !== 1) return;
            // An authorized manual save must not enable upstream filling.
            if (fillDenied && await page.isIframeAllowed(tabs[0], [ url ])) return;
            const frames = (await chrome.webNavigation.getAllFrames({ tabId: tabs[0].id }))
                .filter(f => f.parentFrameId === 0 && f.url === url && f.frameId > 0 && f.documentId);
            if (frames.length !== 1) return;
            const { frameId, documentId } = frames[0];
            return { frameId, documentId };
        }, { top: doc.topAddress, url: doc.address, fillDenied });
        check(!!target);
        stage = 'child frame initialization ' + name;
        await wait(() => lab.eval(id => !!globalThis.m2FrameProbe.counts.get(id)?.ready, target.documentId));
        check(await doc.frame.evaluate(opaque => (self.origin === 'null') === opaque, !!sandbox));
        observations.push({ id: target.documentId, policy: origin === ignored || sandbox ? 0 : 1, manual: allowed ? 2 : 0 });
        const automatic = await values(doc.frame);
        excluded.push(automatic.username, automatic.password);
        await submit(doc.frame);
        await checkState();
        for (const source of [ 'contextmenu', 'shortcut' ]) {
            stage = 'child frame ' + source + ' ' + name;
            const data = await values(doc.frame);
            const menu = source === 'contextmenu';
            await doc.frame.locator('#password').click({ button: menu ? 'right' : 'left', position: { x: 12, y: 10 } });
            check(await doc.frame.evaluate(menu => menu ? window.rightClicks === 1 :
                document.hasFocus() && document.activeElement === document.getElementById('password'), menu));
            if (menu) await selectionCommand(lab, doc.topAddress, target.frameId);
            else await shortcutCommand(lab, tab, ++frameShortcuts);
            frameSelections++;
            if (allowed) {
                expected.push({ ...row('manual', data, { frame: true, origin }), target });
                frameManual++;
            } else {
                excluded.push(data.username, data.password);
            }
            await checkState();
            check(host.writes === 0);
        }
    }
    await configure();

    let expectedPosts = 0;
    for (const scenario of [
        { name: 'HTTP only', verdict: 'password-rejected', status: 403 },
        { name: 'wrong code', verdict: 'otp-invalid' },
        { name: 'conflicting signals', verdict: [ 'authenticated', 'password-rejected' ], attempt: 'conflict' },
        { name: 'accepted login', verdict: 'authenticated', result: 'success' },
        { name: 'rejected login', verdict: 'password-rejected', rejected: true },
        { name: 'second factor', verdict: 'second-factor-required', result: 'challenge' }
    ]) {
        stage = 'site evidence ' + scenario.name;
        const doc = await open('login', { ...scenario, hold: true });
        const data = await values(doc.frame);
        const item = row('login', data);
        doc.expectSubmission(data);
        expected.push(item);
        try {
            await submit(doc.frame);
            await checkState();
        } finally {
            doc.release();
        }
        await doc.frame.waitForFunction(() => window.responses === 1);
        check(control.posts() === ++expectedPosts);
        if (scenario.rejected) {
            expected.pop();
            excluded.push(item.password);
        } else {
            item.result = scenario.result || 'unconfirmed';
            item.attempt = scenario.attempt;
        }
        await checkState();
        if (scenario.result === 'challenge') {
            stage = 'second factor exit';
            await tab.goto(lab.server.origin + '/home');
            item.result = 'unconfirmed';
            await checkState();
        }
    }

    stage = 'privacy and final counts';
    check(frameSelections === 16 && frameManual === 8 && frameShortcuts === 8);
    check(await lab.eval(observations => observations.every(({ id, policy, manual }) => {
        const counts = globalThis.m2FrameProbe.counts.get(id);
        return counts?.ready && counts.policy === policy && counts.manual === manual && !counts.other;
    }), observations));
    await checkState();
    check(host.writes === 0 && host.entries.length === 1 && host.entries[0].password === stored.password);
    check(await lab.eval(async needles => {
        const areas = await Promise.all([ chrome.storage.local.get(null), chrome.storage.sync.get(null) ]);
        return needles.every(value => !JSON.stringify(areas).includes(value));
    }, samples));
    check(unexpected === 0 && consoleLeaks === 0);
    return { interactions, candidates: expected.length, receipts: control.posts(), frameSelections, frameManual,
        frameShortcuts, writes: host.writes, consoleLeaks, nativeMenuClick: false };
}

async function main() {
    const tmp = fs.mkdtempSync('/tmp/kpxc-m2-forms-');
    let lab, host, server;
    try {
        server = await site();
        host = await createHost(tmp);
        lab = new Lab(tmp, host.proxy, server);
        return await run(lab, host);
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

if (require.main === module) {
    main().then(counts => console.log('PASS AC-019/021/022', counts)).catch(() => {
        console.error('FAIL AC-019/021/022', stage);
        process.exitCode = 1;
    });
}

module.exports = { fixture };
