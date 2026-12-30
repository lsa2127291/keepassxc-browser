'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const bg = path.resolve(__dirname, '../../keepassxc-browser/background');
const nacl = require(path.join(bg, 'nacl.min.js'));
const util = require(path.join(bg, 'nacl-util.min.js'));
nacl.util = util;

const origin = 'https://register.test:9443';
const hash = 'a'.repeat(64);
const name = 'test-pair';
const key = crypto.randomUUID();
const item = { origin, username: crypto.randomUUID(), password: crypto.randomUUID() };
const visible = { login: item.username, password: item.password, uuid: 'a'.repeat(32) };
const exact = { ...visible, url: origin, hash, reference: false };
const source = [ '../common/global.js', 'client.js', 'keepass.js', 'pendingHost.js' ]
    .map(file => readFileSync(path.join(bg, file), 'utf8')).join('\n');

// Independent protocol endpoint. Capture routing/counts and assertion outcomes
// only. Neither an assertion failure nor a timeout should print a secret.
async function fixture() {
    const calls = [];
    const host = nacl.box.keyPair();
    let sealed = true;
    const timers = new Map();
    let sequence = 0;
    const peer = {
        calls,
        lookups: () => calls.filter(action => action === 'get-logins').length,
        writes: () => calls.filter(action => action === 'set-login').length,
        protocolsOK: () => sealed,
        logins: ({ reply }) => reply({ count: 1, entries: [ exact ] }),
        save: ({ reply }) => reply({ error: 'success' }),
        db: hash,
        pair: name,
        ports: [],
        timers,
        logLeaks: 0
    };
    const log = (...args) => {
        const value = JSON.stringify(args);
        if ([ item.username, item.password, key ].some(secret => value.includes(secret))) {
            peer.logLeaks++;
        }
    };
    const runtime = {
        connectNative(hostName) {
            sealed &&= hostName === 'org.keepassxc.registration_m1';
            let clientPublicKey;
            const port = {
                onMessage: { addListener(callback) { port.deliver = callback; } },
                onDisconnect: { addListener(callback) { port.lost = callback; } },
                disconnect() {},
                postMessage(request) {
                    const { action } = request;
                    calls.push(action);
                    const next = util.decodeBase64(request.nonce);
                    for (let i = 0; i < next.length; i++) {
                        next[i] += 1;
                        if (next[i] !== 0) break;
                    }
                    const nonce = util.encodeBase64(next);
                    const base = { nonce, success: 'true', version: '2.8.0' };
                    if (action === 'change-public-keys') {
                        clientPublicKey = util.decodeBase64(request.publicKey);
                        port.deliver({ action, ...base, publicKey: util.encodeBase64(host.publicKey) });
                        return;
                    }
                    const incoming = nacl.box.open(util.decodeBase64(request.message),
                        util.decodeBase64(request.nonce), clientPublicKey, host.secretKey);
                    const body = JSON.parse(util.encodeUTF8(incoming));
                    sealed &&= body.action === action && !('password' in request) && !('url' in request);
                    const event = {
                        body,
                        reply(fields, outer = {}) {
                            const response = { ...base, id: peer.pair, hash: peer.db, ...fields };
                            const message = util.encodeBase64(nacl.box(util.decodeUTF8(JSON.stringify(response)),
                                next, clientPublicKey, host.secretKey));
                            port.deliver({ action, nonce, message, ...outer });
                        },
                        error(code) { port.deliver({ action, errorCode: String(code), error: 'test' }); }
                    };
                    if (request.triggerUnlock === 'true') peer.unlocks = (peer.unlocks || 0) + 1;
                    if (peer.pause === action) {
                        peer.pause = null;
                        peer.delayed = event;
                        return;
                    }
                    if (peer.locked) event.error(1);
                    else if (action === 'get-logins') peer.logins(event);
                    else if (action === 'set-login') peer.save(event);
                    else if (action === 'test-associate' && peer.unpaired) event.error(8);
                    else event.reply({});
                }
            };
            peer.ports.push(port);
            return port;
        }
    };
    const page = {
        settings: { connectionMethod: 'native' }, clearAllLogins() {},
        currentRequest: { entries: [ { ...visible, uuid: 'stale' } ] },
        // Reaching the old cache in a pending query would break this fixture.
        retrieveCredentials() { throw new Error('unexpected tab cache'); }
    };
    const keyRing = { [hash]: { id: name, key }, 'b': { id: name, key: crypto.randomUUID() } };
    const env = vm.createContext({
        crypto, URL, nacl, console: { log, debug: log }, page,
        setTimeout(callback, time) {
            timers.set(++sequence, { callback, time });
            return sequence;
        },
        clearTimeout(id) { timers.delete(id); },
        browser: {
            runtime, i18n: { getMessage: key => key }, tabs: { query: async () => [] },
            storage: { local: { get: async () => ({ keyRing }), set: log } }
        },
        tabs: { tabList: [], updateTabValues() {} },
        ConnectionMethod: { NATIVE_MESSAGING: 'native', WEBSOCKET: 'ws' },
        browserAction: { showDefault() {} },
        logDebug(...args) {
            peer.debugMessages = (peer.debugMessages || 0) + 1;
            log(...args);
        }
    });
    // The normal extension stores its pairing key, never the pending input.
    env.browser.storage.local.set = value => log({ ...value, keyRing: undefined });
    Object.assign(peer, vm.runInContext(source + '\n;({ api:pendingHost, client:keepassClient, keepass, runtime:browser.runtime, page, pending:messageBuffer })', env));
    await peer.keepass.reconnect();
    return peer;
}

