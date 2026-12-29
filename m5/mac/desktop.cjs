'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { execFileSync } = require('node:child_process');
const { check, sha256 } = require('../../m3/release/archive.cjs');
const { read, write } = require('../../m4/engine/store.cjs');
const { external, system } = require('./materials.cjs');
const { randomBytes } = require('node:crypto');
const { setTimeout: pause } = require('node:timers/promises');
const { emit } = require('./common.cjs');

const application = 'KeePassXC.app';
const browserSocket = 'org.keepassxc.KeePassXC.BrowserServer';
const osRoot = path.parse(process.execPath).root;
const privateTmp = path.join(osRoot, 'private', 'tmp');
const directory = path.resolve(__dirname, '../../m2');
const filename = path.join(directory, 'desktop.cjs');
const toolpath = ['usr/bin', 'bin', 'usr/sbin', 'sbin'].map(name => path.join(osRoot, name)).join(':');
const signature = 'anchor apple generic and identifier "org.keepassxc.keepassxc" and certificate leaf[subject.OU] = "G2S7P7J672"';

function command(name, args, env = { PATH: toolpath }) {
    return execFileSync(system(name), args, { env, timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'] });
}

function inspect(app, version) {
    check(path.basename(external(app)) === application, 'application');
    command('codesign', ['--verify', '--deep', '--strict', '-R=' + signature, app]);
    const file = path.join(app, 'Contents', 'Info.plist');
    const actual = command('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', file]).toString().trim();
    check(actual === version, 'version');
    return ['KeePassXC', 'keepassxc-cli', 'keepassxc-proxy'].map(name => {
        const executable = path.join(app, 'Contents', 'MacOS', name);
        check(fs.realpathSync.native(executable) === executable, 'binary');
        fs.accessSync(executable, fs.constants.X_OK);
        return sha256(read(executable, 64 * 1024 * 1024));
    });
}

function inputs(old, current) {
    check(old !== current, 'upgrade');
    return [old, current].map((app, index) => {
        const version = ['2.7.12', '2.8.0'][index];
        return { app, version, hashes: inspect(app, version) };
    });
}

// M2 is a CLI without exports. As in m2/tests/desktop.test.cjs, expose its
// private helpers in memory only. Pin both sources. Change the bundle location
// in both checks together, keeping the AX ownership, socket and quit checks.
function adapter(root) {
    check(path.dirname(root) === privateTmp && /^kpxc-m2-[a-zA-Z0-9]{6}$/.test(path.basename(root)), 'run');
    const app = path.join(root, application);
    const bin = path.join(app, 'Contents', 'MacOS');
    const source = read(filename, 128 * 1024).toString();
    const swift = read(path.join(directory, 'desktop-ax.swift')).toString();
    check(sha256(source) === '10898f62d7c87395b8cc9249e8302b3f86b789489dc5197c6fd3b4ecba25154a' &&
        sha256(swift) === '5bbc1ac7ccb620259b4ea7b1040945a5f89da359762efc3f9712b2badacfe688', 'm2-driver-changed');
    const old = path.join(osRoot, 'Applications', application, 'Contents', 'MacOS');
    check(source.split(old).length === 2 && swift.split(old).length === 2, 'm2-path');
    const adapted = source.replace(old, bin)
        .replace('check(run.socket === path.join(path.dirname(run.guard), socketName));',
            "check(run.socket === path.join(run.desktop.version === '2.7.12' ? run.root : path.dirname(run.guard), socketName));")
        .replace("swift(run, 'peer', String(info.dev)",
            "swift(run, run.desktop.version === '2.7.12' ? 'peer-private' : 'peer', String(info.dev)");
    check(adapted.includes("'peer-private'") && adapted.includes('? run.root : path.dirname(run.guard)'), 'peer');
    const driver = vm.compileFunction(adapted + `
        normalQuit = menuQuit;
        disk = readBack;
        return { checkRoot, guardOwned, reserve, idle, noDesktop, privateRoots, pids, processIdentity, stat, same,
            regular, swift, owner, startDesktop, stopDesktop, database, disk, matchDisk, verifyCopies, proxyCheck,
            action, dialogs, until, startServer, state, countWrites, normalUpdate, submit, configureFill, proxy,
            cliRun, parseExport, ownChild,
            mark, sourceLine, stage: () => stage, cancel: () => { canceled = true; },
            cleanupMode: () => { cleaning = true; }, canceled: () => canceled };
    `, ['require', 'module', '__dirname', '__filename', 'menuQuit', 'readBack'], { filename });
    const d = driver(createRequire(filename), {}, directory, filename, menuQuit, authenticated);
    check(d.proxy === path.join(bin, 'keepassxc-proxy'), 'proxy');
    // Remove LaunchServices termination even from the compiled helper.
    // Qt can hide the main window after association. Its Cmd-Q menu remains
    // addressable by PID. Require a successful AXWindows query either way.
    const helper = swift.replace(old, bin)
        .replace('if command == "peer" {', 'if command == "peer" || command == "peer-private" {')
        .replace('let published = (String(cString: tmp) as NSString)',
            'let published = ((command == "peer-private" ? directory : String(cString: tmp)) as NSString)')
        .replace(/if command == "quit" \{[\s\S]*?\n\}\nrequireSession\(\)/, 'requireSession()')
        .replace('if windows.isEmpty { reject(6) }',
            'if windows.isEmpty && command != "quit-menu" { reject(6) }')
        .replace('if command == "quit-menu" {',
            'if command == "quit-menu" {\n    guard attribute(ax, "AXWindows") is [AXUIElement] else { reject(6) }');
    check(!helper.includes('.terminate()') && helper.includes('command == "peer-private" ? directory') &&
        helper.includes('windows.isEmpty && command != "quit-menu"') &&
        helper.includes('guard attribute(ax, "AXWindows")'), 'unsafe-quit');
    return { app, d, helper };
}

async function menuQuit(run) {
    const { d } = run;
    d.ownChild(run);
    d.swift(run, 'session');
    // A hidden window is not a reason to send Apple Events or a signal.
    // Only activate this verified child. A modal or ambiguous press stops us.
    if (d.swift(run, 'ready', '', [0, 6]).status === 6) {
        d.ownChild(run);
        const activated = d.swift(run, 'activate', '', [0, 41]).status === 0;
        emit('ACTIVATE_BEFORE_QUIT', { activated });
        if (activated) {
            const start = performance.now();
            while (!run.exit && performance.now() - start < 3000) {
                d.ownChild(run);
                if (d.swift(run, 'ready', '', [0, 6]).status === 0) break;
                await pause(150);
            }
        }
    }
    d.ownChild(run);
    run.quitUncertain = true;
    d.swift(run, 'quit-menu');
    run.quitRequested = true;
    await d.until(() => !!run.exit, 12000);
    emit('QT_MENU_EXIT', { requested: true, fallback: false });
}

function stableFile(before, after) {
    return ['dev', 'ino', 'size', 'ctimeNs', 'mtimeNs'].every(field =>
        typeof before[field] === 'bigint' && before[field] === after[field]);
}

// Qt can replace a KDBX while the CLI exports it. Discard the entire
// sample on a race. Never retry a write, a failed export or an invalid XML.
function authenticated(run, db, expected) {
    const { d } = run;
    const parser = d.parseExport.replace('print(json.dumps(rows))', [
        'uid = base64.b64decode(root.findtext("UUID"), validate=True).hex()',
        'print(json.dumps(dict(uuid=uid, rows=rows, total=len(doc.findall(".//Entry")))))'
    ].join('\n'));
    function identity() {
        d.privateRoots(run);
        check(path.dirname(db.directory) === run.root && path.dirname(db.file) === db.directory &&
            d.same(db.dirId, d.stat(db.directory)) && d.stat(db.directory).isDirectory(), 'database-dir');
        return d.regular(db.file);
    }
    for (let attempt = 1; attempt <= 4; ++attempt) {
        const before = identity();
        const xml = d.cliRun(run, ['export', '-q', '-f', 'xml', db.file], db.key + '\n');
        const header = Buffer.from(JSON.stringify({ origin: run.server.origin, ...expected }) + '\n');
        const input = Buffer.concat([header, xml]);
        try {
            const result = execFileSync(system('python3'), ['-I', '-B', '-c', parser],
                { input, env: run.env, timeout: 10000, stdio: ['pipe', 'pipe', 'pipe'] });
            const { uuid, rows, total } = JSON.parse(result);
            check(/^[a-f0-9]{32}$/.test(uuid) && !/^0+$/.test(uuid) && Array.isArray(rows) &&
                rows.every(row => /^[a-f0-9]{32}$/.test(row.uuid)) && Number.isSafeInteger(total) &&
                total >= rows.length, 'database-export');
            if (!stableFile(before, identity())) {
                emit('CLI_REPLACED_DURING_EXPORT', { attempt, discarded: true });
                continue;
            }
            if (!db.rootUuid) {
                check(!run.child && !db.fileId && !total && !rows.length, 'nonempty-database');
                db.rootUuid = uuid;
            }
            check(db.rootUuid === uuid, 'database-substitution');
            db.fileId = before;
            return rows;
        } finally { xml.fill(0); header.fill(0); input.fill(0); }
    }
    throw Error('unstable-export');
}

function prepare(run) {
    run.root = fs.mkdtempSync(path.join(privateTmp, 'kpxc-m2-'));
    run.rootId = fs.lstatSync(run.root, { bigint: true });
    const { app, d, helper } = adapter(run.root);
    Object.assign(run, { app, d, group: 'core', ax: path.join(run.root, 'desktop-ax'),
        label: 'M2-' + randomBytes(8).toString('hex'), officialLabel: 'M2-' + randomBytes(8).toString('hex') });
    check(run.label !== run.officialLabel, 'pair-label');
    d.checkRoot(run);
    run.env = { PATH: toolpath, HOME: run.root, TMPDIR: run.root + '/', CFFIXED_USER_HOME: run.root,
        XDG_CONFIG_HOME: run.root, XDG_DATA_HOME: run.root, XDG_CACHE_HOME: run.root, LANG: 'en_US.UTF-8' };
    const file = path.join(run.root, 'desktop-ax.swift');
    write(file, helper);
    command('xcrun', ['--sdk', 'macosx', 'swiftc', '-module-cache-path', path.join(run.root, 'modules'),
        file, '-o', run.ax], run.env);
    run.helperId = d.regular(run.ax);
    d.swift(run, 'preflight');
}

function exclusive(run) {
    const user = require('node:os').userInfo().username;
    const parent = fs.realpathSync(command('getconf', ['DARWIN_USER_TEMP_DIR']).toString().trim());
    const used = ['KeePassXC', 'keepassxc-proxy', 'keepassxc-cli'].some(name => run.d.pids(name).length);
    const occupied = ['org.keepassxc.KeePassXC.BrowserServer', 'kpxc-m2-desktop.active',
        'keepassxc-' + user + '.lock', 'keepassxc-' + user + '.socket']
        .some(name => !!run.d.stat(path.join(parent, name)));
    return !used && !occupied;
}

// Qt 5 publishes in the private TMPDIR. Qt 6 on macOS uses Darwin's
// per-user temporary directory regardless of TMPDIR. Do not discover or
// fall back to another endpoint. The unused endpoint must stay absent.
function selectSocket(run) {
    const { version } = run.desktop;
    check(['2.7.12', '2.8.0'].includes(version) && !run.child && !run.socketId, 'endpoint-version');
    const local = path.join(run.root, browserSocket);
    const system = path.join(path.dirname(run.guard), browserSocket);
    const legacy = version === '2.7.12';
    run.socket = legacy ? local : system;
    run.blocked = [run.socket, legacy ? system : local, ...run.blocked.filter(file => file !== local && file !== system)];
}

function installDesktop(run, index) {
    const { d, app } = run;
    d.idle(run);
    check(!run.child && !run.chromeOpen && index === (run.desktop ? 1 : 0) &&
        app === path.join(run.root, application), 'desktop-order');
    const next = run.apps[index];
    const incoming = path.join(run.root, 'desktop-' + index, application);
    fs.mkdirSync(path.dirname(incoming), { mode: 0o700 });
    command('ditto', [next.app, incoming], run.env);
    check(inspect(incoming, next.version).every((hash, i) => hash === next.hashes[i]), 'copy');
    d.idle(run);
    if (index) {
        check(d.same(run.appId, d.stat(app)), 'desktop-changed');
        fs.renameSync(app, path.join(run.root, 'desktop-0', application));
    }
    check(!d.stat(app), 'desktop-present');
    fs.renameSync(incoming, app);
    run.appId = d.stat(app);
    run.desktop = next;
    selectSocket(run);
    d.idle(run);
    emit('EXPECTED_BROWSER_ENDPOINT', { version: next.version, privateTemp: index === 0, alternateAbsent: true });
}

async function start(run) {
    const { d } = run;
    d.idle(run);
    check(!run.chromeOpen && !run.child && d.same(run.appId, d.stat(run.app)) &&
        inspect(run.app, run.desktop.version).every((hash, i) => hash === run.desktop.hashes[i]), 'desktop');
    d.swift(run, 'preflight');
    try { await d.startDesktop(run); }
    catch (error) {
        emit('DESKTOP_START_EVIDENCE', { version: run.desktop.version, childStarted: !!run.child,
            childExited: !!run.exit, lock: !!d.stat(run.lock), localSocket: !!d.stat(run.localSocket),
            expectedSocket: !!d.stat(run.socket), alternateSocket: !!d.stat(run.blocked[1]), peerVerified: !!run.socketId });
        throw error;
    }
    d.owner(run);
    check(run.socketId && !d.dialogs(run), 'not-ready');
    run.emit('ISOLATED_DESKTOP', { version: run.desktop.version, kernelPeer: true, privateConfig: true });
}

// Read through the CLI again after an atomic autosave. Do not adopt a
// replacement inode unless authentication succeeds and all fields match.
async function reopen(run, expected, uuid) {
    const { d } = run;
    let entry;
    await d.until(() => !!(entry = d.matchDisk(run, expected, uuid)), 24000);
    return entry;
}

async function cleanup(run, close, stopWatch) {
    if (!run.root) return true;
    const { d } = run;
    let ok = !!d;
    if (!d) return false;
    d.cleanupMode();
    async function attempt(fn) {
        try { await fn(); } catch (error) {
            ok = false;
            run.cleanupLine ??= d.sourceLine(error);
            run.cleanupSwift ??= error.swiftCode;
        }
    }
    await attempt(stopWatch);
    await attempt(close);
    await attempt(() => run.server?.close());
    if (!run.chromeOpen && !run.browserChild && !run.launchPending) await attempt(() => d.stopDesktop(run));
    if (run.child) run.child.unref();
    if (!ok || run.child || run.browserChild || run.monitor || run.chromeOpen || run.launchPending ||
        run.retirementPending || run.abnormalExit || run.dialogFailure) return false;
    await attempt(() => {
        d.checkRoot(run);
        if (run.guardId) {
            d.idle(run);
            check(fs.readdirSync(run.guard).length === 1, 'marker');
            if (run.primary) {
                const db = run.primary;
                check(d.same(db.dirId, d.stat(db.directory)) && path.dirname(db.file) === db.directory &&
                    path.dirname(db.directory) === run.root, 'db');
                const rows = d.disk(run, db, run.expected);
                check(d.same(db.fileId, d.regular(db.file)) && rows.length <= 1 &&
                    (!run.entry || rows.length === 1 && rows[0].uuid === run.entry.uuid), 'cleanup-db');
            }
        } else check(!run.primary && !run.markerId, 'unexpected-run');
        fs.rmSync(run.root, { recursive: true, force: false });
        if (run.guardId) {
            d.guardOwned(run);
            fs.unlinkSync(run.marker);
            fs.rmdirSync(run.guard);
        }
    });
    return ok;
}

module.exports = { toolpath, inputs, adapter, prepare, exclusive, installDesktop, start, reopen, cleanup,
    menuQuit, stableFile, selectSocket };
