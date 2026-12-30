'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const path = join(__dirname, '../../keepassxc-browser/popups');
const program = new vm.Script(readFileSync(join(path, 'pending.js'), 'utf8'));
const start = 1700000000000;

// Minimal connected-node and trusted-event model. Run the shipped popup code
// without installing an extension or interacting with any browser.
class Element {
    constructor(tag) {
        this.tag = tag;
        this.dataset = {};
        this.children = [];
        this.listeners = {};
        this.checked = this.disabled = false;
        this.value = '';
    }
    get isConnected() { return !!this.root || !!this.parent?.isConnected; }
    get textContent() { return this.children.map(x => typeof x === 'string' ? x : x.textContent).join(''); }
    set textContent(value) { this.replaceChildren(String(value)); }
    setAttribute(key, value) { this[key] = value; }
    append(...nodes) {
        for (const node of nodes) {
            if (typeof node !== 'string') node.parent = this;
            this.children.push(node);
        }
    }
    replaceChildren(...nodes) {
        for (const child of this.children) if (typeof child !== 'string') delete child.parent;
        this.children = [];
        this.append(...nodes);
    }
    querySelectorAll(selector) {
        const tags = selector.split(', ');
        return this.children.flatMap(child => typeof child === 'string' ? [] :
            [ ...(tags.includes(child.tag) ? [ child ] : []), ...child.querySelectorAll(selector) ]);
    }
    addEventListener(name, handle) { this.listeners[name] = handle; }
    emit(name, isTrusted = true) { this.listeners[name]?.({ isTrusted, target: this }); }
    focus() { this.focused = true; }
}

function popup() {
    const root = new Element('section');
    root.root = true;
    const p = { sent: [], events: {}, root, now: start, other: {}, clearToken: crypto.randomUUID() };
    const port = {
        postMessage(msg) { p.sent.push(structuredClone(msg)); },
        onMessage: { addListener(fn) { p.receive = fn; } },
        onDisconnect: { addListener(fn) { p.disconnect = fn; } },
        disconnect() { p.closed = true; }
    };
    program.runInNewContext({
        chrome: { runtime: { connect(opts) { assert.equal(opts.name, 'registration-panel'); return port; } },
            windows: { getCurrent: async () => ({ id: 5 }) } },
        window: { addEventListener(name, fn) { p.events[name] = fn; } },
        document: { getElementById: name => name === 'recovery' ? root : p.other[name], createElement: tag => new Element(tag) },
        history: { replaceState(_state, _text, path) { p.path = path; } },
        setInterval(fn) { p.tick = fn; return 1; },
        clearInterval() { p.tick = undefined; },
        Date: class extends Date { static now() { return p.now; } }
    });
    p.buttons = () => root.querySelectorAll('button');
    p.button = label => p.buttons().find(button => button.textContent === label);
    p.click = label => {
        const node = p.button(label);
        assert.ok(node, 'missing expected action');
        node.emit('click');
    };
    p.inputs = type => root.querySelectorAll('input').filter(node => node.type === type);
    p.check = (name, trusted = true) => {
        const input = p.inputs('checkbox').find(node => node.dataset.check === name);
        assert.ok(input, 'missing required checkbox');
        input.checked = true;
        input.emit('change', trusted);
    };
    p.choose = uuid => {
        const radios = p.inputs('radio');
        const selected = radios.find(radio => radio.value === uuid);
        assert.ok(selected, 'missing choice');
        radios.forEach(radio => { radio.checked = radio === selected; });
        selected.emit('change');
    };
    p.show = (...rows) => p.receive({ event: 'view', status: 'ready', rows, count: rows.length,
        expires: rows.map(r => r.expiresAt), name: 'test database', fingerprint: 'a'.repeat(12),
        multiple: rows.some(r => r.multiple), clearToken: p.clearToken });
    return p;
}

function row(overrides = {}) {
    return { token: crypto.randomUUID(), origin: 'https://accounts.kpxc.test:9443', topOrigins: [ 'https://outer.invalid' ],
        username: crypto.randomUUID(), kind: 'register', result: 'unconfirmed', phase: 'idle',
        createdAt: start, at: start, expiresAt: start + 600000, canCorrect: true, canAdd: true, targets: [],
        ...overrides };
}

