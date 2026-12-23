'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const bg = join(__dirname, '../../keepassxc-browser/background');
const nacl = require(join(bg, 'nacl.min.js'));
nacl.util = require(join(bg, 'nacl-util.min.js'));
const source = [ 'pendingState', 'saveDecision' ].map(file => readFileSync(join(bg, file + '.js'), 'utf8')).join('\n');
const { pendingState: state, saveDecision: policy } = vm.runInNewContext(
    source + '\n;({pendingState, saveDecision})', { nacl, URL }
);
const now = 1700000000000;
const origin = 'https://accounts.kpxc.test';
const mode = 'incognito';
const item = state.accept([], { id: crypto.randomUUID(), kind: 'change', formId: crypto.randomUUID(), origin,
    mode, route: 'pending', username: crypto.randomUUID(), password: crypto.randomUUID(), documentId: 'doc',
    tabId: 4, frameId: 0, topOrigin: origin }, now).item;
const entry = { uuid: crypto.randomUUID(), username: item.username, password: crypto.randomUUID() };
const other = { ...entry, uuid: crypto.randomUUID(), password: crypto.randomUUID() };
const database = { hash: crypto.randomUUID(), name: 'test', epoch: 1 };
const read = { ...database, origin, status: 'ready', entries: [ entry, other ] };
const grant = { ...database, origin, mode, rev: item.rev, id: item.id, route: 'pending', username: item.username,
    intentId: crypto.randomUUID(), checked: true, confirmed: true, action: 'update', target: policy.snapshot(read, other) };
const allow = (changes = {}, proof = {}, record = item) =>
    policy.authorize(record, { ...grant, ...changes }, { ...read, ...proof }, now + 1);

test('AC-028/030 • a concrete UUID and complete snapshot are required, even with two identical accounts', () => {
    const intent = allow();
    assert.ok(intent && intent.uuid === other.uuid && intent.phase === 'intent');
    assert.ok(![ other.password, entry.password, grant.target.version ].some(value => JSON.stringify(intent).includes(value)));
    assert.ok(!JSON.stringify(grant).includes(other.password));
    for (const patch of [ { uuid: crypto.randomUUID() }, { username: crypto.randomUUID() },
        { password: crypto.randomUUID() }, { password: item.password }, { name: 'different' },
        { revision: 2 }, { reference: true }, { hash: 'different' }, { origin: 'https://other.invalid' } ]) {
        assert.ok(!allow({}, { entries: [ entry, { ...other, ...patch } ] }));
    }
    for (const entries of [ [], [ entry ], [ other, other ], [ other, { ...other, uuid: other.uuid.toUpperCase() } ] ]) {
        assert.ok(!allow({}, { entries }));
    }
    for (const patch of [ { target: null }, { target: { uuid: other.uuid } },
        { target: { ...grant.target, uuid: entry.uuid } }, { action: 'add' }, { rev: 0 } ]) {
        assert.ok(!allow(patch));
    }
    assert.ok(allow({}, { entries: [ other, entry ] }));
});

test('AC-028 • uncertain desktop metadata requires a reviewed version; known bad evidence never passes', () => {
    const incomplete = { ...read, needsCheck: true, entries: [ other ] };
    const review = { target: policy.snapshot(incomplete, other), desktopChecked: true };
    assert.ok(!allow({ ...review, desktopChecked: false }, incomplete));
    assert.ok(!allow({ ...review, checked: false }, incomplete));
    assert.ok(allow(review, incomplete)?.uuid === other.uuid);
    assert.ok(!allow(review, { ...incomplete, needsCheck: false }));
    for (const patch of [ { reference: true }, { origin: 'https://bad.invalid' }, { hash: 'another' } ]) {
        const bad = { ...other, ...patch };
        const evidence = { ...incomplete, checked: true, entries: [ bad ] };
        assert.ok(!allow({ target: policy.snapshot(evidence, bad), desktopChecked: true }, evidence));
        assert.equal(policy.matches({ ...item, password: bad.password }, evidence), false);
    }
    assert.ok(!allow(review, { ...incomplete, entries: [ { ...other, password: crypto.randomUUID() } ] }));
    assert.ok(!allow({ ...review, databaseChecked: true }, { ...incomplete, multiple: true }));
    assert.ok(!allow({ ...review, multiple: true }, { ...incomplete, multiple: true }));
    assert.ok(allow({ ...review, multiple: true, databaseChecked: true }, { ...incomplete, multiple: true }));
});

test('AC-028 • adding beside a namesake requires a separate choice and the full same-account set', () => {
    const add = { action: 'add', target: null, targets: read.entries.map(e => policy.snapshot(read, e)) };
    assert.ok(!allow(add));
    const separate = { ...add, separate: true };
    assert.ok(allow(separate)?.uuid === null);
    assert.ok(!allow(separate, { entries: [] }));
    assert.ok(!allow(separate, { entries: [ entry ] }));
    assert.ok(!allow(separate, { entries: [ entry, { ...other, password: item.password } ] }));
    const blank = { ...item, username: '' };
    const empty = { ...add, targets: [], username: '' };
    assert.ok(!allow(empty, { entries: [] }, blank));
    assert.ok(allow({ ...empty, blankChecked: true }, { entries: [] }, blank));
    const possible = { ...read, entries: [ { ...other, username: '', password: blank.password } ] };
    assert.equal(policy.matches(blank, possible), false);
    assert.equal(policy.matches(blank, { ...possible, checked: true }, other.uuid), true);
});

test('AC-030 • read back only the attempted UUID and database, even after an acknowledged write', () => {
    const waiting = policy.sent(allow(), now + 2);
    const uncertain = policy.receipt(waiting, waiting.intentId, 'success', now + 3);
    assert.equal(uncertain.phase, 'unknown');
    const correct = { ...other, password: item.password };
    const match = { ...read, entries: [ correct ] };
    assert.equal(policy.matches(uncertain, match), true);
    assert.equal(policy.matches(uncertain, { ...match, needsCheck: true }), false);
    assert.equal(policy.matches(uncertain, { ...match, needsCheck: true, checked: true }, other.uuid), true);
    assert.equal(policy.matches(uncertain, { ...match, checked: true }, entry.uuid), false);
    for (const patch of [ { hash: 'foreign' }, { status: 'denied' }, { origin: 'https://different.invalid' },
        { entries: [ { ...correct, uuid: entry.uuid } ] }, { entries: [] } ]) {
        assert.equal(policy.matches(uncertain, { ...match, ...patch, checked: true }), false);
    }
    assert.equal(policy.tick(allow(), now + 3).phase, 'unknown');
});
