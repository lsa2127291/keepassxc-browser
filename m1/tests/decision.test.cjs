'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const sources = [ 'pendingState.js', 'saveDecision.js' ].map(file =>
    readFileSync(join(__dirname, '../../keepassxc-browser/background/', file), 'utf8'));
const { pendingState, saveDecision: decision } = vm.runInNewContext(
    sources.join('\n') + '\n({pendingState, saveDecision})'
);

const start = 1700000000000;
const sentAt = start + 750;
const submission = {
    id: 'first', mode: 'regular', route: 'pending', documentId: 'doc', tabId: 5, frameId: 0,
    origin: 'https://register.invalid:8443', topOrigin: 'https://register.invalid:8443',
    username: 'fixture', password: 'test-only'
};
const item = Object.freeze(pendingState.accept([], submission, start).item);
const proof = Object.freeze({
    status: 'ready', hash: 'db', name: 'test association', epoch: 4, origin: submission.origin, entries: []
});
const grant = Object.freeze({
    id: 'first', mode: 'regular', rev: 1, route: 'pending', origin: submission.origin, username: submission.username,
    hash: 'db', name: 'test association', epoch: 4, action: 'add', intentId: 'intent-1', confirmed: true, checked: true
});
const target = { uuid: 'target', username: item.username, password: 'previous-test-value' };
const updated = { ...target, password: item.password };
const updateGrant = { ...grant, action: 'update', target };
const updateProof = { ...proof, entries: [ target ] };

// Keep even a failing assertion from logging the returned credential object.
function assertRejected(result, field) {
    assert.equal(result === null, true, field);
}

function send(update = false) {
    const intent = decision.authorize(item, update ? updateGrant : grant, update ? updateProof : proof, start);
    assert.equal(intent?.phase, 'intent');
    return decision.sent(intent, sentAt);
}

test('AC-008 • consume one authorization across two windows and survive a worker restart on either side of send', () => {
    let current = item;
    let intents = 0;
    for (const proposal of [ grant, grant, { ...grant, intentId: 'second-window' } ]) {
        const intent = decision.authorize(current, proposal, proof, start + 10);
        if (intent) {
            current = intent;
            intents++;
        }
    }
    assert.equal(intents, 1);
    assert.equal(current.rev, 2);
    assert.equal(current.phase, 'intent');
    const waiting = decision.sent(current, sentAt);
    assert.equal(waiting.sentAt, sentAt);
    assert.equal(waiting.phase, 'waiting');
    assert.equal(decision.sent(waiting, sentAt + 1).rev, waiting.rev);
    for (const before of [ current, waiting ]) {
        const recovered = decision.restore(structuredClone(before), sentAt + 2);
        assert.equal(recovered.phase, 'unknown');
        assert.equal(recovered.intentId, current.intentId);
        assert.equal(recovered.hash, current.hash);
        assert.equal(recovered.expiresAt, start + 600000);
        assertRejected(decision.authorize(recovered, { ...grant, rev: recovered.rev, intentId: 'again' },
            proof, sentAt + 3));
    }
    const merged = pendingState.accept([ waiting ], { ...submission, id: 'second' }, sentAt + 1);
    assert.equal(merged.item.phase, 'waiting');
    assert.equal(merged.item.intentId, current.intentId);
});

test('AC-008 • measure from send, transition at 30 s, disconnect immediately, never revive expired or missing data', () => {
    const waiting = send();
    for (const [ delta, expected ] of [ [ 29999, 'waiting' ], [ 30000, 'unknown' ], [ 30001, 'unknown' ] ]) {
        assert.equal(decision.tick(waiting, sentAt + delta).phase, expected);
    }
    const disconnected = decision.tick(waiting, sentAt + 1000, true);
    assert.equal(disconnected.phase, 'unknown');
    assert.equal(decision.tick(disconnected, sentAt + 1001).phase, 'unknown');
    assertRejected(decision.authorize(item, grant, proof, start + 600000));
    assertRejected(decision.authorize(null, grant, proof, start + 2));
    assertRejected(decision.receipt(null, waiting.intentId, 'success', start + 2));
    assert.equal(decision.receipt(waiting, waiting.intentId, 'failed', start + 600000).rev, waiting.rev);
    assert.equal(decision.matches(null, { ...proof, entries: [ updated ] }), false);
});