test('AC-006 fresh associated origin, not the active tab cache; normal fill still returns an array', async () => {
    const peer = await fixture();
    let scoped;
    peer.logins = ({ body, reply }) => {
        scoped = body.id === name && body.url === origin && body.submitUrl === origin &&
            body.keys.length === 1 && body.keys[0].id === name && body.keys[0].key === key;
        reply({ count: 1, entries: [ { ...exact, totp: 'unused', stringFields: [ 'unused' ] } ] });
    };
    const result = await peer.api.query(origin);
    assert.equal(result.status, 'ready');
    assert.equal(peer.lookups(), 1);
    assert.equal(scoped, true);
    assert.equal(result.origin === origin && result.hash === hash && result.name === name, true);
    assert.equal(result.visible && !result.needsCheck, true);
    assert.equal(result.entries[0].uuid === visible.uuid, true);
    assert.deepEqual(Object.keys(result.entries[0]).sort(), [ 'password', 'username', 'uuid' ]);
    const normal = await peer.keepass.retrieveCredentials(null, [ origin ]);
    assert.ok(Array.isArray(normal) && normal.length === 1 && normal[0].login === item.username);
    peer.logins = e => e.error(15);
    assert.equal((await peer.keepass.retrieveCredentials(null, [ origin ])).length, 0);
    assert.equal(peer.lookups(), 3);
    assert.equal(peer.protocolsOK(), true);
    assert.equal(peer.logLeaks, 0);
});

test('AC-006 errors, an explicit access denial and filtered results remain distinct; manual unlock only', async () => {
    const peer = await fixture();
    for (const [ code, expected ] of [ [ 15, 'ready' ], [ 6, 'denied' ], [ 19, 'denied' ],
        [ 1, 'locked' ], [ 5, 'disconnected' ], [ 8, 'unpaired' ], [ 13, 'uncertain' ] ]) {
        peer.logins = e => e.error(code);
        const proof = await peer.api.query(origin);
        assert.equal(proof.status, expected);
        assert.equal(code === 15 ? proof.visible === false && proof.entries.length === 0 : !('entries' in proof), true);
    }
    peer.logins = e => e.reply({ count: 0, entries: [] });
    assert.equal((await peer.api.query(origin)).status, 'denied');
    peer.unpaired = true;
    assert.equal((await peer.api.status()).status, 'unpaired');
    peer.locked = true;
    assert.equal((await peer.api.status()).status, 'locked');
    assert.equal(peer.unlocks || 0, 0);
    assert.equal((await peer.api.status({ unlock: true })).status, 'locked');
    assert.equal(peer.unlocks, 1);
    peer.runtime.lastError = { message: 'Access to the specified native messaging host is forbidden.' };
    peer.ports[0].lost();
    assert.equal((await peer.api.status()).status, 'denied');
    peer.runtime.lastError = null;
    peer.locked = peer.unpaired = false;
    assert.equal((await peer.api.status({ reconnect: true })).status, 'ready');
    assert.equal(peer.ports.length, 2);
    peer.ports[1].lost();
    assert.equal((await peer.api.status()).status, 'disconnected');
    assert.equal(peer.writes(), 0);
});

