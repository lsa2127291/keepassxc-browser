'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const source = readFileSync(join(__dirname, '../../keepassxc-browser/background/pendingState.js'), 'utf8');
const state = vm.runInNewContext(source + '\npendingState');

const start = 1700000000000;
const first = Object.freeze({
    id: 'first', mode: 'regular', route: 'pending', documentId: 'doc', tabId: 5, frameId: 2,
    origin: 'https://register.invalid:8443', topOrigin: 'https://frame.invalid',
    username: 'fixture', password: 'test-only'
});

test('AC-004 • an operation is idempotent, attempts share one item per mode, failed storage leaves no mutation', async () => {
    // Models only the boundary between pure proposals and their caller. The
    // real Chrome adapter and the quota error UI are exercised by AC-010.
    const store = { regular: [], incognito: [] };
    const events = [];
    async function receive(input, time, commit) {
        const { items, item, duplicate } = state.accept(store[input.mode], input, time);
        if (!item) {
            return;
        }
        if (!duplicate) {
            await commit();
            store[input.mode] = items;
        }
        events.push('ack');
    }

    const commit = async () => events.push('commit');
    await receive(first, start, commit);
    await receive({ ...first, mode: 'incognito' }, start + 1, commit);
    await receive(first, start + 2, commit);
    await receive({ ...first, id: 'second', tabId: 9, documentId: 'doc-2' }, start + 87, commit);
    assert.equal(store.regular.length, 1);
    assert.equal(store.incognito.length, 1);
    assert.equal(store.regular[0].attempts.length, 2);
    assert.equal(store.regular[0].attempts[1].at, start + 87);
    assert.equal(store.regular[0].createdAt, start);
    assert.equal(store.regular[0].expiresAt, start + 600000);
    assert.equal(store.incognito[0].attempts.length, 1);
    assert.equal(store.incognito[0].expiresAt, start + 600001);

    const snapshot = JSON.stringify(store);
    for (const password of [ first.password, 'changed' ]) {
        await assert.rejects(receive({ ...first, id: 'fail', password }, start + 99, async () => {
            events.push('reject');
            throw new Error('quota');
        }), /quota/);
        assert.ok(JSON.stringify(store) === snapshot);
    }
    assert.deepEqual(events, [ 'commit', 'ack', 'commit', 'ack', 'ack', 'commit', 'ack', 'reject', 'reject' ]);
});

test('AC-004 • preserve the original source, separate values, never accept another sender reusing an ID', () => {
    const { items } = state.accept([], first, start);
    for (const change of [
        { origin: 'https://register.invalid' }, { mode: 'incognito' }, { username: 'other' }, { password: 'other' }
    ]) {
        const other = state.accept(items, { ...first, ...change, id: 'another' }, start + 1);
        assert.equal(other.items.length, 2);
        assert.equal(state.discard(other.items, first.id)[0].id, 'another');
    }
    for (const change of [
        { tabId: 7 }, { frameId: 3 }, { documentId: 'old' }, { topOrigin: first.origin }, { password: 'other' }
    ]) {
        const replay = state.accept(items, { ...first, ...change }, start + 1);
        assert.equal(replay.item === null, true);
        assert.equal(replay.duplicate, false);
        assert.equal(replay.items.length, 1);
        assert.equal(replay.items[0].rev, 1);
    }
    for (const username of [ '', '  ' ]) {
        const anonymous = state.accept([], { ...first, username }, start);
        const second = state.accept(anonymous.items, { ...first, username, id: 'second' }, start + 1);
        assert.equal(second.items.length, 2);
    }
});

test('AC-004 • whitelist input fields and hand off one shared banner without duplicating a secret', () => {
    const input = {
        ...first, route: 'banner', confirmation: first.password, previousPassword: 'excluded',
        oldCredentials: [ {} ], pageUrl: 'https://register.invalid:8443/?discard#fragment', otp: 'unused',
        expiresAt: start + 9999999, phase: 'waiting', rev: 99
    };
    const { items, item } = state.accept([], input, start);
    assert.equal(item.rev, 1);
    assert.equal(item.phase, 'idle');
    assert.equal(item.expiresAt, start + 600000);
    assert.equal(item.route, 'banner');
    assert.equal(JSON.stringify(item).split(first.password).length, 2);
    for (const key of [ 'confirmation', 'previousPassword', 'oldCredentials', 'pageUrl', 'otp' ]) {
        assert.ok(!Object.hasOwn(item, key) && !Object.hasOwn(item.attempts[0], key));
    }
    const outcome = state.accept(items, {
        ...input, id: 'next', documentId: 'next-doc', topOrigin: 'https://other.invalid'
    }, start + 1);
    assert.equal(outcome.items.length, 1);
    assert.equal(outcome.item.route, 'pending');
    assert.equal(outcome.item.topOrigin, first.topOrigin);
    assert.equal(outcome.item.attempts[1].topOrigin, 'https://other.invalid');
    assert.equal(outcome.item.rev, 2);
    assert.equal(item.attempts.length, 1);
    assert.equal(item.route, 'banner');
});

test('AC-005 • the 10- and 20-minute windows are half-open, and extension is idempotent', () => {
    const { items } = state.accept([], first, start);
    assert.equal(state.clean(items, start - 1).length, 0);
    assert.equal(state.clean(items, start).length, 1);
    for (const [ delta, count ] of [ [ 599999, 1 ], [ 600000, 0 ], [ 600001, 0 ] ]) {
        assert.equal(state.clean(items, start + delta).length, count);
        assert.equal(state.extend(items, first.id, start + delta).length, count);
    }
    const extended = state.extend(items, first.id, start + 321000);
    const twice = state.extend(extended, first.id, start + 321000);
    assert.equal(twice[0].rev, 2);
    assert.equal(twice[0].expiresAt, start + 1200000);
    assert.equal(items[0].expiresAt, start + 600000);
    assert.equal(state.extend(twice, first.id, start + 900000)[0].expiresAt, start + 1200000);
    for (const [ delta, count ] of [ [ 1199999, 1 ], [ 1200000, 0 ], [ 1200001, 0 ] ]) {
        assert.equal(state.clean(twice, start + delta).length, count);
    }
    const replay = state.accept(items, first, start + 600000);
    assert.equal(replay.item === null, true);
    assert.equal(replay.items.length, 0);
});

test('AC-005 • extension affects only a selected item and a fresh attempt does not refresh it', () => {
    const { items } = state.accept([], first, start);
    const other = state.accept(items, { ...first, id: 'second', password: 'another' }, start + 1000);
    const extended = state.extend(other.items, first.id, start + 2000);
    assert.equal(extended[1].expiresAt, start + 601000);
    const repeated = state.accept(extended, { ...first, id: 'third' }, start + 610000);
    assert.equal(repeated.items.length, 1);
    assert.equal(repeated.item.createdAt, start);
    assert.equal(repeated.item.expiresAt, start + 1200000);
    assert.equal(repeated.item.extended, true);
    assert.equal(state.extend(state.discard(repeated.items, first.id), first.id, start + 610001).length, 0);
});
