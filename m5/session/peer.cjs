'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { nativeManifest, host } = require('../../m1/identity.cjs');
const { wait } = require('../../m1/browser.cjs');
const { write } = require('../../m4/engine/store.cjs');
const { check, need, preflight } = require('./safety.cjs');

// A test-only native port for Windows, where an actual native host would
// require a registry change. Installed only *after* disconnected checks.
// The protocol client, pendingHost, session, UI and all clocks stay intact.
// This fixture answers only association and empty-store reads. It counts
// every attempted write and does not retain or decrypt a write request.
function memoryPeer(name) {
    const id = 'M5-Test';
    const hash = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');
    const { encodeBase64, decodeBase64, encodeUTF8, decodeUTF8 } = nacl.util;
    const counts = { reads: 0, writes: 0, errors: 0 };
    let key, current;
    function port(target) {
        if (target !== name) throw Error('Unknown host');
        let client, clientID, pair, paired, receive, disconnect;
        const emit = data => queueMicrotask(() => { if (current === api) receive(data); });
        const api = {
            onMessage: { addListener(fn) { receive = fn; } },
            onDisconnect: { addListener(fn) { disconnect = fn; } },
            disconnect() { if (current === api) current = undefined; },
            postMessage(packet) {
                if (packet.action === 'set-login') {
                    counts.writes++;
                    throw Error('Read-only test endpoint');
                }
                try {
                    const { action } = packet;
                    const nonce = decodeBase64(packet.nonce);
                    const next = nonce.slice();
                    for (let i = 0; i < next.length; i++) if (++next[i] & 255) break;
                    const header = { action, nonce: encodeBase64(next), version: '2.8.0', success: 'true' };
                    if (action === 'change-public-keys') {
                        pair = nacl.box.keyPair();
                        client = decodeBase64(packet.publicKey);
                        clientID = packet.clientID;
                        return emit({ ...header, publicKey: encodeBase64(pair.publicKey) });
                    }
                    const body = JSON.parse(encodeUTF8(nacl.box.open(decodeBase64(packet.message), nonce, client, pair.secretKey)));
                    if (action !== body.action || packet.clientID !== clientID) throw Error('Unexpected request');
                    const reply = () => {
                        const bytes = decodeUTF8(JSON.stringify({ ...header, hash, id }));
                        emit({ ...header, message: encodeBase64(nacl.box(bytes, next, client, pair.secretKey)) });
                    };
                    const fail = errorCode => emit({ action, error: 'Test host', errorCode });
                    if (action === 'get-databasehash') return reply();
                    if (action === 'associate' && body.key === encodeBase64(client) && body.idKey) {
                        key = body.idKey;
                        paired = true;
                        return reply();
                    }
                    if (action === 'test-associate') {
                        paired = !!key && body.key === key && body.id === id;
                        return paired ? reply() : fail(10);
                    }
                    if (action === 'get-logins' && paired && body.id === id &&
                        body.keys?.some(k => k.id === id && k.key === key)) {
                        counts.reads++;
                        return fail(15);
                    }
                    return fail(8);
                } catch {
                    counts.errors++;
                    queueMicrotask(() => disconnect());
                }
            }
        };
        current = api;
        return api;
    }
    browser.runtime.connectNative = port;
    globalThis.m5Peer = () => browser.runtime.connectNative === port ? { ...counts } : null;
    return Boolean(globalThis.m5Peer());
}

async function reconnect(c) {
    c.step = 'start-test-peer';
    need(c.input.mode !== 'offline' && !c.peer, 'mock-not-requested');
    const native = process.platform === 'darwin' && !c.input.portable &&
        Buffer.byteLength(c.lab.dir) < 88 && !/\s/.test(process.execPath);
    if (native) {
        // M1 falls back to /tmp for long socket paths. Never allow that here.
        preflight(c.input);
        const folder = path.join(c.lab.profile, 'NativeMessagingHosts');
        fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
        need(fs.lstatSync(folder).isDirectory() && fs.realpathSync.native(folder) === folder &&
            !fs.readdirSync(folder).length, 'unexpected-profile-host');
        c.peer = await require('../../m1/mock.cjs').createHost(c.lab.dir);
        write(path.join(folder, host + '.json'), JSON.stringify(nativeManifest(c.peer.proxy)));
    } else {
        need(await c.eval(memoryPeer, host), 'test-port-unavailable');
    }
    c.step = 'reconnect-test-peer';
    need(await c.eval(() => keepass.reconnect()), 'test-peer-reconnect');
    if (native) need(c.peer.connections === 1, 'test-peer-owner');
    check(await c.eval(() => keepass.associate(null)) === 2, 'test-peer-association');
    await wait(() => c.eval(async () => (await pendingHost.status()).status === 'ready'));
    c.report('TEST_PEER', { transport: native ? 'm1-native-mock' : 'in-memory-port', desktopTested: false });
}
async function counters(c) {
    const stats = c.peer ? { reads: c.peer.reads, writes: c.peer.writes, errors: 0 } :
        await c.eval(() => globalThis.m5Peer?.());
    need(stats && stats.reads > 0, 'missing-mock-read');
    check(stats.writes === 0 && stats.errors === 0, 'unexpected-write-or-protocol-error');
    return stats;
}

module.exports = { reconnect, counters };
