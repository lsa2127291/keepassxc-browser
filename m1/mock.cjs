'use strict';

// Test double for an isolated profile. Chrome launches only a byte forwarder.
// The fixture controls connection faults and observes requests independently
// of the extension. Pairing and synthetic entries exist in this process only.
const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const nacl = require('../keepassxc-browser/background/nacl.min.js');

const base64 = bytes => Buffer.from(bytes).toString('base64');
const decode = string => Buffer.from(string, 'base64');
const version = '2.8.0';

function respond(socket, object) {
    const body = Buffer.from(JSON.stringify(object));
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32LE(body.length);
    socket.write(Buffer.concat([ prefix, body ]));
}

function readRequests(socket, handle) {
    let pending = Buffer.alloc(0);
    socket.on('data', bytes => {
        try {
            pending = Buffer.concat([ pending, bytes ]);
            while (pending.length >= 4) {
                const size = pending.readUInt32LE();
                if (size > 4 * 1024 * 1024) return socket.destroy();
                if (pending.length < size + 4) return;
                const packet = JSON.parse(pending.toString('utf8', 4, 4 + size));
                pending = pending.subarray(4 + size);
                handle(packet);
            }
        } catch {
            socket.destroy();
        }
    });
}

async function createHost(tmpDir) {
    // macOS limits Unix socket paths to 103 bytes. Never expose the socket
    // or proxy outside its own mkdtemp-created mode-0700 directory.
    const root = Buffer.byteLength(path.resolve(tmpDir)) < 88 ? path.resolve(tmpDir) : '/tmp';
    const dir = await fs.mkdtemp(path.join(root, 'm1-'));
    const address = path.join(dir, 's');
    const proxy = path.join(dir, 'proxy');
    const sockets = new Set();
    const keys = new Set();
    const hash = randomBytes(32).toString('hex');
    const id = 'M1-Test';
    let locked = false;
    let offline = false;
    const host = {
        proxy, entries: [], outcome: 'success', reads: 0, writes: 0,
        // Independent counters at the decrypted protocol boundary. No request
        // body is retained. Tests may hold or narrow only fresh origin reads.
        checks: 0, unlocks: 0, reviews: 0, updates: 0, additions: 0, review: null,
        get hash() {
            return hash;
        },
        get locked() {
            return locked;
        },
        set locked(value) {
            if (locked === value) return;
            locked = value;
            for (const socket of sockets) {
                respond(socket, { action: locked ? 'database-locked' : 'database-unlocked' });
            }
        },
        get offline() {
            return offline;
        },
        set offline(value) {
            offline = value;
            if (offline) {
                for (const socket of sockets) socket.destroy();
            }
        },
        get connections() {
            return sockets.size;
        },
        async close() {
            host.offline = true;
            if (server.listening) await new Promise(resolve => server.close(resolve));
            keys.clear();
            host.review = null;
            host.entries.length = 0;
            await fs.rm(dir, { recursive: true, force: true });
        }
    };

    const server = net.createServer(socket => {
        socket.on('error', () => socket.destroy());
        if (offline) return socket.destroy();
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        let session;
        readRequests(socket, packet => {
            const { action, clientID } = packet;
            const nonce = decode(packet.nonce);
            if (nonce.length !== nacl.box.nonceLength) return socket.destroy();
            const next = Buffer.from(nonce);
            for (let i = 0; i < next.length; i++) {
                next[i] += 1;
                if (next[i]) break;
            }
            const header = { action, nonce: base64(next), version, success: 'true' };
            if (action === 'change-public-keys') {
                const client = decode(packet.publicKey);
                if (!clientID || client.length !== nacl.box.publicKeyLength) return socket.destroy();
                session = { clientID, client, pair: nacl.box.keyPair(), paired: false };
                return respond(socket, { ...header, publicKey: base64(session.pair.publicKey) });
            }
            if (!session || session.clientID !== clientID) return socket.destroy();
            const { client, pair } = session;
            const bytes = nacl.box.open(decode(packet.message), nonce, client, pair.secretKey);
            if (!bytes) return socket.destroy();
            const body = JSON.parse(Buffer.from(bytes).toString('utf8'));
            if (action !== body.action) return socket.destroy();
            const reply = (data = {}) => {
                const json = JSON.stringify({ ...header, hash, id, ...data });
                const message = nacl.box(Buffer.from(json), next, client, pair.secretKey);
                respond(socket, { ...header, message: base64(message) });
            };
            const fail = errorCode => respond(socket, { action, error: 'Test host', errorCode });

            if (action === 'get-databasehash') {
                host.checks++;
                if (packet.triggerUnlock === 'true') host.unlocks++;
            }
            if (action === 'get-logins') host.reads++;
            if (action === 'set-login') {
                host.writes++; // Count even denied and unacknowledged deliveries.
                if (body.uuid) host.updates++;
                else host.additions++;
            }
            if (locked) return fail(1);
            if (action === 'get-databasehash') {
                // A modal update may stall a subsequent database probe too.
                if (host.modal && host.updates) {
                    host.blockedChecks = (host.blockedChecks || 0) + 1;
                    return host.modal.then(() => {
                        if (!socket.destroyed) reply();
                    });
                }
                return reply();
            }
            if (action === 'associate') {
                if (body.key !== base64(client) || !body.idKey) return fail(8);
                keys.add(body.idKey);
                session.paired = true;
                return reply();
            }
            if (action === 'test-associate') {
                session.paired = body.id === id && keys.has(body.key);
                return session.paired ? reply() : fail(10);
            }
            if (!session.paired) return fail(8);
            if (action === 'lock-database') {
                reply();
                host.locked = true;
                return;
            }
            if (body.id !== id) return fail(8);
            if (action === 'get-logins') {
                if (!body.keys?.some(k => k.id === id && keys.has(k.key))) return fail(19);
                const origin = new URL(body.url).origin;
                const entries = host.entries.filter(entry => entry.url === origin);
                const finish = result => {
                    if (socket.destroyed) return;
                    if (result === null) return fail(19);
                    return result.length ? reply({ entries: result, count: String(result.length) }) : fail(15);
                };
                if (body.url === origin && body.submitUrl === origin && body.keys.length === 1) {
                    host.reviews++;
                    if (host.review) {
                        return Promise.resolve(host.review(structuredClone(entries))).then(finish)
                            .catch(() => socket.destroy());
                    }
                }
                return finish(entries);
            }
            if (action === 'set-login') {
                const { login, password, url, uuid } = body;
                const { outcome } = host;
                if (outcome === 'pending') return;
                if (outcome === 'cancel') return reply({ error: 'success' });
                if (![ 'success', 'drop' ].includes(outcome)) return reply({ error: 'error' });
                const old = uuid && host.entries.find(entry => entry.uuid === uuid);
                if (uuid && !old) return reply({ error: 'error' });
                if (old) {
                    Object.assign(old, { login, password, url });
                } else {
                    host.entries.push({ uuid: randomBytes(16).toString('hex'), name: 'Fixture',
                        login, password, url, hash, reference: false, expired: 'false', stringFields: [] });
                }
                if (outcome !== 'drop') reply({ error: 'success' });
                return;
            }
            fail(12);
        });
    });

    try {
        await fs.writeFile(proxy, `#!${process.execPath}
const socket = require('node:net').connect(${JSON.stringify(address)});
for (const stream of [socket, process.stdin, process.stdout]) {
    stream.on('error', () => process.exit(1));
}
socket.on('close', () => process.exit(0));
process.stdin.pipe(socket).pipe(process.stdout);
`, { flag: 'wx', mode: 0o700 });
        server.listen(address);
        await once(server, 'listening');
        return host;
    } catch (error) {
        await host.close();
        throw error;
    }
}

module.exports = { createHost };