test('AC-007 mismatched port, foreign database, reference, duplicate UUID and malformed replies cannot prove a match', async () => {
    const peer = await fixture();
    const reference = '{REF:P@I:' + crypto.randomUUID().replaceAll('-', '') + '}';
    for (const patch of [ { url: 'https://register.test' }, { url: 'http://register.test:9443' },
        { hash: 'b' }, { reference: true }, { password: reference }, { uuid: '' }, { login: null } ]) {
        peer.logins = e => e.reply({ count: 1, entries: [ { ...exact, ...patch } ] });
        assert.equal((await peer.api.query(origin)).status, 'uncertain');
    }
    for (const patch of [ { id: 'other' }, { hash: 'b' }, { success: 'false' },
        { count: 2 }, { nonce: 'wrong' }, { count: 2, entries: [ exact, exact ] } ]) {
        peer.logins = e => e.reply({ count: 1, entries: [ exact ], ...patch });
        assert.equal((await peer.api.query(origin)).status, 'uncertain');
    }
    peer.logins = e => e.reply({ count: 1, entries: [ visible ] });
    const actualFormat = await peer.api.query(origin);
    assert.equal(actualFormat.status, 'ready');
    assert.equal(actualFormat.needsCheck, true);
    assert.throws(() => peer.api.send(actualFormat, item, visible.uuid));
    assert.equal((await peer.api.query(origin + '/?ignored')).status, 'uncertain');
    peer.logins = e => { peer.db = 'b'; e.error(15); };
    assert.equal((await peer.api.query(origin)).status, 'uncertain');
    assert.equal(peer.writes(), 0);
});

test('AC-007 two concurrent lookups serialize untagged errors, then restore independent exact lookup', async () => {
    const peer = await fixture();
    const events = [];
    peer.logins = e => events.push(e);
    const first = peer.api.query(origin);
    const second = peer.api.query(origin);
    await new Promise(setImmediate);
    assert.equal(events.length, 1);
    events[0].error(15);
    await new Promise(setImmediate);
    assert.equal(events.length, 2);
    events[1].reply({ count: 1, entries: [ exact ] });
    assert.equal((await first).visible, false);
    assert.equal((await second).visible, true);
    assert.equal(peer.pending.size, 0);
    assert.equal(peer.timers.size, 0);
});

test('AC-007 timeout quarantines late replies until reconnection; a stale port cannot signal or resolve new reads', async () => {
    const peer = await fixture();
    const events = [];
    peer.logins = e => events.push(e);
    const before = peer.api.query(origin);
    await new Promise(setImmediate);
    const timer = Array.from(peer.timers.values()).find(t => t.time === 30000);
    timer.callback();
    assert.equal((await before).status, 'disconnected');
    assert.equal((await peer.api.query(origin)).status, 'disconnected');
    assert.equal(peer.lookups(), 1);
    assert.equal((await peer.api.status({ reconnect: true })).status, 'ready');
    const after = peer.api.query(origin);
    await new Promise(setImmediate);
    peer.ports[0].deliver({ action: 'database-locked' });
    events[0].error(15);
    assert.equal(peer.pending.size, 1);
    events[1].reply({ count: 1, entries: [ exact ] });
    assert.equal((await after).visible, true);
    assert.equal(peer.pending.size, 0);
});

test('AC-006/016 extended unlock waits on both paths; early or late unlock broadcast restores one clean channel', async () => {
    for (const kind of [ 'normal', 'panel' ]) {
        for (const expired of [ false, true ]) {
            const peer = await fixture();
            const old = await peer.api.status();
            peer.pause = 'get-databasehash';
            const pending = kind === 'normal'
                ? peer.keepass.testAssociation(null, [ true, true ])
                : peer.api.status({ unlock: true });
            await new Promise(setImmediate);
            assert.equal(peer.unlocks, 1);
            const [ timer ] = peer.timers.values();
            assert.ok(timer.time > 5000, kind);
            assert.equal((await peer.api.query(origin)).status, 'locked');
            assert.equal(peer.lookups(), 0);
            if (expired) {
                timer.callback();
                await pending;
                assert.equal((await peer.api.status({ reconnect: false })).status, 'disconnected');
                assert.equal(peer.ports.length, 1);
            }
            const views = [];
            const unsubscribe = peer.api.onChange(() => views.push(peer.api.status({ reconnect: false })));
            peer.ports[0].deliver({ action: 'database-unlocked' });
            await pending;
            await new Promise(setImmediate);
            unsubscribe();
            assert.equal((await views.at(-1)).status, 'ready');
            assert.equal(peer.ports.length, 2);
            peer.delayed.error(1);
            assert.equal(peer.api.isCurrent(old), false);
            assert.equal((await peer.keepass.retrieveCredentials(null, [ origin ])).length, 1);
            assert.equal((await peer.api.query(origin)).status, 'ready');
            assert.equal(peer.writes(), 0);
            assert.equal(peer.unlocks, 1);
            assert.equal(peer.timers.size, 0);
        }
    }
});

