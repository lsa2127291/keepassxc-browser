'use strict';

// M1_HEADLESS=1 M1_OUTPUT=... M1_UPSTREAM_ZIP=... node m2/compat.cjs
// Only a locally built 5edba08b control and the M2 archive are accepted.
// No first launch for discovery. Both disposable copies have an unpredictable
// native host name, a preinstalled one-origin test manifest and no WebSocket.
delete process.env.DEBUG;
delete process.env.PWDEBUG;
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');
const { randomBytes, randomInt, randomUUID, createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { chromium } = require('@playwright/test');
const { Toolbar, wait } = require('../m1/browser.cjs');
const identity = require('../m1/identity.cjs');
const nacl = require('../keepassxc-browser/background/nacl.min.js');

const version = '1.10.5.1';
const controlDigest = '736ccacf13e97cd8b7166fd584db0abed9bd8b0a7c6a5192e38b72b97a150ab6';
const check = ok => { if (!ok) throw Error('Fixture check failed'); };
let stage = 'setup';
const mark = name => { stage = name; };
const b64 = data => Buffer.from(data).toString('base64');
const token = () => randomBytes(32).toString('base64url');

// Hash the runtime inputs, not the order or timestamps in a rebuilt ZIP.
function runtimeDigest(dir, source = false) {
    const hash = createHash('sha256');
    const files = fs.readdirSync(dir, { recursive: true })
        .filter(name => !source || !name.split('/').some(part => part === 'tests' || part.startsWith('.')))
        .filter(name => name.endsWith('.js') || name === 'manifest.json').sort();
    for (const file of files) hash.update(file).update('\0').update(fs.readFileSync(path.join(dir, file))).update('\0');
    return hash.digest('hex');
}

function prepare(tmp, proxy, upstream) {
    check(process.platform !== 'win32' && path.isAbsolute(process.env.M1_OUTPUT || ''));
    check(fs.realpathSync(tmp) === tmp && (fs.statSync(tmp).mode & 0o077) === 0 &&
        fs.realpathSync(proxy).startsWith(tmp + '/') && fs.lstatSync(proxy).isFile());
    const extension = path.join(tmp, 'unpacked');
    const profile = path.join(tmp, 'profile');
    const zip = upstream ? process.env.M1_UPSTREAM_ZIP :
        path.join(process.env.M1_OUTPUT, 'keepassxc-browser_' + version + '_chromium.zip');
    check(path.isAbsolute(zip || '') && !fs.existsSync(extension) && !fs.existsSync(profile));
    const unzip = args => execFileSync('unzip', args, { encoding: 'utf8', stdio: [ 'ignore', 'pipe', 'pipe' ] });
    const paths = unzip([ '-Z1', zip ]).trimEnd().split('\n');
    check(paths.every(file => !file.startsWith('/') && !file.split('/').includes('..')) &&
        !/^l/m.test(unzip([ '-Z', '-l', zip ])));
    unzip([ '-q', zip, '-d', extension ]);
    const entries = fs.readdirSync(extension, { recursive: true, withFileTypes: true });
    check(entries.every(e => e.isFile() || e.isDirectory()));
    const file = path.join(extension, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(file));
    const worker = manifest.background.service_worker;
    check(manifest.version === version);
    if (upstream) {
        check(worker === 'background/background_service.js' &&
            identity.upstream === '5edba08b02333664b4282f2230d01b7a5316f23b' &&
            manifest.name === 'KeePassXC-Browser' && !manifest.key && runtimeDigest(extension) === controlDigest);
    } else {
        check(isDeepStrictEqual(manifest, require('../dist/manifest_chromium.json')) &&
            identity.extensionId(manifest.key) === identity.id &&
            runtimeDigest(extension) === runtimeDigest(path.join(__dirname, '../keepassxc-browser'), true));
    }
    // An unpacked extension without a key uses the canonical path bytes.
    // Never retry using a broader allowlist or an installed host on mismatch.
    const id = upstream ? identity.extensionId(b64(fs.realpathSync(extension))) : identity.id;
    const before = upstream ? 'org.keepassxc.keepassxc_browser' : identity.host;
    const name = 'org.keepassxc.fixture_' + randomBytes(16).toString('hex');
    const client = path.join(extension, 'background/client.js');
    const script = fs.readFileSync(client, 'utf8');
    const declaration = "keepassClient.nativeHostName = '" + before + "'";
    check(script.includes(declaration) && script.split(before).length === 2);
    fs.writeFileSync(client, script.replace(before, name));
    check(manifest.content_security_policy.extension_pages === "script-src 'self'");
    manifest.content_security_policy.extension_pages += "; connect-src 'self'";
    fs.writeFileSync(file, JSON.stringify(manifest));
    const dir = path.join(profile, 'NativeMessagingHosts');
    fs.mkdirSync(dir, { recursive: true });
    const native = { ...identity.nativeManifest(proxy), name, allowed_origins: [ 'chrome-extension://' + id + '/' ] };
    fs.writeFileSync(path.join(dir, name + '.json'), JSON.stringify(native), { flag: 'wx', mode: 0o600 });
    return { extension, profile, id, name, worker };
}

function launch({ profile, extension }, { headless = true, scale } = {}) {
    const args = [ '--load-extension=' + extension, '--disable-extensions-except=' + extension,
        '--no-first-run', '--no-default-browser-check', '--disable-save-password-bubble',
        '--disable-background-networking', '--no-proxy-server',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1' ];
    if (scale) args.push('--force-device-scale-factor=' + scale);
    return chromium.launchPersistentContext(profile, {
        channel: 'chromium', headless, viewport: null, args, acceptDownloads: false, timeout: 30000
    });
}

// A read-only native peer. M1's fixture implements password writes and has
// no get-totp or WebAuthn support. Keep those extra commands out of M1.
// Only opaque framed bytes cross the short-lived forwarder.
async function peer(tmp, data) {
    const address = path.join(tmp, 'socket');
    const proxy = path.join(tmp, 'proxy');
    const sockets = new Set();
    const stats = { connections: 0, writes: 0, basic: 0, totp: 0, register: 0, get: 0,
        reads: 0, reviews: 0, errors: 0 };
    const hash = randomBytes(32).toString('hex');
    const id = 'Compatibility';
    const server = net.createServer(socket => {
        sockets.add(socket);
        stats.connections++;
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => socket.destroy());
        let client, clientID, key, paired;
        const pair = nacl.box.keyPair();
        const send = message => {
            const bytes = Buffer.from(JSON.stringify(message));
            const prefix = Buffer.alloc(4);
            prefix.writeUInt32LE(bytes.length);
            socket.write(Buffer.concat([ prefix, bytes ]));
        };
        function handle(packet) {
            const { action } = packet;
            if (action === 'set-login') stats.writes++;
            const nonce = Buffer.from(packet.nonce, 'base64');
            check(nonce.length === nacl.box.nonceLength);
            const next = Buffer.from(nonce);
            for (let i = 0; i < next.length; i++) {
                next[i]++;
                if (next[i]) break;
            }
            const header = { action, nonce: b64(next), version: '2.8.0', success: 'true' };
            if (action === 'change-public-keys') {
                client = Buffer.from(packet.publicKey, 'base64');
                clientID = packet.clientID;
                paired = false;
                check(clientID && client.length === nacl.box.publicKeyLength);
                return send({ ...header, publicKey: b64(pair.publicKey) });
            }
            check(client && packet.clientID === clientID);
            const plain = nacl.box.open(Buffer.from(packet.message, 'base64'), nonce, client, pair.secretKey);
            check(plain);
            const body = JSON.parse(Buffer.from(plain).toString());
            check(body.action === action);
            const reply = fields => {
                const json = Buffer.from(JSON.stringify({ ...header, hash, id, ...fields }));
                send({ ...header, message: b64(nacl.box(json, next, client, pair.secretKey)) });
            };
            if (action === 'get-databasehash') return reply();
            if (action === 'associate') {
                check(body.key === b64(client) && body.idKey);
                key = body.idKey;
                paired = true;
                return reply();
            }
            if (action === 'test-associate') {
                check(key && body.id === id && body.key === key);
                paired = true;
                return reply();
            }
            check(paired);
            if (action === 'get-totp') {
                check(body.uuid === data.entry.uuid);
                stats.totp++;
                return reply({ totp: data.code });
            }
            check(body.keys?.length === 1 && body.keys[0].id === id && body.keys[0].key === key);
            if (action === 'get-logins') {
                check(body.id === id && new URL(body.url).origin === data.origin);
                const entries = [ { ...data.entry, hash, url: data.origin } ];
                if (body.httpAuth === 'true') {
                    const chooser = body.url === data.origin + '/choose/basic';
                    check((chooser || body.url === data.origin + '/auto/basic') && body.submitUrl === body.url);
                    if (chooser) entries.push({ ...data.choice, hash, url: data.origin });
                    stats.basic++;
                }
                if (body.url === data.origin && body.submitUrl === data.origin) stats.reviews++;
                stats.reads++;
                return reply({ entries, count: String(entries.length) });
            }
            const pk = body.publicKey;
            check(body.origin === data.origin && pk);
            const response = { id: data.credential, type: 'public-key', authenticatorAttachment: 'platform' };
            if (action === 'passkeys-register') {
                check(pk.challenge === data.createChallenge && pk.user.id === data.user &&
                    pk.rp.name === 'Fixture' && pk.pubKeyCredParams[0].alg === -7);
                stats.register++;
                return reply({ response: { ...response, response: data.attestation } });
            }
            check(action === 'passkeys-get' && stats.register === 1 && pk.challenge === data.getChallenge &&
                pk.allowCredentials.length === 1 && pk.allowCredentials[0].id === data.credential);
            stats.get++;
            reply({ response: { ...response, response: data.assertion } });
        }
        let pending = Buffer.alloc(0);
        socket.on('data', chunk => {
            try {
                pending = Buffer.concat([ pending, chunk ]);
                while (pending.length >= 4) {
                    const end = pending.readUInt32LE() + 4;
                    check(end <= 4 * 1024 * 1024);
                    if (pending.length < end) return;
                    handle(JSON.parse(pending.toString('utf8', 4, end)));
                    pending = pending.subarray(end);
                }
            } catch {
                stats.errors++;
                socket.destroy();
            }
        });
    });
    fs.writeFileSync(proxy, '#!' + process.execPath + '\n' +
        'const s = require("node:net").connect(' + JSON.stringify(address) + ');\n' +
        'for (const io of [s, process.stdin, process.stdout]) io.on("error", () => process.exit(1));\n' +
        's.on("close", () => process.exit(0)); process.stdin.pipe(s).pipe(process.stdout);\n',
    { flag: 'wx', mode: 0o700 });
    server.listen(address);
    await once(server, 'listening');
    return { stats, proxy, hash, close() {
        for (const socket of sockets) socket.destroy();
        return new Promise(resolve => server.close(resolve));
    } };
}

async function site() {
    const entry = { login: randomUUID(), password: token(), name: 'Fixture',
        uuid: randomBytes(16).toString('hex'), reference: false, expired: 'false', stringFields: [], totp: '000000' };
    const choice = { ...entry, login: randomUUID(), password: token(), uuid: randomBytes(16).toString('hex') };
    const code = String(randomInt(100000, 1000000));
    const counts = { challenge: 0, authorized: 0, filled: 0, verified: 0, rejected: 0 };
    const server = http.createServer((req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Type', 'text/html;charset=utf-8');
        const reject = () => {
            counts.rejected++;
            res.writeHead(400);
            res.end();
        };
        if (req.url === '/choose') {
            return res.end('<button onclick="fetch(\'/choose/basic\').then(r=>window.granted=r.ok)">' +
                'Authenticate</button>');
        }
        if ([ '/auto/basic', '/choose/basic' ].includes(req.url) && req.method === 'GET') {
            const chooser = req.url === '/choose/basic';
            if (!req.headers.authorization) {
                counts.challenge++;
                res.writeHead(401, { 'WWW-Authenticate': chooser ? 'Basic realm="Choice"' : 'Basic realm="Auto"' });
                return res.end();
            }
            const expected = chooser ? choice : entry;
            if (req.headers.authorization !== 'Basic ' + b64(expected.login + ':' + expected.password)) return reject();
            counts.authorized++;
            return res.end('<h1>Authorized</h1>');
        }
        const login = req.url === '/login';
        if (login || req.url === '/otp') {
            if (req.method === 'POST') {
                let payload = '';
                req.on('data', chunk => { payload += chunk; });
                return req.on('end', () => {
                    const fields = new URLSearchParams(payload);
                    if (login ? fields.size !== 2 || fields.get('login') !== entry.login ||
                        fields.get('password') !== entry.password : fields.size !== 1 || fields.get('otp') !== code) {
                        return reject();
                    }
                    counts[login ? 'filled' : 'verified']++;
                    res.end();
                });
            }
            const fields = login ?
                '<label>Account<input name="login" autocomplete="username"></label>' +
                '<label>Password<input type="password" name="password" autocomplete="current-password"></label>' :
                '<label>Code<input type="text" name="otp" maxlength="6" autocomplete="one-time-code"></label>';
            return res.end('<!doctype html><style>input{display:block;width:230px;height:30px}</style>' +
                '<form method="post" autocomplete="off">' + fields + '<button>Continue</button></form>' +
                '<script>document.forms[0].onsubmit=async e=>{e.preventDefault();' +
                'const body=new URLSearchParams(new FormData(e.target));' +
                'window.received=(await fetch(location.pathname,{method:"POST",body})).ok}</script>');
        }
        if (req.url === '/passkeys') return res.end('<!doctype html><button>Create</button><button>Get</button>');
        res.writeHead(204);
        res.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    const createChallenge = token(), getChallenge = token(), user = token();
    const clientData = (type, challenge) =>
        Buffer.from(JSON.stringify({ type, origin, challenge })).toString('base64url');
    // Synthetic response bytes exercise the extension bridge and typed WebAuthn
    // return values. No system authenticator or real relying party is involved.
    const data = { entry, choice, code, origin, createChallenge, getChallenge, user, credential: token(),
        attestation: { attestationObject: token(), clientDataJSON: clientData('webauthn.create', createChallenge),
            publicKeyAlgorithm: -7, authenticatorData: token() },
        assertion: { authenticatorData: token(), clientDataJSON: clientData('webauthn.get', getChallenge),
            signature: token(), userHandle: user } };
    return { data, counts, close() { return new Promise(resolve => server.close(resolve)); } };
}

async function chooseBasic(tab, worker, data) {
    // A request in an already loaded document leaves Chrome's actual action
    // popup accessible while webRequest.onAuthRequired awaits the choice.
    await tab.goto(data.origin + '/choose');
    await tab.getByRole('button', { name: 'Authenticate' }).click();
    const path = new URL('/popups/popup_httpauth.html', worker.url()).href;
    await wait(() => worker.evaluate(async ({ url, path }) => {
        const [ active ] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        return active?.url === url && await chrome.action.getBadgeText({ tabId: active.id }) === '2' &&
            await chrome.action.getPopup({ tabId: active.id }) === path;
    }, { url: data.origin + '/choose', path }));
    const session = await tab.context().browser().newBrowserCDPSession();
    try {
        await worker.evaluate(() => chrome.action.openPopup());
        let target;
        await wait(async () => {
            const { targetInfos } = await session.send('Target.getTargets');
            const matches = targetInfos.filter(t => t.url.split('?')[0] === path);
            target = matches[0];
            return matches.length === 1;
        });
        const popup = new Toolbar(session);
        popup.id = (await session.send('Target.attachToTarget', { targetId: target.targetId })).sessionId;
        let point;
        await wait(async () => {
            point = await popup.evaluate(logins => {
                const links = Array.from(document.querySelectorAll('#login-list a'));
                if (links.length !== 2 || !links.every((link, i) => link.textContent.includes(logins[i])) ||
                    document.querySelector('#recovery')?.hidden === false) return;
                const selected = links[1];
                selected.scrollIntoView({ block: 'center', behavior: 'instant' });
                const rect = selected.getBoundingClientRect();
                const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
                if (selected === document.elementFromPoint(x, y)) return { x, y };
            }, [ data.entry.login, data.choice.login ]);
            return !!point;
        });
        for (const type of [ 'mousePressed', 'mouseReleased' ]) {
            await popup.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
        }
        await tab.waitForFunction(() => window.granted);
    } finally {
        await session.detach();
    }
}

async function passkeys(tab, data) {
    // A missing/failed injection must never reach the platform authenticator.
    await tab.addInitScript(() => {
        for (const method of [ 'create', 'get' ]) {
            Object.defineProperty(CredentialsContainer.prototype, method, { value() {
                window.reachedPlatform = true;
                throw Error('Unexpected platform fallback');
            } });
        }
        window.platformBlocked = true;
    });
    await tab.goto(data.origin + '/passkeys');
    await tab.waitForFunction(() => window.platformBlocked && window.isSecureContext &&
        Object.hasOwn(navigator, 'credentials') &&
        Object.hasOwn(PublicKeyCredential, 'isConditionalMediationAvailable'));
    await tab.evaluate(({ user, createChallenge, getChallenge }) => {
        const decode = str => Uint8Array.from(atob(str.replaceAll('-', '+').replaceAll('_', '/')),
            c => c.charCodeAt(0));
        const [ create, get ] = document.querySelectorAll('button');
        create.onclick = async () => {
            window.created = await navigator.credentials.create({ publicKey: {
                challenge: decode(createChallenge), rp: { name: 'Fixture' },
                user: { name: 'Fixture', displayName: 'Fixture', id: decode(user) },
                pubKeyCredParams: [ { alg: -7, type: 'public-key' } ]
            } });
        };
        get.onclick = async () => {
            window.asserted = await navigator.credentials.get({ publicKey: {
                challenge: decode(getChallenge),
                allowCredentials: [ { type: 'public-key', id: window.created.rawId } ]
            } });
        };
    }, { user: data.user, createChallenge: data.createChallenge, getChallenge: data.getChallenge });
    for (const action of [ 'Create', 'Get' ]) {
        mark('WebAuthn ' + action);
        await tab.getByRole('button', { name: action }).click();
        const create = action === 'Create';
        await tab.waitForFunction(create => !!(create ? window.created : window.asserted), create);
        check(await tab.evaluate(({ create, credential, expected }) => {
            const value = create ? window.created : window.asserted;
            const response = value.response;
            const encode = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)))
                .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
            return !window.reachedPlatform && value instanceof PublicKeyCredential &&
                value.id === credential && encode(value.rawId) === credential && value.type === 'public-key' &&
                encode(response.clientDataJSON) === expected.clientDataJSON && (create ?
                    response instanceof AuthenticatorAttestationResponse && response.getPublicKeyAlgorithm() === -7 &&
                    encode(response.attestationObject) === expected.attestationObject &&
                    encode(response.getAuthenticatorData()) === expected.authenticatorData :
                    response instanceof AuthenticatorAssertionResponse &&
                    encode(response.signature) === expected.signature &&
                    encode(response.authenticatorData) === expected.authenticatorData &&
                    encode(response.userHandle) === expected.userHandle);
        }, { create, credential: data.credential, expected: create ? data.attestation : data.assertion }));
    }
}

