'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const source = readFileSync(join(__dirname, '../../keepassxc-browser/background/pendingState.js'), 'utf8');
const state = vm.runInNewContext(source + '\npendingState');
const start = 1700000000000;
const ctx = { mode: 'regular', tabId: 7, frameId: 1, documentId: 'one',
    origin: 'https://accounts.kpxc.test', topOrigin: 'https://outer.invalid' };
const username = crypto.randomUUID();
const input = (overrides = {}) => ({ ...ctx, username, id: crypto.randomUUID(), formId: crypto.randomUUID(),
    password: crypto.randomUUID(), kind: 'login', route: 'pending', ...overrides });
const message = ({ id, formId }, result) => ({ id, formId, result });
const accept = (items, attempt, offset = 0) => state.accept(items, attempt, start + offset).items;
const result = (items, attempt, outcome, offset = 100) =>
    state.evidence(items, attempt, message(attempt, outcome), start + offset);

test('AC-019 • a split account survives one same-origin transition only and never escapes its frame', () => {
    const records = state.remember([], ctx, username, start);
    const next = { ...ctx, documentId: 'two' };
    const moved = state.navigate(records, next, start + 1);
    assert.ok(state.consume(moved, next, start + 119999).username === username);
    assert.ok(!state.consume(moved, next, start + 120000).username);
    assert.ok(!state.consume(moved, ctx, start + 1).username);
    const used = state.consume(moved, next, start + 3);
    assert.equal(used.steps.length, 0);
    assert.ok(!state.consume(used.steps, next, start + 3).username);
    for (const patch of [ { mode: 'incognito' }, { tabId: 6 }, { frameId: 2 },
        { origin: ctx.origin + ':9443' }, { topOrigin: ctx.origin } ]) {
        assert.ok(!state.consume(records, { ...ctx, ...patch }, start + 1).username);
    }
    for (const event of [ { tabId: 7 }, { ...next, frameId: 0 }, { ...next, documentId: 'third' },
        { ...next, origin: 'https://elsewhere.invalid' } ]) {
        assert.equal(state.navigate(moved, event, start + 1).length, 0);
    }
    const ambiguous = state.remember(records, next, crypto.randomUUID(), start + 2000);
    assert.ok(!JSON.stringify(ambiguous).includes(username));
    assert.ok(!state.consume(ambiguous, next, start + 2001).username);
    assert.equal(ambiguous[0].expiresAt, start + 120000);
});

test('AC-022 • mode, origin, document, iframe, form, attempt, evidence type and time all bind the verdict', () => {
    const a = input();
    const items = accept([], a);
    const report = message(a, 'rejected');
    for (const patch of [ { mode: 'incognito' }, { documentId: 'other' }, { tabId: 99 }, { frameId: 2 },
        { origin: ctx.origin + ':8443' }, { topOrigin: ctx.origin } ]) {
        assert.ok(state.evidence(items, { ...ctx, ...patch }, report, start + 1) === items);
    }
    for (const patch of [ { id: crypto.randomUUID() }, { formId: crypto.randomUUID() }, { formId: '' },
        { result: 401 }, { result: 403 }, { result: 'timeout' }, { result: 'locked' }, { result: 'otp' },
        { result: 'error' }, { mode: 'regular' } ]) {
        assert.ok(state.evidence(items, ctx, { ...report, ...patch }, start + 1) === items);
    }
    for (const offset of [ -1, 600000, 600001 ]) {
        assert.ok(result(items, a, 'rejected', offset) === items);
    }
    const manual = input({ kind: 'manual' });
    const initial = accept([], manual);
    assert.ok(result(initial, manual, 'success') === initial);
    assert.ok(result(initial, manual, 'rejected') === initial);
    assert.equal(state.accept(items, { ...a, kind: 'register' }, start + 1).duplicate, false);
    assert.equal(state.accept(items, { ...a, formId: crypto.randomUUID() }, start + 1).duplicate, false);
    assert.equal(result(items, a, 'rejected').length, 0);
});

