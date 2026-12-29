'use strict';

// The session fixture deliberately rejects set-login and does not export its
// port. Keep this writable test endpoint local to the isolated worker. Only
// connectNative is replaced. The client, authorization and timers run as shipped.
function install({ host, origin }) {
    const id = 'M5-Recovery';
    const uuid = () => crypto.randomUUID().replaceAll('-', '');
    const hash = uuid() + uuid();
    const { encodeBase64: encode, decodeBase64: decode, encodeUTF8, decodeUTF8 } = nacl.util;
    const entries = [], returned = new Set();
    const counts = { writes: 0, receipts: 0, reviews: 0, denied: 0, drops: 0, errors: 0, associations: 0 };
    let current, key, held, delivered, locked = false, online = false, deny = false, outcome = 'ok';
    function connect(name) {
        if (name !== host) throw Error('Unexpected host');
        let client, clientID, pair, paired, receive, close;
        const emit = data => queueMicrotask(() => { if (port === current) receive(data); });
        function handle(packet) {
            const { action } = packet;
            if (action === 'set-login') {
                counts.writes++;
                delivered = Date.now();
            }
            if (!online) return;
            const nonce = decode(packet.nonce), next = nonce.slice();
            for (let i = 0; i < next.length; i++) if (++next[i] & 255) break;
            const header = { action, nonce: encode(next), version: '2.8.0', success: 'true' };
            if (action === 'change-public-keys') {
                client = decode(packet.publicKey);
                clientID = packet.clientID;
                pair = nacl.box.keyPair();
                paired = false;
                return emit({ ...header, publicKey: encode(pair.publicKey) });
            }
            const bytes = nacl.box.open(decode(packet.message), nonce, client, pair.secretKey);
            const body = JSON.parse(encodeUTF8(bytes));
            if (action !== body.action || packet.clientID !== clientID) throw Error('Unexpected session');
            const reply = fields => {
                const data = decodeUTF8(JSON.stringify({ ...header, hash, id, ...fields }));
                emit({ ...header, message: encode(nacl.box(data, next, client, pair.secretKey)) });
            };
            const fail = errorCode => emit({ action, error: 'Test host', errorCode });
            if (locked) return fail(1);
            if (action === 'get-databasehash') return reply();
            if (action === 'associate' && body.key === encode(client) && body.idKey) {
                counts.associations++;
                key = body.idKey;
                paired = true;
                return reply();
            }
            if (action === 'test-associate') {
                paired = !!key && body.id === id && body.key === key;
                return paired ? reply() : fail(10);
            }
            if (!paired || body.id !== id) return fail(8);
            const exact = body.url === origin && body.submitUrl === origin;
            if (action === 'get-logins') {
                if (!body.keys?.some(k => k.id === id && k.key === key)) return fail(19);
                const review = exact && body.keys.length === 1;
                if (review) counts.reviews++;
                if (deny) {
                    if (review) counts.denied++;
                    return fail(19);
                }
                const read = () => {
                    const found = entries.filter(e => e.url === new URL(body.url).origin);
                    if (review) for (const entry of found) returned.add(entry.uuid);
                    return found.length ? reply({ entries: found, count: String(found.length) }) : fail(15);
                };
                if (review && outcome === 'hold-read' && !held) held = read;
                else read();
                return;
            }
            if (action !== 'set-login') return fail(12);
            if (!exact || body.uuid || !body.login || !body.password) throw Error('Unexpected target');
            const receipt = error => { counts.receipts++; reply({ error }); };
            if (outcome === 'failed') return receipt('error');
            if (outcome === 'cancel') return receipt('success');
            const add = () => {
                entries.push({ uuid: uuid(), name: 'Fixture', login: body.login, password: body.password,
                    url: body.url, hash, reference: false, expired: 'false', stringFields: [] });
                if (outcome === 'drop') {
                    counts.drops++;
                    deny = true;
                } else receipt('success');
            };
            if (outcome === 'hold-write' && !held) held = add;
            else add();
        }
        const port = {
            onMessage: { addListener(fn) { receive = fn; } },
            onDisconnect: { addListener(fn) { close = fn; } },
            disconnect() { if (current === port) current = undefined; },
            postMessage(packet) {
                try { handle(packet); }
                catch { counts.errors++; queueMicrotask(() => close()); }
            },
            emit
        };
        current = port;
        if (!online) queueMicrotask(() => { if (current === port) { port.disconnect(); close(); } });
        return port;
    }

    // Expected values are used only by this side-channel comparison. A read
    // response and a stored entry can only come from actual protocol packets.
    globalThis.m5Recovery = ({ action, row }) => {
        if (browser.runtime.connectNative !== connect) return null;
        if (action === 'online') online = true;
        else if (action === 'lock' || action === 'unlock') {
            locked = action === 'lock';
            current.emit({ action: locked ? 'database-locked' : 'database-unlocked' });
        } else if (action === 'deny' || action === 'allow') deny = action === 'deny';
        else if (action === 'release') {
            const finish = held;
            held = undefined;
            finish();
            outcome = 'ok';
        } else if (['ok', 'failed', 'drop', 'cancel', 'hold-read', 'hold-write'].includes(action)) outcome = action;
        else if (action !== 'stats') throw Error('Unexpected command');
        const matches = entries.filter(e => e.login === row?.username && e.password === row?.password && e.url === origin);
        return { ...counts, delivered, held: !!held, entries: entries.length, matches: matches.length,
            readBack: matches.some(e => returned.has(e.uuid)) };
    };
    browser.runtime.connectNative = connect;
    return browser.runtime.connectNative === connect;
}

module.exports = { install };