test('AC-006/016 status timeout stays isolated until a manual recheck or desktop unlock, never polling on its own', async () => {
    for (const action of [ 'get-databasehash', 'test-associate' ]) {
        const peer = await fixture();
        peer.pause = action;
        const pending = peer.keepass.testAssociation(null, [ true ]);
        await new Promise(setImmediate);
        const [ timer ] = peer.timers.values();
        assert.ok(timer.time > 500);
        timer.callback();
        assert.equal(await pending, false);
        assert.equal((await peer.api.status({ reconnect: false })).status, 'disconnected');
        assert.equal(peer.ports.length, 1);
        if (action === 'get-databasehash') {
            peer.ports[0].deliver({ action: 'database-unlocked' });
        }
        const results = await Promise.all([ peer.api.status({ reconnect: true }), peer.api.status({ reconnect: true }) ]);
        assert.ok(results.every(x => x.status === 'ready'));
        peer.delayed.error(1);
        assert.equal(peer.ports.length, 2);
        assert.equal(peer.writes(), 0);
        assert.equal(peer.unlocks || 0, 0);
    }
});

test('AC-006/007 a fresh authenticated association repairs missed switch and unlock broadcasts, never validating old proofs', async () => {
    const peer = await fixture();
    const old = await peer.api.query(origin);
    peer.db = 'b';
    const switched = await peer.api.status({ reconnect: true });
    assert.equal(switched.status, 'ready');
    assert.equal(switched.hash, 'b');
    assert.equal(peer.keepass.databaseHash, 'b');
    assert.equal(peer.api.isCurrent(old), false);
    assert.throws(() => peer.api.send(old, item));
    peer.keepass.isDatabaseClosed = true;
    peer.keepass.databaseHash = '';
    peer.keepass.associated.value = false;
    peer.logins = e => e.reply({ count: 1, entries: [ { ...exact, hash: peer.db } ] });
    const unlocked = await peer.api.query(origin);
    assert.equal(unlocked.status, 'ready');
    assert.equal(peer.api.isCurrent(switched), false);
    assert.equal(peer.keepass.isDatabaseClosed, false);
    assert.ok(peer.keepass.isAssociated());
    assert.equal((await peer.keepass.retrieveCredentials(null, [ origin ])).length, 1);
    peer.db = hash;
    peer.unpaired = true;
    assert.equal((await peer.api.status()).status, 'unpaired');
    assert.equal(peer.api.isCurrent(unlocked), false);
    assert.ok(!peer.keepass.isAssociated());
    assert.equal(peer.ports.length, 1);
    assert.equal(peer.writes(), 0);
});

test('AC-014 synchronous last check rejects withdrawal, expiry, database and lock changes before handoff', async () => {
    const peer = await fixture();
    const proof = await peer.api.query(origin);
    assert.throws(() => peer.api.send(proof, item, null, () => false));
    assert.throws(() => peer.api.send(proof, { ...item, expiresAt: Date.now() }));
    assert.throws(() => peer.api.send(proof, { ...item, origin: 'https://other.test' }));
    assert.throws(() => peer.api.send(proof, item, 'absent'));
    peer.keepass.databaseHash = 'b';
    assert.throws(() => peer.api.send(proof, item));
    peer.keepass.databaseHash = hash;
    let changes = 0;
    const stop = peer.api.onChange(() => changes++);
    peer.ports[0].deliver({ action: 'database-locked' });
    assert.equal(changes, 1);
    assert.throws(() => peer.api.send(proof, item));
    assert.equal(peer.writes(), 0);
    stop();
});

