'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const os = require('node:os');
const { createHost } = require('../mock.cjs');
const nacl = require('../../keepassxc-browser/background/nacl.min.js');

async function* frames(stream) {
    let bytes = Buffer.alloc(0);
    for await (const data of stream) {
        bytes = Buffer.concat([bytes, data]);
        while (bytes.length >= 4 && bytes.length >= bytes.readUInt32LE() + 4) {
            const length = bytes.readUInt32LE() + 4;
            yield JSON.parse(bytes.toString('utf8', 4, length));
            bytes = bytes.subarray(length);
        }
    }
}

// Independent client of the actual executable. Requests are length-prefixed,
// encrypted and ordered. The no-reply cases use a subsequent round trip as a barrier.
async function connect(proxy) {
    const child = spawn(proxy);
    const responses = frames(child.stdout);
    const clientID = randomBytes(24).toString('base64');
    const key = nacl.box.keyPair();
    const publicKey = Buffer.from(key.publicKey).toString('base64');
    const next = async () => (await responses.next()).value;
    let peer;
    async function request(action, values = {}, silent = false) {
        const nonce = randomBytes(24);
        const packet = { action, nonce: nonce.toString('base64'), clientID };
        if (peer) {
            const data = Buffer.from(JSON.stringify({ action, ...values }));
            packet.message = Buffer.from(nacl.box(data, nonce, peer, key.secretKey)).toString('base64');
        } else {
            packet.publicKey = publicKey;
        }
        const body = Buffer.from(JSON.stringify(packet));
        const prefix = Buffer.alloc(4);
        prefix.writeUInt32LE(body.length);
        child.stdin.write(prefix);
        child.stdin.write(body);
        if (silent) return;
        const reply = await next();
        assert.equal(reply.action, action);
        if (reply.errorCode) return reply;
        const replyNonce = Buffer.from(reply.nonce, 'base64');
        let i = 0;
        while (i < nonce.length && nonce[i] === 255) nonce[i++] = 0;
        if (i < nonce.length) nonce[i]++;
        assert.ok(replyNonce.equals(nonce));
        if (!peer) return reply;
        const plain = nacl.box.open(Buffer.from(reply.message, 'base64'), replyNonce, peer, key.secretKey);
        assert.ok(plain);
        const parsed = JSON.parse(Buffer.from(plain).toString());
        assert.ok(parsed.nonce === reply.nonce && parsed.success === 'true');
        return parsed;
    }
    const hello = await request('change-public-keys');
    peer = Buffer.from(hello.publicKey, 'base64');
    return { next, request, publicKey, child };
}

test('Native fixture handshake, lock broadcasts, persistent association and independent fault counts',
    { timeout: 15000 }, async t => {
        const host = await createHost(os.tmpdir());
        t.after(() => host.close());
        const first = await connect(host.proxy);
        const { hash } = await first.request('get-databasehash');
        const key = Buffer.from(nacl.box.keyPair().publicKey).toString('base64');
        const { id } = await first.request('associate', { key: first.publicKey, idKey: key });
        host.locked = true;
        assert.equal((await first.next()).action, 'database-locked');
        assert.equal((await first.request('get-databasehash')).errorCode, 1);
        host.locked = false;
        assert.equal((await first.next()).action, 'database-unlocked');
        const ended = once(first.child, 'exit');
        host.offline = true;
        await ended;
        await once(spawn(host.proxy), 'exit');
        host.offline = false;

        const { request } = await connect(host.proxy);
        assert.ok((await request('test-associate', { id, key })).hash === hash);
        const url = 'https://registration.test:8443';
        const query = { id, url, keys: [ { id, key } ] };
        assert.equal((await request('get-logins', query)).errorCode, 15);
        const random = () => randomBytes(16).toString('hex');
        const expected = [];
        for (const outcome of [ 'cancel', 'pending', 'failed', 'drop', 'success' ]) {
            host.outcome = outcome;
            const values = { id, login: random(), password: random(), url };
            const silent = outcome === 'drop' || outcome === 'pending';
            const result = await request('set-login', values, silent);
            if (!silent) assert.equal(result.error, outcome === 'failed' ? 'error' : 'success');
            if (outcome === 'drop' || outcome === 'success') expected.push(values);
            const read = await request('get-logins', query);
            assert.equal(host.entries.length, expected.length);
            assert.equal(read.entries?.length || 0, expected.length);
            assert.ok(expected.every((entry, i) => read.entries[i].login === entry.login &&
                read.entries[i].password === entry.password && read.entries[i].hash === hash &&
                read.entries[i].url === url && read.entries[i].reference === false));
        }
        assert.equal((await request('get-logins', { ...query, url: 'https://registration.test' })).errorCode, 15);
        assert.equal(host.reads, 7);
        assert.equal(host.writes, 5);
    });
