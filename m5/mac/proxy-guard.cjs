'use strict';

// Runs in Chrome's native child immediately before exec. No native frames,
// socket connects, stdin/stdout operations or app launches on refusal.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');

function allow(test) { if (!test) throw Error('isolated-host-required'); }

function same(info, ref) {
    return info.uid === BigInt(process.getuid()) && String(info.dev) === ref.dev &&
        String(info.ino) === ref.ino && info.nlink === 1n;
}
function stat(file) { return fs.lstatSync(file, { bigint: true }); }
function ref(info) { return { dev: String(info.dev), ino: String(info.ino) }; }

function check(run, origin, args) {
    allow(args.length === 1 && args[0] === origin && run.origin === origin &&
        /^chrome-extension:\/\/[a-p]{32}\/$/.test(origin) && run.driver > 1 && run.desktop > 1);
    const root = run.root;
    allow(/^kpxc-m2-[A-Za-z0-9]{6}$/.test(path.basename(root)) &&
        root === __dirname && fs.realpathSync.native(root) === root);
    const dir = stat(root);
    allow(dir.isDirectory() && !(dir.mode & 0o077n) && dir.uid === BigInt(process.getuid()) &&
        run.rootId.ino === String(dir.ino) && run.rootId.dev === String(dir.dev));
    const ps = path.join(path.parse(root).root, 'bin', 'ps');
    function processInfo(pid) {
        const out = execFileSync(ps, ['-ww', '-p', String(pid), '-o', 'ppid=,uid=,command='],
            { env: { LC_ALL: 'C' }, timeout: 1500, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
        const match = /^\s*(\d+)\s+(\d+)\s+([^\n]+)\n?$/.exec(out);
        allow(match && Number(match[2]) === process.getuid());
        return { parent: Number(match[1]), command: match[3].trim() };
    }
    const profile = path.join(root, 'profile');
    let browser = process.ppid, identified = false;
    for (let count = 0; browser > 1 && count < 6; count++) {
        const info = processInfo(browser);
        if (info.parent === run.driver) {
            const flags = info.command.split(/\s+/);
            allow(info.command.startsWith(run.browser + ' ') && flags.includes('--user-data-dir=' + profile) &&
                flags.includes('--remote-debugging-pipe') &&
                fs.readlinkSync(path.join(profile, 'SingletonLock')).endsWith('-' + browser));
            identified = true;
            break;
        }
        browser = info.parent;
    }
    allow(identified);
    const desktop = processInfo(run.desktop);
    const bin = path.join(root, 'KeePassXC.app', 'Contents', 'MacOS');
    const proxy = path.join(bin, 'keepassxc-proxy');
    allow(desktop.parent === run.driver && desktop.command === [path.join(bin, 'KeePassXC'),
        '--config', path.join(root, 'settings.ini'), '--localconfig', path.join(root, 'local.ini'), '--pw-stdin',
        path.join(root, 'Primary', 'M2-Primary.kdbx')].join(' '));
    allow(same(stat(proxy), run.proxy) && fs.realpathSync.native(proxy) === proxy &&
        createHash('sha256').update(fs.readFileSync(proxy)).digest('hex') === run.proxySha);
    allow(path.dirname(run.lock) === root && same(stat(run.lock), run.lockId) &&
        fs.readFileSync(run.lock, 'utf8').split(/\r?\n/)[0] === String(run.desktop));
    const os = path.parse(root).root;
    const temp = fs.realpathSync.native(execFileSync(path.join(os, 'usr', 'bin', 'getconf'),
        ['DARWIN_USER_TEMP_DIR'], { env: {}, timeout: 1500, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim());
    const marker = path.join(temp, 'kpxc-m2-desktop.active', 'run');
    allow(same(stat(marker), run.marker) && fs.readFileSync(marker, 'utf8') === path.basename(root));
    const name = 'org.keepassxc.KeePassXC.BrowserServer';
    const legacy = run.version === '2.7.12';
    allow((legacy || run.version === '2.8.0') && run.socket === path.join(legacy ? root : temp, name) &&
        !fs.lstatSync(path.join(legacy ? temp : root, name), { throwIfNoEntry: false }));
    const endpoint = stat(run.socket);
    allow(endpoint.isSocket() && same(endpoint, run.socketId));
    return proxy;
}

function authorize(run, id) {
    const { d } = run;
    d.owner(run);
    const state = { root: run.root, rootId: ref(run.rootId), marker: ref(run.markerId),
        driver: process.pid, desktop: run.child.pid, origin: 'chrome-extension://' + id + '/',
        browser: run.browserBinary, lock: run.lock, lockId: ref(run.lockId), socket: run.socket, version: run.desktop.version,
        socketId: ref(run.socketId), proxy: ref(d.regular(d.proxy)), proxySha: run.desktop.hashes[2] };
    fs.writeFileSync(path.join(run.root, 'allow.json'), JSON.stringify(state), { flag: 'wx', mode: 0o600 });
}

function revoke(run) {
    run.d.privateRoots(run);
    const file = path.join(run.root, 'allow.json');
    if (run.d.stat(file)) {
        run.d.regular(file);
        fs.unlinkSync(file);
    }
}

if (require.main === module) {
    try {
        allow(process.platform === 'darwin' && process.getuid() > 0 && process.geteuid() === process.getuid());
        const [origin, ...args] = process.argv.slice(2);
        const file = path.join(__dirname, 'allow.json');
        const info = stat(file);
        allow(info.isFile() && info.size < 4096n && info.nlink === 1n && !(info.mode & 0o077n) &&
            info.uid === BigInt(process.getuid()));
        const run = JSON.parse(fs.readFileSync(file));
        const proxy = check(run, origin, args);
        allow(same(stat(file), ref(info)) && same(stat(run.socket), run.socketId));
        process.execve(proxy, [proxy, ...args], { ...process.env, TMPDIR: path.dirname(run.socket) + '/' });
    } catch { process.exit(1); }
}

module.exports = { authorize, revoke, same, check };