async function exercise(context, worker, host, fixture, upstream) {
    const { data, counts } = fixture;
    const { stats } = host;
    const tab = await context.newPage();
    tab.setDefaultTimeout(10000);
    await tab.bringToFront();
    let errors = 0;
    context.on('weberror', () => errors++);
    check(await worker.evaluate(async () => {
        if (await keepass.associate(null) !== 2) return false;
        const { settings } = await chrome.storage.local.get('settings');
        const options = { autoRetrieveCredentials: true, autoFillSingleEntry: true, autoSubmit: false,
            autoFillAndSend: true, showNotifications: false, showLoginNotifications: true, debugLogging: false,
            passkeys: true, passkeysFallback: false, autoFillSingleTotp: false, showOTPIcon: true,
            hideTOTPIconsWithoutCredentials: false };
        await chrome.storage.local.set({ settings: { ...settings, ...options } });
        await page.initSettings();
        httpAuth.init();
        // Observe even short-lived queue entries, including in the other mode.
        // The normal submission may use the banner route during a fresh read.
        globalThis.compat = { pending: 0, steps: 0, banners: 0 };
        chrome.storage.session.onChanged.addListener(changes => {
            for (const mode of [ 'regular', 'incognito' ]) {
                const rows = changes['registration.' + mode]?.newValue || [];
                compat.pending += rows.filter(row => row.route !== 'banner').length;
                compat.banners += rows.filter(row => row.route === 'banner').length;
                compat.steps += changes['registration-steps.' + mode]?.newValue?.length || 0;
            }
        });
        return Object.entries(options).every(([ key, value ]) => page.settings[key] === value) &&
            chrome.webRequest.onAuthRequired.hasListener(httpAuth.handleRequestCallback);
    }));
    const clean = async (allowBanner = false) => {
        await wait(() => worker.evaluate(async allowBanner => {
            const snapshot = await chrome.storage.session.get(null);
            return compat.pending === 0 && compat.steps === 0 && (allowBanner || compat.banners === 0) &&
                [ 'regular', 'incognito' ].every(mode => !snapshot['registration.' + mode]?.length &&
                    !snapshot['registration-steps.' + mode]?.length && !snapshot['registration-error.' + mode]);
        }, allowBanner));
        check(!stats.errors && !stats.writes && !counts.rejected && !errors);
    };
    mark('HTTP Basic challenge');
    const response = await tab.goto(data.origin + '/auto/basic');
    check(response.status() === 200 && counts.challenge === 1 && counts.authorized === 1 && stats.basic === 1);
    await tab.getByRole('heading', { name: 'Authorized' }).waitFor();
    await clean();
    mark('HTTP Basic chooser');
    await chooseBasic(tab, worker, data);
    check(counts.challenge === 2 && counts.authorized === 2 && stats.basic === 2);
    await clean();

    mark('WebAuthn injection');
    await passkeys(tab, data);
    check(stats.register === 1 && stats.get === 1);
    await clean();

    mark('TOTP icon');
    await tab.goto(data.origin + '/otp');
    const code = tab.getByLabel('Code');
    // The icon lives in a closed shadow tree. Hit-test the right edge of the
    // real input before dispatching a trusted pointer click.
    await tab.waitForFunction(() => {
        const { right, top, height } = document.querySelector('input').getBoundingClientRect();
        return document.elementFromPoint(right - height / 2, top + height / 2)?.style.all === 'unset';
    });
    check(await code.evaluate(field => field.value === '') && stats.totp === 0);
    const box = await code.boundingBox();
    await tab.mouse.click(box.x + box.width - box.height / 2, box.y + box.height / 2);
    mark('TOTP fresh value');
    await wait(() => code.evaluate((field, value) => field.value === value, data.code));
    await tab.getByRole('button', { name: 'Continue' }).click();
    await tab.waitForFunction(() => window.received);
    check(counts.verified === 1 && stats.totp === 1);
    await clean();

    mark('saved login autofill');
    const previous = stats.reads;
    await tab.goto(data.origin + '/login');
    await wait(() => tab.evaluate(({ login, password }) =>
        document.forms[0].elements.login.value === login && document.forms[0].elements.password.value === password,
    { login: data.entry.login, password: data.entry.password }));
    check(stats.reads > previous && !counts.filled);
    await clean();
    mark('saved login submission');
    const before = stats.reviews;
    await tab.getByRole('button', { name: 'Continue' }).click();
    await tab.waitForFunction(() => window.received);
    if (!upstream) await wait(() => stats.reviews > before);
    await clean(true);
    // A full native round trip and navigation delimit any deferred handoff.
    check(await worker.evaluate(() => keepass.testAssociation(null)));
    await tab.close();
    await clean(true);
    const summary = { ...counts, http: stats.basic, totp: stats.totp, register: stats.register,
        get: stats.get, writes: stats.writes, pending: await worker.evaluate(() => compat.pending) };
    check(isDeepStrictEqual(summary, { challenge: 2, authorized: 2, filled: 1, verified: 1, rejected: 0,
        http: 2, totp: 1, register: 1, get: 1, writes: 0, pending: 0 }));
    return summary;
}

