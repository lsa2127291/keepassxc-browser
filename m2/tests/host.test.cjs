'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const bg = join(__dirname, '../../keepassxc-browser/background');
const nacl = require(join(bg, 'nacl.min.js'));
nacl.util = require(join(bg, 'nacl-util.min.js'));
const source = [ '../common/global', 'pendingHost' ].map(file => readFileSync(join(bg, file + '.js'), 'utf8')).join('\n');
const origin = 'https://accounts.kpxc.test:9443';
const hash = 'a'.repeat(64);
const id = 'test association';
const old = { login: crypto.randomUUID(), password: crypto.randomUUID(), uuid: crypto.randomUUID(),
    name: 'test name', group: 'test group' };
const exact = { ...old, url: origin + '/login', hash, reference: false };
const item = { phase: 'intent', username: old.login, password: crypto.randomUUID(), origin, hash, uuid: old.uuid };
const kpActions = { GET_DATABASE_HASH: 'database', TEST_ASSOCIATE: 'pair', GET_LOGINS: 'read', SET_LOGIN: 'write' };

// Metadata and attribution matrix with an independent, deterministic boundary.
// Encrypted framing and actual native message dispatch are covered in M1.
function fixture() {
    const f = { entries: [ exact ], writes: 0, receipt: {}, unlocks: 0, changes: 0 };
    const keepass = {
        keyRing: { [hash]: { id, key: crypto.randomUUID() } },
        isConnected: true, isKeePassXCAvailable: true, isDatabaseClosed: false, clientID: 'id',
        serverPublicKey: {}, databaseHash: hash
    };
    function reply({ nonce, action }, fields) {
        const value = { nonce: nonce + 'x', id, hash, success: 'true', ...fields };
        return { nonce: value.nonce, action, message: nacl.util.decodeUTF8(JSON.stringify(value)) };
    }
    const keepassClient = {
        getNonce: () => crypto.randomUUID(), incrementedNonce: nonce => nonce + 'x',
        nativePort: {}, needsNewPort: () => false, awaitingUnlock: () => false, awaitingLock: () => f.locking,
        buildRequest: (action, message, nonce, _client, unlock) => ({ action, message, nonce, unlock }),
        encrypt: body => body, decrypt: message => message,
        async sendNativeMessage(request) {
            if (request.unlock) f.unlocks++;
            if (request.action === 'read') {
                if (f.error) return { action: 'read', errorCode: f.error, error: 'denied' };
                return reply(request, { entries: f.entries, count: f.entries.length });
            }
            return reply(request, {});
        },
        postNow(request, timeout, valid) {
            if (!valid()) throw new Error('not authorized');
            f.writes++;
            f.correct = request.message.uuid === item.uuid && request.message.id === id &&
                request.message.password === item.password && !JSON.stringify(request).includes(old.password);
            return Promise.resolve(reply(request, { error: 'success', ...f.receipt }));
        }
    };
    f.api = vm.runInNewContext(source + '\n;pendingHost', { crypto, URL, nacl, keepassClient, keepass, kpActions,
        kpErrors: { DATABASE_NOT_OPENED: 1 }, page: { settings: { connectionMethod: 'native' }, clearAllLogins() {} },
        ConnectionMethod: { NATIVE_MESSAGING: 'native' } });
    f.api.onChange(() => f.changes++);
    f.read = () => f.api.query(origin);
    f.post = (proof, review, record = item) => f.api.send(proof, record, item.uuid, () => true, review);
    f.keepass = keepass;
    return f;
}

test('AC-028/030 • known conflicts and malformed identifiers never become a manually approvable 2.8.0 match', async () => {
    const f = fixture();
    for (const patch of [ { url: 'https://accounts.kpxc.test' }, { url: 'http://accounts.kpxc.test:9443' },
        { url: 'blob:' + origin + '/opaque' }, { url: 'https://name@accounts.kpxc.test:9443' },
        { hash: 'foreign' }, { databaseHash: 'foreign' }, { reference: true }, { isReference: true },
        { passwordReference: true }, { usernameReference: true }, { expired: true }, { readOnly: true },
        { writable: false }, { password: '{other}{ref:p@i:0}' }, { login: '{REF:U@I:0}' },
        { uuid: 'invalid' }, { uuid: '0'.repeat(32) } ]) {
        f.entries = [ { ...old, ...patch } ];
        const denied = await f.read();
        assert.equal(denied.status, 'uncertain');
        assert.throws(() => f.post(denied, { desktopChecked: true, databaseChecked: true }));
    }
    f.entries = [ old, { ...old, uuid: old.uuid.toUpperCase().replaceAll('-', '') } ];
    assert.equal((await f.read()).status, 'uncertain');
    assert.equal(f.writes, 0);
    assert.equal(f.unlocks, 0);
});

test('AC-028/030 • changing a visible field or revision invalidates a choice; mixed metadata is checked per UUID', async () => {
    const f = fixture();
    const proof = await f.read();
    const review = { version: proof.details[0].version };
    assert.ok(!proof.needsCheck && !proof.multiple);
    assert.ok(!JSON.stringify(proof.details).includes(old.password));
    assert.equal((await f.read()).details[0].version === review.version, true);
    for (const patch of [ { url: origin + '/other' }, { group: 'different' }, { name: 'new' },
        { revision: 123 }, { lastModified: 456 }, { version: 'other' }, { password: crypto.randomUUID() },
        { login: crypto.randomUUID() } ]) {
        f.entries = [ { ...exact, ...patch } ];
        const fresh = await f.read();
        assert.ok(fresh.details[0].version !== review.version);
        assert.throws(() => f.post(fresh, review));
    }
    f.entries = [ exact, { ...old, uuid: crypto.randomUUID() } ];
    const mixed = await f.read();
    assert.ok(mixed.needsCheck && !mixed.details[0].incomplete && mixed.details[1].incomplete);
    assert.equal(await f.post(mixed, review), 'success');
    assert.equal(f.correct, true);
    assert.equal(f.writes, 1);
});

test('AC-029/030 • in-progress lock and fresh locked reply mask existing grants; foreign receipt stays uncertain', async () => {
    const f = fixture();
    const proof = await f.read();
    const review = { version: proof.details[0].version };
    f.receipt.id = 'another association';
    assert.equal(await f.post(proof, review), 'unknown');
    f.locking = true;
    assert.equal((await f.read()).status, 'locked');
    assert.throws(() => f.post(proof, review));
    f.locking = false;
    f.error = 1;
    assert.equal((await f.read()).status, 'locked');
    assert.equal(f.changes, 1);
    assert.equal(f.api.isCurrent(proof), false);
    assert.equal(f.writes, 1);
});