test('AC-027/028 • recovery is first in all three official popups, exact count and selectable extension', async () => {
    for (const name of [ 'popup', 'popup_login', 'popup_httpauth' ]) {
        const html = readFileSync(join(path, name + '.html'), 'utf8');
        assert.ok(html.includes('src="pending.js"') && html.includes('id="recovery"'));
        assert.ok(html.indexOf('id="recovery"') < html.indexOf('id="settings"'));
    }
    const p = popup();
    await p.receive({ event: 'bind', challenge: 'fixture' });
    assert.equal(p.path, '?view=fixture&window=5');
    assert.deepEqual(p.sent, [ { action: 'open', windowId: 5 } ]);
    const rows = Array.from({ length: 12 }, () => row());
    await p.show(...rows);
    assert.equal(p.root.querySelectorAll('article').length, 12);
    assert.ok(p.root.textContent.includes('待保存 · 12'));
    assert.ok(rows.every(item => p.root.textContent.includes(item.username)));
    assert.ok(p.root.textContent.includes('外层页面') && p.root.textContent.includes('密码已隐藏'));
    assert.ok(p.inputs('checkbox').every(input => !input.checked));
    assert.ok(!p.inputs('password').length);
    const extend = p.buttons().filter(button => button.textContent === '延长 10 分钟')[3];
    extend.emit('click');
    extend.emit('click');
    assert.equal(p.sent.length, 2);
    assert.ok(p.sent[1].action === 'extend' && p.sent[1].token === rows[3].token);
    p.click('清空本模式');
    assert.equal(p.sent.length, 2);
    p.click('确认清空本模式');
    assert.deepEqual(p.sent[2], { action: 'clear', token: p.clearToken, checked: true });
});

test('AC-028/030 • target choice is never preselected, changing it drops all prior checks, only trusted clicks write once', async () => {
    const p = popup();
    const targets = Array.from({ length: 2 }, () => ({ uuid: crypto.randomUUID(), needsCheck: true,
        action: 'update', name: 'same title', group: 'group' }));
    const item = row({ kind: 'change', canAdd: false, targets, needsCheck: true, multiple: true });
    await p.show(item);
    assert.ok(p.inputs('radio').length === 2 && p.inputs('radio').every(node => !node.checked));
    assert.ok(targets.every(t => p.root.textContent.includes(t.uuid)));
    assert.ok(!p.button('确认更新'));
    p.choose(targets[0].uuid);
    assert.ok(p.button('确认更新').disabled);
    for (const field of [ 'checked', 'desktopChecked', 'databaseChecked' ]) p.check(field);
    const stale = p.button('确认更新');
    assert.ok(!stale.disabled);
    p.choose(targets[1].uuid);
    stale.emit('click');
    assert.ok(!stale.isConnected && p.inputs('checkbox').every(node => !node.checked));
    p.check('checked', false);
    p.check('desktopChecked');
    p.check('databaseChecked');
    assert.ok(p.button('确认更新').disabled);
    p.check('checked');
    const valid = p.button('确认更新');
    assert.ok(!valid.disabled);
    valid.emit('click', false);
    assert.equal(p.sent.filter(e => e.action === 'update').length, 0);
    valid.emit('click');
    valid.emit('click');
    const writes = p.sent.filter(e => e.action === 'update');
    assert.equal(writes.length, 1);
    assert.ok(writes[0].uuid === targets[1].uuid && writes[0].checked && writes[0].desktopChecked &&
        writes[0].databaseChecked && writes[0].token === item.token);
    assert.ok(!Object.hasOwn(writes[0], 'password') && !Object.hasOwn(writes[0], 'username'));
});

test('AC-028 • correction requires a fresh projection, an empty account and a separate add require distinct consent', async () => {
    const p = popup();
    const item = row({ kind: 'manual', username: '' });
    await p.show(item);
    p.check('checked');
    assert.ok(p.button('确认新增').disabled);
    p.check('blankChecked');
    const obsolete = p.button('确认新增');
    assert.ok(!obsolete.disabled);
    p.click('补全账号');
    obsolete.emit('click');
    assert.ok(!p.sent.some(e => e.action === 'add'));
    const [ field ] = p.inputs('text');
    assert.ok(field.focused && field.autocomplete === 'off' && !field.spellcheck);
    field.value = crypto.randomUUID();
    field.emit('input');
    p.click('应用并重新核对');
    const update = p.sent.at(-1);
    assert.ok(update.action === 'correct' && update.token === item.token && update.username === field.value);
    const target = { uuid: crypto.randomUUID(), action: 'update', name: 'same' };
    await p.show(row({ canAdd: false, canSeparate: true, targets: [ target ] }));
    p.choose('');
    p.check('checked');
    assert.ok(p.button('确认新增').disabled);
    p.check('separate');
    p.click('确认新增');
    assert.ok(p.sent.at(-1).separate && p.sent.at(-1).action === 'add');
});

test('AC-029 • lock, disconnection, expiry and page exit remove sensitive DOM, editing controls and old callbacks', async () => {
    for (const cause of [ 'locked', 'disconnected', 'unpaired', 'denied', 'uncertain', 'disconnect', 'expire', 'hide' ]) {
        const p = popup();
        const item = row();
        await p.show(item);
        p.check('checked');
        const submit = p.button('确认新增');
        assert.ok(!submit.disabled);
        const privateText = [ item.origin, item.username, ...item.topOrigins, 'test database' ];
        assert.ok(privateText.every(value => p.root.textContent.includes(value)));
        if (cause === 'disconnect') p.disconnect();
        else if (cause === 'expire') {
            p.now = item.expiresAt;
            p.tick();
        } else if (cause === 'hide') p.events.pagehide();
        else {
            await p.receive({ event: 'refresh' });
            assert.equal(p.root.textContent.length, 0);
            await p.receive({ event: 'view', status: cause, count: 1, expires: [ item.expiresAt ] });
            assert.ok(p.root.textContent.includes('待保存 · 1') && p.root.textContent.includes('剩余'));
        }
        assert.ok(!privateText.some(value => p.root.textContent.includes(value)));
        assert.equal(p.root.querySelectorAll('input, article').length, 0);
        assert.equal(submit.isConnected, false);
        submit.emit('click');
        assert.equal(p.sent.filter(m => m.action === 'add').length, 0);
        if ([ 'hide', 'disconnect' ].includes(cause)) {
            await p.show(item);
            assert.equal(p.root.textContent.length, 0);
        }
    }
});