test('AC-015 physically synchronous writes, out-of-order replies, missing attribution, and no replay after lost response', async () => {
    for (const action of [ 'get-databasehash', 'test-associate' ]) {
        for (const outcome of [ 'confirmed', 'late-read', 'lost', 'silent' ]) {
            const dialog = await fixture();
            dialog.logins = e => e.error(15);
            const target = await dialog.api.query(origin);
            let save;
            dialog.save = e => { save = e; };
            const writing = dialog.api.send(target, item);
            dialog.pause = action;
            const reading = dialog.api.status();
            await new Promise(setImmediate);
            const fire = ms => {
                const pending = [...dialog.timers].filter(([, t]) => t.time === ms);
                assert.equal(pending.length, 1);
                const [[ id, timer ]] = pending;
                dialog.timers.delete(id);
                timer.callback();
            };
            fire(5000);
            assert.equal(dialog.client.needsNewPort(), false);
            assert.equal(dialog.pending.size, 2);
            if (outcome === 'lost') dialog.ports[0].lost();
            else if (outcome === 'confirmed') save.reply({ error: 'success' });
            else fire(30000);
            assert.equal(await writing, outcome === 'confirmed' ? 'success' : 'unknown');
            await new Promise(setImmediate);
            if (outcome === 'silent') fire(5000);
            dialog.delayed.reply({});
            const blocked = [ 'silent', 'lost' ].includes(outcome);
            assert.equal((await reading).status, blocked ? 'disconnected' : 'ready');
            assert.equal(dialog.client.needsNewPort(), outcome === 'silent');
            assert.equal(dialog.writes(), 1);
            assert.equal(dialog.pending.size + dialog.timers.size + dialog.logLeaks, 0);
        }
    }
    const peer = await fixture();
    peer.logins = e => e.error(15);
    const proof = await peer.api.query(origin);
    const events = [];
    peer.save = e => events.push(e);
    const first = peer.api.send(proof, item);
    const second = peer.api.send(proof, { ...item, username: crypto.randomUUID() });
    assert.equal(peer.writes(), 2);
    assert.equal(events[0].body.url === origin && events[0].body.login === item.username &&
        events[0].body.password === item.password && !events[0].body.uuid, true);
    events[1].reply({ error: 'error' });
    events[0].reply({ error: 'success' });
    assert.equal(await first, 'success');
    assert.equal(await second, 'failed');
    const third = peer.api.send(proof, item);
    const fourth = peer.api.send(proof, item);
    events[2].error(6);
    assert.equal(await third, 'unknown');
    assert.equal(await fourth, 'unknown');
    const fifth = peer.api.send(proof, item);
    events[4].reply({ hash: 'different', error: 'success' });
    assert.equal(await fifth, 'unknown');
    const lost = peer.api.send(proof, item);
    peer.ports[0].lost();
    assert.equal(await lost, 'unknown');
    events[5].reply({ error: 'success' });
    await peer.api.status({ reconnect: true });
    assert.equal(peer.writes(), 6);
    assert.equal(peer.pending.size, 0);
    assert.equal(peer.timers.size, 0);
    assert.equal(peer.logLeaks, 0);
});

test('AC-029 normal lookup and native errors never print the request URL, fragment or a host echo', async () => {
    const peer = await fixture();
    const url = origin + '/?value=' + item.username + '#' + item.password;
    const fill = await peer.keepass.retrieveCredentials(null, [ url ]);
    assert.equal(fill.length, 1);
    assert.ok(peer.debugMessages > 0);
    peer.keepass.handleError(null, 6, url);
    assert.equal(peer.logLeaks, 0);
});

test('AC-030 authenticated protocol sends the exact 2.8.0 UUID only after desktop review, with no old password', async () => {
    const peer = await fixture();
    peer.logins = e => e.reply({ count: 1, entries: [ { ...visible, group: 'test group', name: 'test item' } ] });
    const proof = await peer.api.query(origin);
    assert.ok(proof.multiple && proof.needsCheck && proof.details[0].incomplete);
    const choice = { ...item, uuid: visible.uuid, phase: 'intent', hash, password: crypto.randomUUID() };
    const review = { databaseChecked: true, desktopChecked: true, version: proof.details[0].version };
    for (const patch of [ { databaseChecked: false }, { desktopChecked: false }, { version: 'stale' } ]) {
        assert.throws(() => peer.api.send(proof, choice, choice.uuid, () => true, { ...review, ...patch }));
    }
    assert.throws(() => peer.api.send(proof, choice, null, () => true, review));
    assert.equal(peer.writes(), 0);
    let scoped = false;
    peer.save = ({ body, reply }) => {
        scoped = body.uuid === choice.uuid && body.login === choice.username && body.password === choice.password &&
            !JSON.stringify(body).includes(item.password) && body.url === origin && body.submitUrl === origin;
        reply({ error: 'success' });
    };
    assert.equal(await peer.api.send(proof, choice, choice.uuid, () => true, review), 'success');
    assert.equal(scoped, true);
    assert.equal(peer.writes(), 1);
    assert.equal(peer.protocolsOK(), true);
    assert.equal(peer.logLeaks, 0);
});