test('AC-022 • exclusive wrong-password evidence applies once, independent of attempt and arrival order', () => {
    for (const rejectedFirst of [ true, false ]) {
        for (const receivedFirst of [ true, false ]) {
            const wrong = input();
            const right = input({ formId: wrong.formId });
            const attempts = rejectedFirst ? [ wrong, right ] : [ right, wrong ];
            let items = accept(accept([], attempts[0]), attempts[1], 5);
            let t = 10;
            for (const attempt of receivedFirst ? [ wrong, right ] : [ right, wrong ]) {
                items = result(items, attempt, attempt === wrong ? 'rejected' : 'success', t++);
            }
            assert.equal(items.length, 1);
            assert.ok(items[0].id === right.id && items[0].password === right.password);
            assert.equal(items[0].result, 'success');
            assert.ok(result(items, wrong, 'success') === items);
        }
    }
});

test('AC-022/041 • contradictory, interrupted and second-factor results stay reviewable without extending time', () => {
    const a = input();
    const initial = accept([], a);
    const challenge = result(initial, a, 'challenge');
    assert.equal(challenge[0].result, 'challenge');
    assert.equal(result(challenge, a, 'success', 101)[0].result, 'success');
    assert.ok(result(challenge, a, 'success', 99) === challenge);
    assert.equal(result(challenge, a, 'unconfirmed', 101)[0].result, 'unconfirmed');
    for (const event of [ { tabId: 7 }, { tabId: 7, frameId: 0, documentId: 'top' },
        { tabId: 7, frameId: 1, documentId: 'other' } ]) {
        const left = state.leave(challenge, event);
        assert.equal(left[0].result, 'unconfirmed');
        assert.equal(left[0].expiresAt, start + 600000);
        assert.ok(result(left, a, 'success', 101) === left);
        assert.ok(result(left, a, 'rejected', 101) === left);
    }
    assert.equal(state.leave(challenge, { tabId: 7, frameId: 2 })[0].result, 'challenge');
    for (const conflict of [ result(initial, a, 'conflict'), result(result(initial, a, 'success'), a, 'rejected') ]) {
        assert.equal(conflict[0].result, 'unconfirmed');
        assert.equal(conflict[0].attempts[0].result, 'conflict');
        assert.ok(result(conflict, a, 'rejected') === conflict);
        assert.ok(result(conflict, a, 'success') === conflict);
    }
});

test('AC-023 • shared attempts preserve the first deadline, sort by submission time and never eat a sibling', () => {
    const shared = input({ kind: 'register', route: 'banner' });
    const login = input({ tabId: 4, documentId: 'next', password: shared.password });
    const merged = accept(accept([], shared), login, 5);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].attempts.length, 2);
    assert.equal(merged[0].route, 'pending');
    assert.equal(merged[0].expiresAt, start + 600000);
    const accepted = result(merged, shared, 'success');
    const surviving = result(accepted, login, 'rejected');
    assert.equal(surviving[0].attempts.length, 1);
    assert.equal(surviving[0].result, 'success');
    assert.ok(surviving[0].attempts[0].id === shared.id);
    const unknown = [ input(), input(), input() ];
    let items = surviving;
    unknown.forEach((attempt, i) => { items = accept(items, attempt, 150 + i); });
    const later = input();
    items = result(accept(items, later, 160), later, 'success', 170);
    const order = state.ordered(items);
    assert.equal(order.length, 5);
    assert.ok([ later, shared, ...unknown.reverse() ].every((a, i) => order[i].id === a.id));
    assert.equal(state.discard(order, unknown[1].id).length, 4);
    const empty = input({ username: '' });
    assert.equal(accept(accept([], empty), { ...empty, id: crypto.randomUUID() }, 1).length, 2);
});

test('AC-028 • correction invalidates evidence, cannot collide with an existing item or change an in-flight target', () => {
    const a = input();
    const items = result(accept([], a), a, 'success');
    const replacement = crypto.randomUUID();
    const changed = state.correct(items, a.id, replacement, start + 1200);
    assert.ok(changed[0].username === replacement && changed[0].password === a.password);
    assert.equal(changed[0].result, 'unconfirmed');
    assert.equal(changed[0].expiresAt, items[0].expiresAt);
    assert.equal(changed[0].rev, items[0].rev + 1);
    assert.ok(result(changed, a, 'success', 1300) === changed);
    const other = accept(items, input({ username: replacement, password: a.password }), 100);
    assert.ok(state.correct(other, a.id, replacement, start + 1200) === other);
    for (const phase of [ 'intent', 'waiting', 'unknown', 'failed' ]) {
        const sending = [ { ...items[0], phase } ];
        assert.ok(state.correct(sending, a.id, replacement, start + 1000) === sending);
    }
});
