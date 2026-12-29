'use strict';

// A local, separately trusted pairing / actual-fill verifier can sign a
// short-lived challenge. The updater has the public key only. There is no
// "mark healthy" CLI or transmission of either field or its hash.
const { createPublicKey, randomUUID, verify } = require('node:crypto');
const { check, sha256 } = require('../../m3/release/archive.cjs');
const { encode } = require('../../m3/release/contract.cjs');
const { id } = require('../../m1/identity.json');
const activity = require('./activity.cjs');
const health = require('./health.cjs');
const releases = require('./releases.cjs');
const { stable } = require('./switch.cjs');

function publicKey(encoded) {
    check(typeof encoded === 'string' && encoded.length < 128, 'witness-key');
    const key = createPublicKey({ key: Buffer.from(encoded, 'base64'), format: 'der', type: 'spki' });
    check(key.asymmetricKeyType === 'ed25519' &&
        key.export({ format: 'der', type: 'spki' }).toString('base64') === encoded, 'witness-key');
    return key;
}

function binding(state, pid) {
    const snapshot = activity.scan(state);
    health.observe(state, snapshot);
    const users = snapshot.users.filter(user => user.eligible && (pid === undefined || user.pid === pid));
    check(!state.intent && !state.rollback && users.length === 1 && !snapshot.unknown, 'browser');
    const run = state.runs.find(run => run.key === users[0].key);
    check(run?.ready && state.current, 'receipt');
    return { key: run.key, generation: state.generation, current: state.current, desktop: run.desktop, at: snapshot.at };
}

function complete(state, proof, pid) {
    check(state.generation === proof.generation && state.current?.serial === proof.current.serial, 'activation');
    releases.checkTree(stable(state), releases.existing(state, state.current).files);
    const snapshot = activity.scan(state);
    health.observe(state, snapshot);
    check(snapshot.users.some(user => user.key === proof.key && user.eligible &&
        (pid === undefined || pid === user.pid)), 'restart');
    health.verified(state, proof.key, snapshot);
    health.instructions(state);
    return health.summary(state);
}

function challenge(state) {
    publicKey(state.witnessKey);
    const context = binding(state);
    check(context.desktop === 'ok', 'desktop');
    const { key, generation, current, at } = context;
    const message = {
        format: 'm4-local-fill/v1', extensionId: id, serial: current.serial, version: current.version,
        archiveSha256: current.archiveSha256, launch: sha256(generation + '/' + key), nonce: randomUUID()
    };
    state.ticket = { key, generation, current, at, message };
    return message;
}

function attest(state, bytes) {
    const { ticket } = state;
    const proof = JSON.parse(bytes);
    const elapsed = ticket && activity.steady() - ticket.at;
    check(ticket && elapsed >= 0 && elapsed < 120000 && Object.keys(proof).length === 2 &&
        ticket.message.nonce === proof.nonce && typeof proof.signature === 'string', 'expired-witness');
    const signature = Buffer.from(proof.signature, 'base64');
    check(signature.length === 64 && signature.toString('base64') === proof.signature &&
        verify(null, encode({ ...ticket.message, paired: true, filled: true }), publicKey(state.witnessKey), signature),
        'witness');
    check(state.runs.some(run => run.key === ticket.key && run.desktop === 'ok'), 'desktop');
    return complete(state, ticket);
}

module.exports = { publicKey, challenge, attest, binding, complete };