test('AC-008 • bind the displayed choice and the fresh database proof, fail closed on stale or ambiguous evidence', () => {
    for (const field of [ 'id', 'mode', 'route', 'rev', 'origin', 'username', 'hash', 'name', 'epoch', 'action',
        'intentId', 'confirmed', 'checked' ]) {
        assertRejected(decision.authorize(item, { ...grant, [field]: undefined }, proof, start), field);
    }
    for (const change of [
        { hash: 'other' }, { name: 'changed' }, { epoch: 5 }, { origin: 'https://register.invalid' },
        { entries: [ target ] }, { entries: [ updated ] }, { entries: undefined },
        ...[ 'locked', 'denied', 'unpaired', 'disconnected', 'uncertain' ].map(status => ({ status }))
    ]) {
        assertRejected(decision.authorize(item, grant, { ...proof, ...change }, start));
    }
    const unrelated = { ...proof, entries: [ { ...target, username: 'different-account' } ] };
    assert.equal(decision.authorize(item, grant, unrelated, start)?.phase, 'intent');
    for (const entries of [ [], [ { ...target, uuid: 'replacement' } ], [ { ...target, password: 'changed' } ],
        [ { ...target, username: 'changed' } ], [ target, target ] ]) {
        assertRejected(decision.authorize(item, updateGrant, { ...proof, entries }, start));
    }
    assertRejected(decision.authorize(item, updateGrant, { ...updateProof, needsCheck: true }, start));
    assertRejected(decision.authorize(item, { ...updateGrant, action: 'add' }, proof, start));
});

test('AC-009 • success alone cannot remove an update, only a fresh read of the original UUID can', () => {
    const waiting = send(true);
    assert.ok(!JSON.stringify(waiting).includes(target.password));
    const retained = decision.receipt(waiting, waiting.intentId, 'success', sentAt + 11);
    assert.equal(retained.phase, 'unknown');
    assert.equal(retained.uuid, target.uuid);
    assert.equal(decision.receipt(retained, waiting.intentId, 'failed', sentAt + 12).phase, 'unknown');
    const correct = { ...proof, entries: [ updated ] };
    for (const change of [
        { entries: [] }, { entries: [ { ...updated, uuid: 'not-original' } ] }, { entries: [ target ] },
        { entries: [ { ...updated, username: 'other' } ] }, { status: 'denied' }, { hash: 'other' },
        { origin: 'https://register.invalid' }, { needsCheck: true }
    ]) {
        assert.equal(decision.matches(retained, { ...correct, ...change }), false);
    }
    assert.equal(decision.matches(retained, correct), true);
    assert.equal(decision.matches(send(), { ...correct, needsCheck: true, checked: true }), true);
    assert.equal(decision.matches(item, correct), true);
});

test('AC-009 • retry requires explicit failure, resolution, no prior write, fresh matching target and new consent', () => {
    const waiting = send(true);
    const failed = decision.receipt(waiting, waiting.intentId, 'failed', sentAt + 1);
    const unknown = decision.receipt(waiting, waiting.intentId, 'unknown', sentAt + 1);
    assert.equal(failed.phase, 'failed');
    assert.equal(unknown.phase, 'unknown');
    const retry = { ...updateGrant, rev: failed.rev, intentId: 'new', resolved: true, notWritten: true };
    for (const change of [
        { resolved: false }, { notWritten: false }, { checked: false }, { confirmed: false },
        { intentId: waiting.intentId }, { rev: 1 }
    ]) {
        assertRejected(decision.authorize(failed, { ...retry, ...change }, updateProof, sentAt + 2));
    }
    assertRejected(decision.authorize(failed, retry, proof, sentAt + 2));
    assertRejected(decision.authorize(failed, { ...retry, hash: 'other' }, { ...updateProof, hash: 'other' },
        sentAt + 2));
    assertRejected(decision.authorize(failed, { ...retry, target: null, action: 'add' }, proof, sentAt + 2));
    assertRejected(decision.authorize(unknown, retry, updateProof, sentAt + 2));
    const fresh = decision.authorize(failed, retry, updateProof, sentAt + 2);
    assert.equal(fresh?.phase, 'intent');
    assert.equal(fresh.intentId, 'new');
    const second = decision.sent(fresh, sentAt + 3);
    assert.equal(decision.receipt(second, waiting.intentId, 'failed', sentAt + 4).phase, 'waiting');
    assertRejected(decision.authorize(second, retry, updateProof, sentAt + 4));
});