async function run(upstream) {
    const tmp = fs.realpathSync(fs.mkdtempSync('/tmp/kpxc-compat-'));
    let fixture, host, context;
    try {
        mark('preflight');
        check(process.env.M1_HEADLESS === '1');
        fixture = await site();
        host = await peer(tmp, fixture.data);
        const config = prepare(tmp, host.proxy, upstream);
        mark('launch');
        context = await launch(config);
        const target = 'chrome-extension://' + config.id + '/' + config.worker;
        const worker = context.serviceWorkers().find(w => w.url() === target) ||
            await context.waitForEvent('serviceworker', { predicate: w => w.url() === target, timeout: 10000 });
        mark('mock connection');
        await wait(() => worker.evaluate(({ name, hash }) => page.settings?.connectionMethod === 'nativemessaging' &&
            keepassClient.nativeHostName === name && keepass.databaseHash === hash &&
            keepass.isConnected && keepass.isKeePassXCAvailable, { name: config.name, hash: host.hash }));
        check(host.stats.connections === 1);
        mark('association and settings');
        const summary = await exercise(context, worker, host, fixture, upstream);
        check(host.stats.connections === 1);
        return { chrome: context.browser().version(), ...summary };
    } finally {
        try {
            await context?.close();
        } finally {
            try {
                await Promise.all([ host?.close(), fixture?.close() ]);
            } finally {
                fs.rmSync(tmp, { recursive: true, force: true });
            }
        }
    }
}

if (require.main === module) {
    let variant = 'upstream';
    (async () => {
        const baseline = await run(true);
        variant = 'M2';
        const candidate = await run(false);
        mark('compare');
        check(isDeepStrictEqual(baseline, candidate));
        console.log('PASS AC-021 compatibility subset', version, 'upstream and M2, each', candidate);
    })().catch(error => {
        console.error('FAIL AC-021 compatibility subset', variant, stage, error.stack?.match(/compat\.cjs:\d+/)?.[0]);
        process.exitCode = 1;
    });
}

module.exports = { prepare, launch };