test('AC-030 • retry needs three positive actions, ambiguous or waiting writes allow no further send', async () => {
    const p = popup();
    for (const phase of [ 'waiting', 'unknown' ]) {
        await p.receive({ event: 'view', status: 'checking', count: 1, expires: [ start + 600000 ], [phase]: true });
        assert.ok(p.root.textContent.includes(phase === 'waiting' ? '等待 KeePassXC 确认' : '写入待核实'));
        assert.equal(p.root.querySelectorAll('article').length + p.root.querySelectorAll('button').length, 0);
    }
    await p.show(row({ phase: 'failed', canCorrect: false }));
    assert.ok(p.root.textContent.includes('明确报告写入失败'));
    assert.ok(p.root.textContent.includes('我已核实注册成功'));
    p.check('checked');
    p.check('resolved');
    assert.ok(p.button('确认新增').disabled);
    p.check('notWritten');
    p.click('确认新增');
    assert.ok(p.sent[0].action === 'add' && p.sent[0].resolved && p.sent[0].notWritten);
    for (const phase of [ 'intent', 'waiting', 'unknown' ]) {
        await p.show(row({ phase, canAdd: false, canCorrect: false }));
        assert.ok(!p.button('确认新增') && !p.button('确认更新'));
        assert.ok(p.root.textContent.includes(phase === 'unknown' ? '写入待核实' : '等待 KeePassXC 确认'));
        assert.ok(p.root.textContent.includes('无法撤回'));
        assert.ok(p.button('已核查，移除暂存'));
    }
    const uuid = crypto.randomUUID();
    await p.show(row({ phase: 'unknown', manual: true, canAdd: false, canCorrect: false, needsCheck: true,
        targets: [ { uuid, action: 'verify', needsCheck: true } ] }));
    p.choose(uuid);
    p.check('checked');
    p.click('核实并移除');
    assert.ok(p.sent.at(-1).action === 'verify' && p.sent.at(-1).uuid === uuid);
    await p.receive({ event: 'refresh', result: 'matched' });
    await p.receive({ event: 'view', status: 'empty', count: 0, expires: [] });
    assert.ok(p.root.textContent.includes('当前库已查到匹配条目') && p.root.textContent.includes('文件保存'));
});

test('AC-023/028 • the panel identifies evidence and suggestions separately from desktop write status', async () => {
    const p = popup();
    for (const [ overrides, text ] of [
        [ { suggestion: 'add', result: 'success' }, '建议新增' ],
        [ { suggestion: 'update', kind: 'reset', result: 'success' }, '建议更新' ],
        [ { result: 'challenge' }, '等待二次验证' ],
        [ { conflict: true }, '互相矛盾' ],
        [ { blocked: true, canAdd: false }, '无法核实条目' ],
        [ { wrongDatabase: true, canAdd: false }, '当前库已改变' ]
    ]) {
        await p.show(row(overrides));
        assert.ok(p.root.textContent.includes(text));
        if (overrides.result !== 'success') assert.ok(!p.root.textContent.includes('网站已确认成功'));
        if (overrides.blocked || overrides.wrongDatabase) assert.ok(!p.button('确认新增'));
    }
});

test('AC-029 • connection revocation immediately clears official login, filter and association nodes as well', async () => {
    const p = popup();
    for (const id of [ 'login-list', 'associated-identifier', 'unassociated-identifier' ]) {
        p.other[id] = new Element('div');
        p.other[id].textContent = crypto.randomUUID();
    }
    p.other['login-filter'] = new Element('input');
    p.other['login-filter'].value = crypto.randomUUID();
    await p.show(row());
    await p.receive({ event: 'refresh', result: 'connection' });
    assert.equal(p.root.textContent.length, 0);
    assert.equal(p.root.dataset.revoked, 'true');
    assert.ok(Object.values(p.other).every(node => !node.textContent && !node.value));
    assert.deepEqual(p.sent, [ { action: 'sync' } ]);
});

test('AC-029 • a view that expires in transit is never rendered', async () => {
    const p = popup();
    const item = row({ expiresAt: start });
    await p.show(item);
    assert.ok(p.root.hidden && !p.root.children.length && !p.tick);
    assert.deepEqual(p.sent, [ { action: 'sync' } ]);
});
