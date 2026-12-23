'use strict';

// macOS, one disposable run per invocation. Operator must first close all
// KeePassXC instances and reserve this user session until CLEANUP succeeds.
// M1_OUTPUT=/absolute/build M1_HEADLESS=1 node m2/desktop.cjs --run-isolated-macos core
// Other groups: retry, hold, deny, picker, disconnect, concurrent, delete,
// reference, readonly. No automatic switch to a different scenario.
// node m2/desktop.cjs --probe-session checks only the macOS session.
// It works alongside a daily instance without querying it, reserving the
// desktop, checking AX permissions or creating a test database.
// Probe exit codes: 0 ready, 1 cleanup failed, 2 locked or invocation
// denied, 3 unknown. Only SESSION_READY is a positive probe result.
//
// If CLEANUP reports recoveryRequired, inspect the uniquely named M2 test
// instance before restoring normal use. The run directory basename is in
// $(getconf DARWIN_USER_TEMP_DIR)/kpxc-m2-desktop.active/run, under /private/tmp.
// Keep both until the test applications have exited. Never unlink a preexisting
// or unverified socket or use a PID from a previous run. No secret is persisted
// for recovery. The operator, never this program, may reopen a daily instance.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const { randomBytes, randomUUID } = require('node:crypto');
const { setTimeout: pause } = require('node:timers/promises');

const groups = [ 'core', 'retry', 'hold', 'deny', 'picker', 'disconnect', 'concurrent', 'delete', 'readonly', 'reference' ];
const bin = '/Applications/KeePassXC.app/Contents/MacOS';
const gui = path.join(bin, 'KeePassXC');
const cli = path.join(bin, 'keepassxc-cli');
const proxy = path.join(bin, 'keepassxc-proxy');
const socketName = 'org.keepassxc.KeePassXC.BrowserServer';
const toolsPath = '/usr/bin:/bin:/usr/sbin:/sbin';
const cleanEnv = { PATH: toolsPath, LC_ALL: 'C' };
const gate = '--run-isolated-macos';
let stage = 'DEFAULT_DENY';
let canceled = false;
let cleaning = false;

function check(condition) {
    if (!condition) throw new Error('Desktop acceptance condition failed');
}

// Only return a line from this exact source file. Skip wrapper frames,
// exception text, remote stacks and any path outside the test harness.
function sourceLine(error) {
    try {
        for (const frame of error.stack.split('\n').slice(1)) {
            const match = /^\s+at (?:async )?([\w.]+) \((.+):(\d{1,6}):\d+\)$/.exec(frame);
            if (match && match[2] === __filename && ![ 'check', 'execute', 'until', 'swift', 'helperFailure' ].includes(match[1])) {
                return Number(match[3]);
            }
        }
    } catch { /* No unstructured fallback. */ }
    return 0;
}

// Bounds and meanings are fixed here and in desktop-ax.swift. No stderr,
// ps command line, raw exit text, app title or environment is reported.
// 3 AX trust, 5 quit refused, 6 window not ready, 7–15 AX dialog/action,
// 16–17 socket, 20–24 kernel identity, 25–29 paths/lock/reservation,
// 30–32 launch registration, 33–37 normal quit, 38 locked, 39 unknown
// session, 40 PID not proven gone, 41 activation, 42 modal, 90–92 invocation.
function helperFailure(code) {
    const error = new Error('Test helper unavailable');
    error.swiftCode = Number.isInteger(code) && ((code >= 2 && code <= 42) || (code >= 90 && code <= 92)) ? code : 92;
    return error;
}

function swift(run, command, input = '', allowed = [ 0 ]) {
    check(same(run.helperId, regular(run.ax)));
    const args = [ 'preflight', 'session' ].includes(command) ? [ command ] : [ command, String(run.child.pid), run.lock ];
    // The helper needs the actual WindowServer / LaunchServices session.
    // It never opens a database or a config file.
    const result = spawnSync(run.ax, args, { env: cleanEnv, input: input + '\n', timeout: 6000,
        maxBuffer: 4096, stdio: [ 'pipe', 'pipe', 'pipe' ] });
    if (result.error || result.signal || result.status === null) {
        throw helperFailure(result.error?.code === 'ETIMEDOUT' ? 90 : 91);
    }
    if (!allowed.includes(result.status)) throw helperFailure(result.status);
    return result;
}

function mark(name) {
    if (!cleaning) {
        stage = name;
        check(!canceled);
    }
}

// Whitelist the shape of every printable value, including failure output.
function report(name, counts = {}) {
    check(/^[A-Z0-9_]+$/.test(name));
    check(Object.values(counts).every(value => typeof value === 'boolean' || Number.isSafeInteger(value)));
    fs.writeSync(1, JSON.stringify({ stage: name, ...counts }) + '\n');
}

function execute(program, args, { env = cleanEnv, input, timeout = 12000, optional = false } = {}) {
    const result = spawnSync(program, args, {
        input, env, timeout, maxBuffer: 8 * 1024 * 1024, stdio: [ 'pipe', 'pipe', 'pipe' ]
    });
    check(!result.error && !result.signal && result.status !== null);
    if (!optional) check(result.status === 0);
    return result;
}

function pids(name) {
    const result = execute('/usr/bin/pgrep', [ '-ix', name ], { optional: true });
    if (result.status === 1 && !result.stdout.length && !result.stderr.length) return [];
    check(result.status === 0 && !result.stderr.length);
    const ids = result.stdout.toString().trim().split(/\s+/).map(Number);
    check(ids.length && ids.every(id => Number.isSafeInteger(id) && id > 1));
    return ids;
}

function stat(file) {
    return fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
}

function owned(node) {
    return node && node.uid === BigInt(process.getuid());
}

function same(a, b) {
    return owned(a) && owned(b) && a.dev === b.dev && a.ino === b.ino;
}

function regular(file) {
    const info = stat(file);
    check(owned(info) && info.isFile() && info.nlink === 1n);
    return info;
}

function noDesktop() {
    check(!pids('KeePassXC').length && !pids('keepassxc-proxy').length && !pids('keepassxc-cli').length);
}

async function until(condition, max = 15000) {
    const start = performance.now();
    for (;;) {
        check(cleaning || !canceled);
        if (await condition()) return;
        check(performance.now() - start < max);
        await pause(130);
    }
}

// Compile in a new private directory before reserving anything. A probe
// and a denied session use only this directory, never the operator's app,
// lock, browser socket, configuration or AX permissions.
function prepareSession(run) {
    mark('COMPILE_AX');
    run.root = fs.mkdtempSync('/private/tmp/kpxc-m2-');
    run.rootId = stat(run.root);
    checkRoot(run);
    run.ax = path.join(run.root, 'desktop-ax');
    run.env = { PATH: toolsPath, HOME: run.root, TMPDIR: run.root + '/',
        CFFIXED_USER_HOME: run.root, XDG_CONFIG_HOME: run.root, XDG_DATA_HOME: run.root,
        XDG_CACHE_HOME: run.root, LANG: 'en_US.UTF-8' };
    execute('/usr/bin/xcrun', [ '--sdk', 'macosx', 'swiftc', '-module-cache-path', path.join(run.root, 'modules'),
        path.join(__dirname, 'desktop-ax.swift'), '-o', run.ax ], { env: run.env, timeout: 120000 });
    run.helperId = regular(run.ax);
    mark('CHECK_SESSION');
    swift(run, 'session');
}

function checkRoot(run) {
    check(path.dirname(run.root) === '/private/tmp' && /^kpxc-m2-[a-zA-Z0-9]{6}$/.test(path.basename(run.root)));
    const root = stat(run.root);
    check(same(run.rootId, root) && root.isDirectory() && (root.mode & 0o077n) === 0n);
    if (run.helperId) check(same(run.helperId, regular(run.ax)));
}

function reserve(run) {
    mark('CHECK_EXCLUSIVITY');
    noDesktop();
    const username = os.userInfo().username;
    check(/^[A-Za-z0-9_.-]+$/.test(username));
    const raw = execute('/usr/bin/getconf', [ 'DARWIN_USER_TEMP_DIR' ]).stdout.toString().trim();
    check(path.isAbsolute(raw));
    const systemTmp = fs.realpathSync(raw);
    check(owned(stat(systemTmp)) && stat(systemTmp).isDirectory());
    run.socket = path.join(systemTmp, socketName);
    run.blocked = [ run.socket, path.join(systemTmp, 'keepassxc-' + username + '.lock'),
        path.join(systemTmp, 'keepassxc-' + username + '.socket') ];
    check(run.blocked.every(file => !stat(file)));
    run.guard = path.join(systemTmp, 'kpxc-m2-desktop.active');
    // Atomic, independent of the application's lock. Never reuse a stale run.
    fs.mkdirSync(run.guard, { mode: 0o700 });
    run.guardId = stat(run.guard);
    run.marker = path.join(run.guard, 'run');
    fs.writeFileSync(run.marker, path.basename(run.root), { flag: 'wx', mode: 0o600 });
    run.markerId = regular(run.marker);
    run.lock = path.join(run.root, 'keepassxc-' + username + '.lock');
    run.localSocket = path.join(run.root, 'keepassxc-' + username + '.socket');
    run.config = path.join(run.root, 'settings.ini');
    run.local = path.join(run.root, 'local.ini');
    Object.assign(run.env, { USER: username, LOGNAME: username });
}

function guardOwned(run) {
    const guard = stat(run.guard);
    check(same(run.guardId, guard) && guard.isDirectory() && (guard.mode & 0o077n) === 0n);
    check(same(run.markerId, regular(run.marker)) && fs.readFileSync(run.marker, 'utf8') === path.basename(run.root));
    check(same(run.markerId, regular(run.marker)));
}

function privateRoots(run) {
    checkRoot(run);
    guardOwned(run);
}

function idle(run) {
    privateRoots(run);
    noDesktop();
    check(run.blocked.every(file => !stat(file)) && !stat(run.lock) && !stat(run.localSocket));
}

function checkTools(run) {
    mark('CHECK_BINARIES');
    for (const executable of [ gui, cli, proxy ]) {
        check(fs.realpathSync(executable) === executable && fs.statSync(executable).isFile());
        fs.accessSync(executable, fs.constants.X_OK);
    }
    execute('/usr/bin/codesign', [ '--verify', '--strict', '--deep', '/Applications/KeePassXC.app' ],
        { timeout: 60000 });
    mark('CHECK_AX_TRUST');
    swift(run, 'preflight');
}

function processIdentity(pid) {
    const out = execute('/bin/ps', [ '-ww', '-p', String(pid), '-o', 'ppid=,uid=,command=' ]).stdout.toString();
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/m.exec(out);
    check(match && Number(match[2]) === process.getuid());
    return { parent: Number(match[1]), command: match[3] };
}

function ownProxy(run, required) {
    const ids = pids('keepassxc-proxy');
    if (!ids.length && !required) return;
    check(ids.length === 1 && run.lab);
    let proc = processIdentity(ids[0]);
    check(proc.command.startsWith(proxy + ' ') || proc.command === proxy);
    // Native messaging must belong to the disposable Chrome process tree.
    for (let n = 0; n < 6 && proc.parent > 1; n++) {
        proc = processIdentity(proc.parent);
        if (proc.command.split(/\s+/).includes('--user-data-dir=' + run.lab.profile)) return;
    }
    throw new Error('Unverified proxy');
}

// The authority to ask our own child to quit is independent of the
// authority to use a browser socket or perform an AX action. Even a failed
// peer check must allow cleanup, with no PID-only fallback.
function launchIdentity(run) {
    privateRoots(run);
    const child = run.child;
    check(child && child === run.launchHandle && child.pid > 1 && child.pid === run.startedPid &&
        !child.killed && child.spawnfile === gui);
    const expected = [ gui, '--config', run.config, '--localconfig', run.local, '--pw-stdin',
        ...(run.other ? [ run.other.file ] : []), run.primary.file ];
    check(child.spawnargs.length === expected.length && expected.every((arg, i) => child.spawnargs[i] === arg));
    return expected;
}

function ownChild(run) {
    const expected = launchIdentity(run);
    const child = run.child;
    check(!run.exit && child.exitCode === null && child.signalCode === null);
    const identity = processIdentity(child.pid);
    check(identity.parent === process.pid && identity.command.trim() === expected.join(' '));
    const lock = regular(run.lock);
    check(!run.lockId || same(run.lockId, lock));
    check(fs.readFileSync(run.lock, 'utf8').split(/\r?\n/)[0] === String(child.pid));
    check(same(lock, regular(run.lock)));
    run.lockId = lock;
    run.verifiedChild = child;
}

function owner(run, { connected = false } = {}) {
    check((cleaning || !canceled) && !run.spawnFailed);
    ownChild(run);
    const ids = pids('KeePassXC');
    check(ids.length === 1 && ids[0] === run.child.pid && !pids('keepassxc-cli').length);
    check(run.blocked.slice(1).every(file => !stat(file)));
    ownProxy(run, connected);
    const local = stat(run.localSocket);
    if (local) {
        check(owned(local) && local.isSocket() && local.nlink === 1n &&
            (!run.localSocketId || same(run.localSocketId, local)));
        run.localSocketId = local;
    }
    check(run.socket === path.join(path.dirname(run.guard), socketName));
    const info = stat(run.socket);
    check(owned(info) && info.isSocket() && info.nlink === 1n);
    if (run.socketId) {
        check(same(run.socketId, info));
        return;
    }
    // Qt binds a temporary path and renames it. lsof can still show that
    // old address. Verify LOCAL_PEERPID once, only after idle() plus the
    // exclusive child, lock and run marker checks, before Chrome exists.
    check(!connected && !run.chromeOpen && !pids('keepassxc-proxy').length);
    swift(run, 'peer', String(info.dev) + '\n' + String(info.ino));
    ownChild(run);
    const after = stat(run.socket);
    check(same(info, after) && after.isSocket() && after.nlink === 1n);
    run.socketId = info;
}

function ax(run, command, input = '', optional = false) {
    if ([ 'quit', 'quit-menu' ].includes(command)) ownChild(run);
    else owner(run);
    return swift(run, command, input, optional ? [ 0, command === 'save-error' ? 15 : 6 ] : [ 0 ]);
}

function dialogs(run) {
    const inspection = ax(run, 'inspect', '', true);
    if (inspection.status === 6) return; // A modal can temporarily replace every AX window.
    const flags = inspection.stdout.toString().trim().split(' ').map(Number);
    check(flags.length === 4 && flags.every(n => n === 0 || n === 1) && flags.filter(Boolean).length <= 1);
    const names = [ 'pair', 'update', 'picker', 'access' ];
    return names[flags.indexOf(1)];
}

async function action(run, kind, command, input) {
    await until(() => dialogs(run) === kind);
    ax(run, command, input);
}

// Parse the CLI's in-memory XML export. Only live group members count.
// History versions and the recycle bin cannot masquerade as saved entries.
// The subprocess returns booleans, counts and an opaque entry ID/path for
// exact selection; no password, URL or unfiltered CLI output is printed.
const parseExport = String.raw`
import sys, json, base64, xml.etree.ElementTree as ET
spec = json.loads(sys.stdin.buffer.readline())
doc = ET.fromstring(sys.stdin.buffer.read())
if doc.tag != 'KeePassFile': raise ValueError()
root = doc.find('Root/Group')
if root is None: raise ValueError()
recycle = doc.findtext('Meta/RecycleBinUUID')
rows = []
def group(node, names):
    if node.findtext('UUID') == recycle: return
    for item in node.findall('Entry'):
        values = {s.findtext('Key'): s.findtext('Value','') for s in item.findall('String')}
        uid = base64.b64decode(item.findtext('UUID'), validate=True).hex()
        matches = (values.get('UserName') == spec.get('username') and
                   values.get('Password') == spec.get('password') and
                   values.get('URL') == spec.get('origin') and values.get('Title') == '127.0.0.1')
        source = values.get('Title') == 'M2ReferenceSource' and values.get('Password') == spec.get('source')
        rows.append(dict(uuid=uid, matches=matches, source=source,
                         path='/'.join(names + [values.get('Title','')]),
                         history=len(item.findall('History/Entry'))))
    for child in node.findall('Group'):
        group(child, names + [child.findtext('Name','')])
group(root, [])
print(json.dumps(rows))
`;

function cliRun(run, args, input) {
    if (run.child) owner(run);
    else idle(run);
    return execute(cli, args, { env: run.env, input, timeout: 25000 }).stdout;
}

function database(run, label) {
    swift(run, 'session');
    const directory = path.join(run.root, label);
    fs.mkdirSync(directory, { mode: 0o700 });
    const db = { directory, dirId: stat(directory), file: path.join(directory, 'M2-' + label + '.kdbx'),
        key: randomBytes(32).toString('base64url') };
    check(!stat(db.file));
    cliRun(run, [ 'db-create', '-q', '-t', '110', '-p', db.file ], db.key + '\n' + db.key + '\n');
    check(disk(run, db).length === 0);
    return db;
}

function disk(run, db, expected) {
    privateRoots(run);
    check(same(db.dirId, stat(db.directory)));
    const id = regular(db.file);
    const xml = cliRun(run, [ 'export', '-q', '-f', 'xml', db.file ], db.key + '\n');
    const header = Buffer.from(JSON.stringify({ origin: run.server.origin, ...expected }) + '\n');
    const input = Buffer.concat([ header, xml ]);
    try {
        const result = execute('/usr/bin/python3', [ '-I', '-B', '-c', parseExport ], { env: run.env, input });
        const rows = JSON.parse(result.stdout.toString());
        check(Array.isArray(rows) && rows.every(row => /^[a-f0-9]{32}$/.test(row.uuid)));
        // Qt and the CLI replace the file atomically. Adopt a new identity
        // only after authenticating this exact file with the test key.
        check(same(id, regular(db.file)));
        db.fileId = id;
        return rows;
    } finally {
        header.fill(0);
        xml.fill(0);
        input.fill(0);
    }
}

function matchDisk(run, expected, uuid) {
    const rows = disk(run, run.primary, expected);
    if (rows.length !== 1 || !rows[0].matches || (uuid && rows[0].uuid !== uuid)) return null;
    return rows[0];
}

async function diskAfter(run, expected, uuid) {
    let result;
    await until(() => (result = matchDisk(run, expected, uuid)));
    return result;
}

function writable(db) {
    try {
        fs.accessSync(db.file, fs.constants.W_OK);
        fs.accessSync(db.directory, fs.constants.W_OK);
        return true;
    } catch (error) {
        if (error.code !== 'EACCES') throw error;
        return false;
    }
}

function restorePermissions(run) {
    if (!run.modes) return;
    const db = run.primary;
    privateRoots(run);
    check(same(db.dirId, stat(db.directory)));
    fs.chmodSync(db.directory, run.modes.directory);
    check(same(run.modes.id, regular(db.file)));
    fs.chmodSync(db.file, run.modes.file);
    check(writable(db));
    run.modes = null;
}

function makeReadOnly(run) {
    owner(run, { connected: true });
    const db = run.primary;
    check(same(db.dirId, stat(db.directory)) && writable(db));
    const id = regular(db.file);
    run.modes = { id, file: Number(id.mode & 0o777n), directory: Number(db.dirId.mode & 0o777n) };
    fs.chmodSync(db.file, 0o400);
    fs.chmodSync(db.directory, 0o500);
    check(!writable(db));
}

async function startDesktop(run, deny = false) {
    mark('NEW_TEST_DESKTOP');
    idle(run);
    const interactive = [ 'hold', 'retry', 'readonly' ].includes(run.group);
    // The core group isolates the real panel/UUID path. Other groups
    // deliberately exercise the additional native update or access prompt.
    report('DISPOSABLE_SETTINGS', { automaticAccess: !deny, automaticDesktopUpdate: !interactive });
    const data = [
        '[General]', 'ConfigVersion=2', 'UpdateCheckMessageShown=true', 'OpenPreviousDatabasesOnStartup=false',
        'RememberLastDatabases=false', 'RememberLastKeyFiles=false', 'AutoSaveAfterEveryChange=true',
        'AutoReloadOnChange=true', 'BackupBeforeSave=false', '[GUI]', 'CheckForUpdates=false', 'Language=en_US',
        '[Browser]', 'Enabled=true', 'ShowNotification=false', 'UpdateBinaryPath=false',
        'SearchInAllDatabases=false', 'AlwaysAllowAccess=' + !deny, 'AlwaysAllowUpdate=' + !interactive, ''
    ].join('\n');
    if (stat(run.config)) regular(run.config);
    fs.writeFileSync(run.config, data, { mode: 0o600 });
    if (!stat(run.local)) fs.writeFileSync(run.local, '', { flag: 'wx', mode: 0o600 });
    regular(run.local);
    const databases = run.other ? [ run.other, run.primary ] : [ run.primary ];
    databases.forEach(db => check(same(db.fileId, regular(db.file))));
    idle(run);
    swift(run, 'session');
    // idle() rejected even dangling symlinks at all three paths. Remember
    // precisely this launch's names; never adopt or reuse an old endpoint.
    run.absentAtLaunch = new Set([ run.socket, run.lock, run.localSocket ]);
    // Match M1's direct, non-detached GUI child. Keep the private HOME,
    // TMPDIR and both explicit test INIs. The CoreFoundation home override
    // belongs to the compiler/CLI, not the GUI's LaunchServices context.
    const env = { ...run.env };
    delete env.CFFIXED_USER_HOME;
    const child = spawn(gui, [ '--config', run.config, '--localconfig', run.local, '--pw-stdin',
        ...databases.map(db => db.file) ], {
        detached: false, env, cwd: run.root, stdio: [ 'pipe', 'ignore', 'ignore' ]
    });
    run.child = run.launchHandle = child;
    run.startedPid = child.pid;
    const failed = () => { if (run.child === child) run.spawnFailed = true; };
    child.on('error', failed);
    child.stdin.on('error', failed);
    child.once('exit', (code, signal) => {
        if (run.child === child) run.exit = { child, code, signal };
    });
    check(child.pid > 1);
    child.stdin.end(databases.map(db => db.key + '\n').join(''));
    mark('DESKTOP_LOCK_AND_SOCKET');
    await until(() => {
        const ids = pids('KeePassXC');
        check(!run.spawnFailed && !run.exit && ids.every(pid => pid === child.pid));
        return !!stat(run.lock) && !!stat(run.socket);
    }, 25000);
    mark('VERIFY_SOCKET_OWNER');
    owner(run);
    mark('OWNED_AX_WINDOW');
    const start = performance.now();
    let activated = false;
    await until(() => {
        const ready = ax(run, 'ready', '', true);
        if (ready.status === 6 && performance.now() - start >= 20000) throw helperFailure(6);
        if (ready.status === 6 && !activated && performance.now() - start >= 1500) {
            activated = true;
            owner(run);
            const request = swift(run, 'activate', '', [ 0, 41 ]);
            report('REQUEST_TEST_WINDOW', { accepted: request.status === 0 });
        }
        return !ready.status;
    }, 22000);
}

async function normalQuit(run) {
    const observe = async ms => {
        const start = performance.now();
        while (!run.exit && performance.now() - start < ms) await pause(100);
        return !!run.exit;
    };
    // Qt's own Cmd-Q menu item lets it unwind its event loop and remove
    // its sockets. Never send another request after an accepted action,
    // an ambiguous timeout or a modal (which could be an unsaved dialog).
    try {
        ax(run, 'quit-menu');
        run.quitRequested = true;
    } catch (error) {
        const ambiguous = [ 36, 90, 91 ].includes(error.swiftCode);
        if (ambiguous) run.quitUncertain = true;
        if (await observe(ambiguous ? 8000 : 400)) return;
        if (![ 3, 6, 33, 34, 35, 38, 39 ].includes(error.swiftCode)) throw error;
        report('QUIT_FALLBACK', { swiftCode: error.swiftCode });
    }
    // Before the first window or after a session lock, AX may be
    // unavailable. Ask only the same proven child via LaunchServices.
    for (let attempt = 0; !run.quitRequested && attempt < 3; attempt++) {
        if (run.exit) return;
        try {
            ax(run, 'quit');
            run.quitRequested = true;
        } catch (error) {
            if ([ 90, 91 ].includes(error.swiftCode)) run.quitUncertain = true;
            if (await observe(500)) return;
            if (![ 5, 30 ].includes(error.swiftCode) || attempt === 2) throw error;
        }
    }
    if (!await observe(8000)) throw helperFailure(37);
}

// Exit success and permission to dispose of our own objects are separate.
// Neither a missing process name nor a signalCode alone proves death.
function verifyDeath(run) {
    launchIdentity(run);
    const { child, exit } = run;
    check(exit && exit.child === child && exit.code === child.exitCode && exit.signal === child.signalCode);
    swift(run, 'gone');
}

function endpoint(run, file, pinned, lock) {
    const info = stat(file);
    if (!info) return;
    check(run.verifiedChild === run.child && run.absentAtLaunch?.has(file) && same(pinned, info) &&
        info.nlink === 1n && (lock ? info.isFile() : info.isSocket()));
    if (lock) check(fs.readFileSync(file, 'utf8').split(/\r?\n/)[0] === String(run.startedPid));
    return info;
}

// Qt may leave a lock or renamed listener even on abnormal exit. Only
// the original, previously verified inodes of this launch qualify.
function retire(run, file, pinned, lock) {
    const info = endpoint(run, file, pinned, lock);
    if (!info) return;
    verifyDeath(run);
    noDesktop();
    const parent = file === run.socket ? run.guard : run.root;
    const bin = fs.mkdtempSync(path.join(parent, 'retired-'));
    const binId = stat(bin);
    check(owned(binId) && binId.isDirectory() && (binId.mode & 0o077n) === 0n);
    const staged = path.join(bin, 'object');
    // Mark the quarantine before a potentially racing rename. A second
    // stopDesktop() in finally must never recursively remove its contents.
    run.retirementPending = true;
    check(same(info, endpoint(run, file, pinned, lock)) && !stat(staged));
    fs.renameSync(file, staged);
    // Verify the moved object before disposal. A racing substitution is
    // retained in quarantine, including its run marker, for manual recovery.
    noDesktop();
    verifyDeath(run);
    const moved = stat(staged);
    check(same(binId, stat(bin)) && same(info, moved) && moved.nlink === 1n && !stat(file));
    if (lock) check(fs.readFileSync(staged, 'utf8').split(/\r?\n/)[0] === String(run.startedPid));
    check(same(info, stat(staged)));
    fs.unlinkSync(staged);
    fs.rmdirSync(bin);
    delete run.retirementPending;
    report(lock ? 'RETIRED_TEST_LOCK' : 'RETIRED_TEST_SOCKET', { originalInode: true });
}

async function stopDesktop(run) {
    if (!run.child) return;
    check(!run.retirementPending);
    const child = run.child;
    let dialogFailure;
    if (!run.exit && child.exitCode === null && child.signalCode === null && !run.quitRequested && !run.quitUncertain) {
        // No arbitrary PID, no kill or GUI-wide shortcut. Only dismiss a
        // recognized outstanding test dialog, never confirm on cleanup.
        if (run.socketId) {
            try {
                const cmd = { pair: 'dismiss-pair', update: 'cancel-update', picker: 'cancel-picker', access: 'deny' }[dialogs(run)];
                if (cmd) {
                    ax(run, cmd);
                    await until(() => !dialogs(run), 5000);
                }
            } catch (error) {
                // Never authorize another dialog after a lost socket or AX
                // check. Still attempt normal termination of the proven child.
                dialogFailure = error;
            }
        }
        if (!run.exit) await normalQuit(run);
    }
    verifyDeath(run);
    const normal = !!run.quitRequested && child.exitCode === 0 && child.signalCode === null;
    if (!normal) run.abnormalExit = true;
    if (dialogFailure) {
        run.dialogFailure = true;
        report('QUIT_INSPECTION_FAILED', { swiftCode: dialogFailure.swiftCode ?? 0 });
    }
    report('DESKTOP_EXIT', { normal, requested: !!run.quitRequested, signaled: !!child.signalCode,
        code: Number.isSafeInteger(child.exitCode) ? child.exitCode : -1 });
    if (stat(run.socket) || stat(run.lock) || stat(run.localSocket)) {
        await pause(250);
        await until(() => !pids('keepassxc-proxy').length, 5000);
        const files = [ [ run.socket, run.socketId ], [ run.localSocket, run.localSocketId ],
            [ run.lock, run.lockId, true ] ];
        files.forEach(args => endpoint(run, ...args));
        files.forEach(args => retire(run, ...args));
    }
    check(!stat(run.socket) && !stat(run.localSocket) && !stat(run.lock));
    for (const key of [ 'child', 'launchHandle', 'verifiedChild', 'startedPid', 'lockId', 'socketId',
        'localSocketId', 'absentAtLaunch', 'exit', 'quitRequested', 'quitUncertain', 'spawnFailed' ]) delete run[key];
    if (!normal && !cleaning) throw new Error('Unexpected desktop exit');
    if (dialogFailure && !cleaning) throw dialogFailure;
}

async function startServer() {
    const server = http.createServer((req, res) => {
        // Synthetic POST values never leave the form. Independent submit
        // counts are checked on the page immediately after each real click.
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Type', 'text/html;charset=UTF-8');
        res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' chrome-extension:; img-src chrome-extension:; form-action 'none'");
        const kind = req.url.slice(1);
        if (req.method !== 'GET' || ![ 'login', 'change', 'reset' ].includes(kind)) {
            req.resume();
            return res.end('<!doctype html><title>M2</title>');
        }
        const account = '<input autocomplete="username" id="account">';
        const password = '<input type="password" autocomplete="current-password" id="password">';
        const fresh = '<input type="password" autocomplete="new-password" id="password">';
        const old = '<input type="password" autocomplete="current-password" id="oldPassword">';
        const repeat = '<input type="password" autocomplete="new-password" id="repeat">';
        const title = { login: 'Log in', change: 'Change password', reset: 'Reset password' }[kind];
        const target = kind === 'login' ? password : repeat + (kind === 'change' ? old : '') + fresh;
        res.end('<!doctype html><style>input{width:240px;height:24px;display:block;margin:12px}</style>' +
            '<form autocomplete="off" method="post">' + account + target + '<button>' + title + '</button></form>' +
            '<script>window.submissions=0;document.forms[0].onsubmit=event=>{' +
            'event.preventDefault();window.submissions++;event.currentTarget.reset();}</script>');
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    return {
        origin: 'http://127.0.0.1:' + server.address().port,
        close: () => new Promise(resolve => {
            server.close(resolve);
            server.closeAllConnections();
        })
    };
}

function unpack(run) {
    mark('CHECK_TEST_ARCHIVE');
    const { Lab } = require('../m1/browser.cjs');
    const { id, host, extensionId } = require('../m1/identity.cjs');
    const zip = path.join(process.env.M1_OUTPUT, 'keepassxc-browser_' + require('../package.json').version + '_chromium.zip');
    check(stat(zip)?.isFile());
    const files = execute('/usr/bin/unzip', [ '-Z1', zip ]).stdout.toString().trim().split('\n');
    check(files.includes('manifest.json') && files.includes('background/pendingRecovery.js') &&
        files.every(name => !path.isAbsolute(name) && !name.split('/').includes('..') && !name.includes('\\')));
    const listing = execute('/usr/bin/unzip', [ '-Z', '-l', zip ]).stdout.toString();
    check(!/^l[rwx-]{9}\s/m.test(listing));
    run.lab = new Lab(run.root, proxy, run.server);
    const manifest = JSON.parse(fs.readFileSync(path.join(run.lab.extension, 'manifest.json'), 'utf8'));
    const registration = JSON.parse(fs.readFileSync(path.join(run.lab.profile, 'NativeMessagingHosts', host + '.json'), 'utf8'));
    check(extensionId(manifest.key) === id && registration.path === proxy && registration.allowed_origins.length === 1 &&
        registration.allowed_origins[0] === 'chrome-extension://' + id + '/');
    check(fs.readFileSync(path.join(run.lab.extension, 'content/form.js'), 'utf8').includes('pending_step'));
}

async function launch(run, pair = false) {
    mark('TEST_CHROME');
    owner(run);
    // Lab may create the isolated context and then fail its worker checks.
    // The finally block must still close that context, even in that case.
    run.chromeOpen = true;
    await run.lab.launch();
    owner(run, { connected: true });
    if (pair) {
        mark('TEST_ASSOCIATION');
        await until(async () => await run.lab.status() === 'unpaired');
        owner(run, { connected: true });
        const pairing = run.lab.eval(() => keepass.associate(null)).catch(() => null);
        await action(run, 'pair', 'pair', run.label);
        check(await pairing === 2);
    }
    mark('VERIFY_ASSOCIATION');
    await until(async () => await run.lab.status() === 'ready');
    owner(run, { connected: true });
    const fingerprint = await run.lab.eval(async label => {
        const proof = await pendingHost.status();
        if (!pendingHost.isCurrent(proof) || proof.name !== label || proof.multiple ||
            !keepassClient.nativePort || page.settings.debugLogging) return false;
        const hash = proof.hash;
        // Observe the real transport after its synchronous postMessage. Never
        // alter a request, its timing, the returned promise or a native reply.
        const original = keepassClient.postNow;
        let writes = 0;
        let reads = 0;
        function observe(request, ...args) {
            const response = original.call(this, request, ...args);
            if (request.action === 'set-login') ++writes;
            if (request.action === 'get-logins') ++reads;
            return response;
        }
        keepassClient.postNow = observe;
        globalThis.desktopMeasurements = () => keepassClient.postNow === observe ?
            { writes, reads, sameDatabase: keepass.databaseHash === hash } : null;
        return hash.slice(0, 12);
    }, run.label);
    check(typeof fingerprint === 'string' && fingerprint.length === 12 &&
        (!run.fingerprint || fingerprint === run.fingerprint));
    run.fingerprint = fingerprint;
}

async function closeChrome(run) {
    if (!run.lab?.context || !run.chromeOpen) return;
    await run.lab.close();
    run.chromeOpen = false;
    await until(() => !pids('keepassxc-proxy').length);
}

async function state(run) {
    const result = await run.lab.eval(async () => {
        const counters = globalThis.desktopMeasurements?.();
        const data = await chrome.storage.session.get([ 'registration.regular', 'registration.incognito' ]);
        const rows = data['registration.regular'] || [];
        const first = rows[0];
        return { counters, count: rows.length, other: data['registration.incognito']?.length || 0,
            phase: first?.phase, route: first?.route, kind: first?.attempts.at(-1)?.kind,
            ended: first?.attempts.at(-1)?.ended === true, expiresAt: first?.expiresAt,
            acknowledged: first?.acknowledged === true, uuid: first?.uuid || null,
            sinceSend: Number.isFinite(first?.sentAt) ? Date.now() - first.sentAt : null };
    });
    check(result.counters && !result.other && result.count <= 1);
    return result;
}

async function countWrites(run, expected) {
    const current = await state(run);
    check(current.counters.writes === expected && current.counters.sameDatabase);
    return current;
}

async function proxyCheck(run, expected, uuid) {
    owner(run, { connected: true });
    const result = await run.lab.eval(async ({ expected, origin, uuid, label }) => {
        const lookup = await pendingHost.query(origin);
        if (!pendingHost.isCurrent(lookup) || lookup.name !== label ||
            !globalThis.desktopMeasurements?.().sameDatabase || lookup.origin !== origin) return null;
        const records = lookup.entries;
        const match = expected ? records.length === 1 && records[0].username === expected.username &&
            records[0].password === expected.password && records[0].uuid === uuid : records.length === 0;
        return { count: records.length, match, incomplete: !!lookup.needsCheck };
    }, { expected, origin: run.server.origin, uuid, label: run.label });
    check(result);
    return result;
}

async function verifyCopies(run, expected, priorUuid) {
    mark('CLI_REOPEN_AND_PROXY_READ');
    const entry = await diskAfter(run, expected, priorUuid);
    const memory = await proxyCheck(run, expected, entry.uuid);
    check(memory.match && memory.count === 1 && writable(run.primary));
    report('COPIES_VERIFIED', { cliEntries: 1, proxyEntries: memory.count, fileMatch: entry.matches,
        memoryMatch: memory.match, originalUuidChecked: !!priorUuid, history: entry.history });
    return { ...entry, incomplete: memory.incomplete };
}

async function configureFill(run, autoFill, retrieve = true) {
    await run.lab.eval(async flags => {
        const { settings } = await chrome.storage.local.get('settings');
        // Only the new Chrome profile, never managed or daily settings.
        await chrome.storage.local.set({ settings: { ...settings, autoFillSingleEntry: flags.autoFill,
            autoRetrieveCredentials: flags.retrieve, autoFillAndSend: false, autoSubmit: false } });
        await page.initSettings();
    }, { autoFill, retrieve });
}

async function submit(run, kind, credential, { current, repeat = false, expectBanner = false } = {}) {
    mark('FORM_' + kind.toUpperCase());
    owner(run, { connected: true });
    const before = await state(run);
    check(!before.count);
    const tab = await run.lab.context.newPage();
    tab.setDefaultTimeout(10000);
    await tab.goto(run.server.origin + '/' + kind);
    await tab.waitForFunction(() => Array.from(document.querySelectorAll('div')).some(el => el.style.all === 'unset'));
    const fieldsMatch = () => tab.evaluate(({ username, password }) =>
        document.getElementById('account').value === username && document.getElementById('password').value === password,
    credential);
    if (repeat) {
        // No input assignment on this pass. Require the existing upstream
        // automatic fill to supply the exact account and current password.
        await until(fieldsMatch);
    } else {
        await tab.evaluate(({ username, password, old }) => {
            const field = id => document.getElementById(id);
            field('account').value = username;
            field('password').value = password;
            if (field('repeat')) field('repeat').value = password;
            if (field('oldPassword')) field('oldPassword').value = old;
        }, { ...credential, old: current?.password });
        check(await fieldsMatch());
    }
    const prior = await state(run);
    check(prior.count === 0 && prior.counters.writes === before.counters.writes);
    owner(run, { connected: true });
    await tab.locator('button').click();
    check(await tab.evaluate(() => window.submissions === 1 &&
        Array.from(document.querySelectorAll('input')).every(input => input.value === '')));
    if (expectBanner) {
        mark('SINGLE_ORIGINAL_PROMPT');
        const prompt = await require('../m1/banner.cjs').originalPrompt(run.lab, tab);
        check((await state(run)).route === 'banner');
        await prompt.defer();
        await prompt.gone();
    }
    mark('COMMITTED_' + kind.toUpperCase());
    await until(async () => {
        const next = await state(run);
        check(next.counters.writes === prior.counters.writes);
        if (repeat && !next.count && next.counters.reads > prior.counters.reads) return true;
        return next.count === 1 && next.route === 'pending' && next.kind === kind && next.phase === 'idle';
    });
    const committed = await state(run);
    if (committed.count) {
        check(await run.lab.eval(async ({ username, password, origin }) => {
            const data = await chrome.storage.session.get('registration.regular');
            const item = data['registration.regular']?.[0];
            return item?.origin === origin && item.topOrigin === origin && item.attempts.length === 1 &&
                item.username === username && item.password === password;
        }, { ...credential, origin: run.server.origin }));
    }
    await tab.close();
    // tabs.onRemoved commits another revision and refreshes live panels.
    // Don't select a target in the short-lived pre-close projection.
    if (committed.count) {
        await until(async () => {
            const closed = await state(run);
            check(closed.counters.writes === prior.counters.writes);
            return (repeat && !closed.count) || (closed.ended && closed.kind === kind &&
                closed.route === 'pending' && closed.expiresAt === committed.expiresAt);
        });
    }
    return committed;
}

async function panel(run) {
    owner(run, { connected: true });
    // Lab also handles an automatic recovery popup winning the race to
    // open, and verifies its window instead of attaching by URL alone.
    return run.lab.panel();
}

async function review(run, kind, expected) {
    mark('PANEL_REVIEW_' + kind.toUpperCase());
    const snapshot = await state(run);
    check(snapshot.count === 1 && snapshot.route === 'pending' && snapshot.kind === kind && snapshot.ended);
    const ui = await panel(run);
    await ui.has('待保存 · 1');
    await until(() => ui.evaluate(({ kind, username, password, origin, label, phase, expiresAt, fingerprint }) => {
        const root = document.getElementById('recovery');
        const items = root.querySelectorAll('article');
        const card = items[0];
        return !root.hidden && items.length === 1 && card.dataset.kind === kind &&
            card.dataset.phase === phase && Number(card.querySelector('time')?.dataset.deadline) === expiresAt &&
            card.querySelector('strong')?.textContent === origin && card.querySelector('.account')?.textContent === username &&
            root.querySelector('.database')?.textContent.includes(label) &&
            root.querySelector('.database .identifier')?.textContent === fingerprint &&
            !root.textContent.includes(password) && !root.querySelector('input:checked');
    }, { kind, ...expected, origin: run.server.origin, label: run.label,
        phase: snapshot.phase, expiresAt: snapshot.expiresAt, fingerprint: run.fingerprint }));
    if (snapshot.phase === 'failed') await ui.has('明确报告写入失败');
    if (snapshot.phase === 'unknown') await ui.has('写入待核实');
    return ui;
}

// Only browser-generated mouse events can grant consent. No test code calls
// the panel controller, injects authorization, checks a box or edits a token.
async function choose(ui, action, uuid) {
    if (uuid) {
        await until(() => ui.evaluate(({ action, uuid }) => {
            const choices = Array.from(document.querySelectorAll('#recovery article label.choice'));
            const exact = choices.filter(c => c.querySelector('input[type=radio]')?.value === uuid &&
                c.textContent.startsWith(action));
            return exact.length === 1 && !document.querySelector('#recovery input:checked');
        }, { action, uuid }));
        await ui.click('UUID ' + uuid);
        await until(() => ui.evaluate(uuid => {
            const chosen = document.querySelectorAll('#recovery article input[type=radio]:checked');
            return chosen.length === 1 && chosen[0].value === uuid;
        }, uuid));
    }
    const name = uuid ? (action === '更新' ? '确认更新' : '核实并移除') : '确认新增';
    await ui.has(name);
    check(await ui.evaluate(label => {
        const button = document.querySelector('#recovery article .confirmation button');
        return button?.textContent === label && button.disabled;
    }, name));
    return name;
}

async function checkBox(ui, key) {
    const point = await ui.evaluate(key => {
        const input = document.querySelector('#recovery article .confirmation input[data-check="' + key + '"]');
        if (!input || !input.isConnected || input.disabled || input.checked || !input.checkVisibility()) return;
        input.scrollIntoView({ block: 'center', behavior: 'instant' });
        const r = input.getBoundingClientRect();
        const x = r.x + r.width / 2;
        const y = r.y + r.height / 2;
        if (document.elementFromPoint(x, y) === input) return { x, y };
    }, key);
    check(point);
    for (const type of [ 'mousePressed', 'mouseReleased' ]) {
        await ui.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
    }
    check(await ui.evaluate(key => document.querySelector('#recovery input[data-check="' + key + '"]')?.checked, key));
}

async function attest(ui, action, { incomplete = false, retry = false } = {}) {
    const expected = [ 'checked' ];
    if (action === 'update' && incomplete) expected.push('desktopChecked');
    if (retry) expected.push('resolved', 'notWritten');
    const keys = await ui.evaluate(() =>
        Array.from(document.querySelectorAll('#recovery article .confirmation input'), e => e.dataset.check));
    check(expected.join() === keys.join());
    for (const key of keys) {
        check(await ui.evaluate(() => document.querySelector('#recovery .confirmation button')?.disabled));
        await checkBox(ui, key);
    }
    check(await ui.evaluate(() => !document.querySelector('#recovery .confirmation button').disabled));
}

async function panelOpen(run, ui) {
    return (await run.lab.session.send('Target.getTargets')).targetInfos.some(t => t.targetId === ui.target);
}

async function closePanel(run, ui) {
    if (!await panelOpen(run, ui)) return;
    try {
        await ui.close();
    } catch (error) {
        // A native dialog may have closed the action bubble first.
        if (await panelOpen(run, ui)) throw error;
    }
}

async function confirmOnce(run, ui, button, before) {
    mark('EXPLICIT_CONFIRMATION');
    await countWrites(run, before);
    owner(run, { connected: true });
    await ui.click(button);
    await until(async () => {
        const snapshot = await state(run);
        check(snapshot.counters.writes <= before + 1);
        return snapshot.counters.writes === before + 1;
    });
}

async function reconcile(run, kind, credential, uuid, writes, repeated = false) {
    const proved = await verifyCopies(run, credential, uuid);
    await until(async () => {
        const snapshot = await countWrites(run, writes);
        return !snapshot.count || (snapshot.route === 'pending' &&
            snapshot.phase === (repeated ? 'idle' : 'unknown'));
    });
    const saved = await countWrites(run, writes);
    if (saved.count) {
        mark('MATCH_ORIGINAL_UUID');
        check(proved.incomplete && (!uuid || repeated || saved.uuid === uuid));
        const ui = await review(run, kind, credential);
        check(!await ui.visible('确认新增') && !await ui.visible('另行新增独立条目'));
        const button = await choose(ui, '核实匹配', proved.uuid);
        // A 2.8.0 response alone does not prove the URL, reference status
        // or database. The CLI and proxy agreed before the checkbox click.
        await attest(ui, 'verify');
        owner(run, { connected: true });
        await ui.click(button);
        await until(async () => (await countWrites(run, writes)).count === 0);
        await ui.has('当前库已查到匹配条目');
        await closePanel(run, ui);
    } else {
        check(!proved.incomplete);
    }

    mark('REOPEN_PANEL');
    const reopened = await panel(run);
    check(!await reopened.visible(credential.username));
    await closePanel(run, reopened);
    check((await countWrites(run, writes)).count === 0);
    check(matchDisk(run, credential, proved.uuid));
    report('RECONCILED', { writes, entries: 1, pending: 0, priorUuidCompared: !!uuid,
        manualProof: proved.incomplete, repeated });
    return proved;
}

async function firstLogin(run, data) {
    await submit(run, 'login', data, { expectBanner: true });
    const empty = await proxyCheck(run);
    check(empty.match && empty.count === 0 && !disk(run, run.primary).length);
    if (run.other) check(!disk(run, run.other).length);
    const ui = await review(run, 'login', data);
    const button = await choose(ui);
    check(writable(run.primary));
    await attest(ui, 'add');
    check(!disk(run, run.primary).length);
    await confirmOnce(run, ui, button, 0);
    if (run.group === 'picker') {
        mark('CANCEL_REAL_DATABASE_PICKER');
        await action(run, 'picker', 'cancel-picker');
        await until(async () => {
            const result = await countWrites(run, 1);
            return result.count === 1 && result.phase === 'unknown' && result.acknowledged;
        });
        check(!disk(run, run.primary).length && !disk(run, run.other).length);
        check((await proxyCheck(run)).match);
        const verify = await review(run, 'login', data);
        await verify.has('写入待核实');
        check(!await verify.visible('确认新增') && !await verify.visible('确认更新'));
        await verify.click('已核查，移除暂存');
        await until(async () => (await countWrites(run, 1)).count === 0);
        await closePanel(run, verify);
        report('CANCELED_PICKER', { writes: 1, acknowledged: true, entries: 0, otherEntries: 0,
            automaticallyRemoved: false, pendingAfterManualRemoval: 0 });
        return;
    }
    await closePanel(run, ui);
    return reconcile(run, 'login', data, null, 1);
}

async function prepareUpdate(run, kind, next, current, entry, retry = false) {
    const ui = await review(run, kind, next);
    const button = await choose(ui, '更新', entry.uuid);
    const verified = await verifyCopies(run, current, entry.uuid);
    check(verified.incomplete === entry.incomplete);
    const stateBefore = await countWrites(run, run.expectedWrites);
    check(stateBefore.phase === (retry ? 'failed' : 'idle'));
    check(!retry || stateBefore.uuid === entry.uuid);
    await attest(ui, 'update', { incomplete: verified.incomplete, retry });
    return { ui, button };
}

async function normalUpdate(run, kind, current, entry) {
    const next = { username: current.username, password: randomUUID() };
    await submit(run, kind, next, { current });
    let prepared = await prepareUpdate(run, kind, next, current, entry);
    await confirmOnce(run, prepared.ui, prepared.button, run.expectedWrites);
    run.expectedWrites++;

    if ([ 'hold', 'retry', 'readonly' ].includes(run.group)) {
        mark('REAL_UPDATE_DIALOG');
        await until(() => dialogs(run) === 'update');
        await until(async () => {
            const row = await countWrites(run, run.expectedWrites);
            return row.phase === 'waiting' && row.uuid === entry.uuid;
        });
        if (run.group === 'retry') {
            mark('EXPLICIT_FAILURE');
            ax(run, 'cancel-update');
            await until(async () => (await countWrites(run, run.expectedWrites)).phase === 'failed');
            check(matchDisk(run, current, entry.uuid));
            check((await proxyCheck(run, current, entry.uuid)).match);
            await closePanel(run, prepared.ui);
            prepared = await prepareUpdate(run, kind, next, current, entry, true);
            await confirmOnce(run, prepared.ui, prepared.button, run.expectedWrites);
            run.expectedWrites++;
            await until(() => dialogs(run) === 'update');
            report('NEW_CONFIRMATION', { firstFailed: true, priorValueChecked: true, writeAttempts: 2 });
        } else if (run.group === 'hold') {
            mark('HOLD_REAL_DIALOG');
            report('HOLD_REAL_DIALOG', { minimumMs: 31000 });
            const start = performance.now();
            await until(async () => {
                owner(run, { connected: true });
                const row = await countWrites(run, run.expectedWrites);
                check(row.count === 1 && [ 'waiting', 'unknown' ].includes(row.phase) && row.uuid === entry.uuid);
                check(row.phase !== 'unknown' || row.sinceSend >= 30000);
                return performance.now() - start >= 31000 && row.phase === 'unknown';
            }, 40000);
            check(dialogs(run) === 'update' && matchDisk(run, current, entry.uuid));
            report('DIALOG_STILL_OPEN', { heldMs: Math.floor(performance.now() - start),
                unknown: true, unchangedDisk: true, sendsForThisUpdate: 1 });
        } else {
            // Remove write access only after the initial grant and dispatch.
            // DOM and native controls are never asked to lie about access.
            mark('READ_ONLY_DURING_SAVE');
            check(ax(run, 'save-error', '', true).status === 15);
            makeReadOnly(run);
        }
        ax(run, 'save-update', current.username);
    }

    await closePanel(run, prepared.ui);
    if (run.group === 'readonly') {
        mark('READ_ONLY_MEMORY_VS_DISK');
        try {
            // A delayed autosave could briefly leave the old file visible
            // even on writable media. Require the desktop's own error too.
            await until(() => {
                const result = ax(run, 'save-error', '', true);
                check([ 0, 15 ].includes(result.status));
                return result.status === 0;
            });
            await until(async () => (await countWrites(run, run.expectedWrites)).phase === 'unknown');
            const memory = await proxyCheck(run, next, entry.uuid);
            const fileStillOld = Boolean(matchDisk(run, current, entry.uuid));
            check(memory.match && fileStillOld && !writable(run.primary));
            check((await countWrites(run, run.expectedWrites)).count === 1);
            report('READ_ONLY_OBSERVATION', { saveErrorObserved: true, memoryNew: true,
                fileStillOld, pending: 1, duplicateWrites: 0 });
        } finally {
            restorePermissions(run);
        }
        return;
    }
    const updated = await reconcile(run, kind, next, entry.uuid, run.expectedWrites);
    return { data: next, entry: updated };
}

async function duplicateLogin(run, data, entry) {
    mark('UPSTREAM_AUTOFILL');
    await configureFill(run, true);
    try {
        await submit(run, 'login', data, { repeat: true });
        await reconcile(run, 'login', data, entry.uuid, run.expectedWrites, true);
        report('DUPLICATE_LOGIN', { upstreamFill: true, entries: 1, extraWrites: 0 });
    } finally {
        if (!canceled) await configureFill(run, false);
    }
}

async function denyAccess(run, current, entry) {
    mark('RESTART_FOR_ACCESS_DENIAL');
    await closeChrome(run);
    await stopDesktop(run);
    await startDesktop(run, true);
    await launch(run);
    await configureFill(run, false, false);
    const next = { username: current.username, password: randomUUID() };
    await submit(run, 'change', next, { current });
    mark('DENY_REAL_ACCESS');
    await action(run, 'access', 'deny');
    await until(async () => run.lab.eval(() => !Array.from(messageBuffer.values()).some(m => m.action === 'get-logins')));
    // The initial comparison and the popup projection are independent.
    // A second real access request may be raised when opening the panel.
    mark('DENIED_ACCESS_PANEL');
    let ui = await panel(run);
    let denied = 1;
    let reopened = false;
    await until(async () => {
        if (dialogs(run) === 'access') {
            check(denied < 3);
            ax(run, 'deny');
            denied++;
            await until(() => dialogs(run) !== 'access');
        }
        if (!await panelOpen(run, ui)) {
            check(!reopened);
            reopened = true;
            ui = await panel(run);
        }
        return await ui.visible('无法核实条目') || await ui.visible('访问被拒绝');
    }, 25000);
    check(await ui.evaluate(() => {
        const root = document.getElementById('recovery');
        return !root.hidden && !root.querySelector('input[type=radio], .confirmation button') &&
            !Array.from(root.querySelectorAll('button')).some(b => [ '确认新增', '确认更新' ].includes(b.textContent));
    }));
    await closePanel(run, ui);
    check(matchDisk(run, current, entry.uuid));
    const row = await countWrites(run, 0);
    check(row.count === 1 && row.phase === 'idle' && !row.uuid);
    report('DENIED_ACCESS', { dialogObserved: true, denied, blockedPanel: true, pending: 1, writesAfterDenial: 0,
        fileUnchanged: true, originalUuid: true });
}

async function changedTarget(run, current, entry) {
    const next = { username: current.username, password: randomUUID() };
    await submit(run, 'change', next, { current });
    const { ui, button } = await prepareUpdate(run, 'change', next, current, entry);
    if (run.group === 'disconnect') {
        mark('DISCONNECT_BEFORE_AUTHORIZATION');
        await stopDesktop(run);
        await until(async () => await run.lab.status() === 'disconnected');
        await until(async () => !await panelOpen(run, ui) || await ui.visible('连接已断开'));
        const row = await state(run);
        check(row.count === 1 && row.counters.writes === run.expectedWrites);
        await closeChrome(run);
        check(matchDisk(run, current, entry.uuid));
        report('DISCONNECTED', { pending: 1, staleWrites: 0, originalUuid: true, fileUnchanged: true });
        return;
    }

    mark('INDEPENDENT_DESKTOP_EDIT');
    const deleted = run.group === 'delete';
    const replacement = { username: current.username, password: randomUUID() };
    const db = run.primary;
    const target = matchDisk(run, current, entry.uuid);
    check(target && target.path.split('/').every(part => /^[\w .-]+$/.test(part) && ![ '.', '..' ].includes(part)));
    // Only the path of the synthetic entry is passed as a CLI argument.
    // No secret is an argument. Allow the desktop's real file watcher to
    // reload; a CLI change on disk alone is insufficient for this scenario.
    cliRun(run, deleted ? [ 'rm', '-q', db.file, target.path ] : [ 'edit', '-q', '-p', db.file, target.path ],
        db.key + '\n' + (deleted ? '' : replacement.password + '\n'));
    const unchangedEdit = () => deleted ? !disk(run, db).length : !!matchDisk(run, replacement, entry.uuid);
    check(unchangedEdit());
    mark('OBSERVE_RELOADED_TARGET');
    await until(async () => (await proxyCheck(run, deleted ? null : replacement, entry.uuid)).match);
    // If refreshing an association already revoked the old selection, do
    // not fabricate a stale callback or re-check the new form.
    const stillSelected = await ui.evaluate(uuid => {
        const card = document.querySelector('#recovery article');
        return card?.querySelector('input[type="radio"]:checked')?.value === uuid &&
            !!card.querySelector('input[data-check="checked"]:checked') &&
            !!card.querySelector('.confirmation button:enabled');
    }, entry.uuid);
    if (stillSelected) {
        owner(run, { connected: true });
        await ui.click(button);
        await until(() => ui.evaluate(() =>
            !document.querySelector('#recovery article input[type=radio]:checked') &&
            document.getElementById('recovery').textContent.includes('未执行操作')));
    }
    await closePanel(run, ui);
    const snapshot = await countWrites(run, run.expectedWrites);
    check(snapshot.count === 1 && snapshot.phase === 'idle' && unchangedEdit());
    report('TARGET_INVALIDATED', { deleted, staleClickAttempted: !!stillSelected,
        priorSelectionRevoked: !stillSelected, extraWrites: 0, pending: 1, independentEditRetained: true });
}

async function referenceGuard(run, current, entry) {
    // Prepare a real entry reference while only the CLI has the disposable
    // database open. The referenced entry has no URL and is never a target.
    mark('PREPARE_PASSWORD_REFERENCE');
    await closeChrome(run);
    await stopDesktop(run);
    const db = run.primary;
    const target = matchDisk(run, current, entry.uuid);
    check(target && target.path.split('/').every(part => /^[\w .-]+$/.test(part) && ![ '.', '..' ].includes(part)));
    const source = randomUUID();
    cliRun(run, [ 'add', '-q', '-p', db.file, 'M2ReferenceSource' ], db.key + '\n' + source + '\n');
    const seeded = disk(run, db, { ...current, source });
    const parent = seeded.find(row => row.source);
    check(seeded.length === 2 && parent && parent.uuid !== entry.uuid &&
        seeded.some(row => row.uuid === entry.uuid && row.matches));
    const reference = '{REF:P@I:' + parent.uuid.toUpperCase() + '}';
    cliRun(run, [ 'edit', '-q', '-p', db.file, target.path ], db.key + '\n' + reference + '\n');
    const intact = () => {
        const rows = disk(run, db, { username: current.username, password: reference, source });
        return rows.length === 2 && rows.some(row => row.uuid === parent.uuid && row.source) &&
            rows.some(row => row.uuid === entry.uuid && row.matches);
    };
    check(intact());
    await startDesktop(run);
    await launch(run);
    mark('REFERENCE_REQUIRES_DESKTOP_CHECK');
    const resolved = { username: current.username, password: source };
    const visible = await proxyCheck(run, resolved, entry.uuid);
    check(visible.match && visible.incomplete);
    const next = { username: current.username, password: randomUUID() };
    await submit(run, 'change', next, { current: resolved });
    const ui = await review(run, 'change', next);
    await choose(ui, '更新', entry.uuid);
    check(await ui.evaluate(() => {
        const form = document.querySelector('#recovery .confirmation');
        const refusal = form.querySelector('input[data-check="desktopChecked"]');
        return !!refusal && !refusal.checked && refusal.closest('label').textContent.includes('无引用') &&
            form.querySelector('button').disabled;
    }));
    // The resolved value is insufficient to claim "no references". Do not
    // affirm it, submit an update, or claim automatic reference recognition.
    await ui.click('放弃');
    await until(async () => !(await countWrites(run, 0)).count);
    await closePanel(run, ui);
    check(intact());
    report('REFERENCE_GUARD', { manualCheckRequired: true, automaticDetectionTested: false,
        additionalWrites: 0, originalAndSourceIntact: true });
}

async function scenario(run) {
    reserve(run);
    checkTools(run);
    mark('ISOLATED_TEST_DATABASE');
    run.server = await startServer();
    run.primary = database(run, 'Primary');
    if (run.group === 'picker') run.other = database(run, 'Secondary');
    unpack(run);
    await startDesktop(run);
    await launch(run, true);
    const data = { username: randomUUID(), password: randomUUID() };
    const entry = await firstLogin(run, data);
    if (run.group === 'picker') return;
    run.expectedWrites = 1;
    if (run.group === 'deny') return denyAccess(run, data, entry);
    if (run.group === 'reference') return referenceGuard(run, data, entry);
    if ([ 'disconnect', 'concurrent', 'delete' ].includes(run.group)) return changedTarget(run, data, entry);
    if (run.group === 'core') await duplicateLogin(run, data, entry);
    const changed = await normalUpdate(run, 'change', data, entry);
    if (run.group === 'readonly') return;
    let final = changed;
    if (run.group === 'core') {
        final = await normalUpdate(run, 'reset', changed.data, changed.entry);
        await duplicateLogin(run, final.data, final.entry);
    }
    mark('FINAL_REOPEN_AFTER_NORMAL_QUIT');
    check(final.entry.uuid === entry.uuid && (await countWrites(run, run.expectedWrites)).count === 0);
    await closeChrome(run);
    await stopDesktop(run);
    check(matchDisk(run, final.data, entry.uuid));
    report('FINAL_FILE_REOPEN', { entries: 1, originalUuid: true, finalValue: true,
        writes: run.expectedWrites, pending: 0 });
}

async function cleanup(run) {
    cleaning = true;
    let clean = true;
    const tryStep = async fn => {
        try { await fn(); } catch (error) {
            clean = false;
            run.cleanupLine ??= sourceLine(error);
            run.cleanupSwift ??= error?.swiftCode;
        }
    };
    if (!run.guardId) {
        if (run.root) await tryStep(() => {
            check(!run.child && !run.server && !run.primary && !run.lab && !run.markerId);
            checkRoot(run);
            fs.rmSync(run.root, { recursive: true, force: false });
        });
        return clean;
    }
    await tryStep(() => restorePermissions(run));
    await tryStep(() => closeChrome(run));
    await tryStep(() => run.server?.close());
    await tryStep(() => stopDesktop(run));
    if (run.child) {
        run.child.unref();
        clean = false;
    }
    if (clean) {
        await tryStep(() => {
            idle(run);
            check(!run.retirementPending && fs.readdirSync(run.guard).length === 1);
            for (const db of [ run.primary, run.other ].filter(Boolean)) {
                check(same(db.dirId, stat(db.directory)) && same(db.fileId, regular(db.file)));
            }
            checkRoot(run);
            fs.rmSync(run.root, { recursive: true, force: false });
            guardOwned(run);
            fs.unlinkSync(run.marker);
            fs.rmdirSync(run.guard);
        });
    }
    return clean;
}

async function main() {
    const [ flag, group, ...extra ] = process.argv.slice(2);
    const probe = flag === '--probe-session' && process.argv.length === 3;
    const authorized = flag === gate && groups.includes(group) && !extra.length &&
        path.isAbsolute(process.env.M1_OUTPUT || '') && [ '0', '1' ].includes(process.env.M1_HEADLESS || '1');
    if ((!probe && !authorized) || process.platform !== 'darwin' || process.getuid() === 0 ||
        process.getuid() !== process.geteuid()) {
        report('DEFAULT_DENY', { started: false });
        process.exitCode = 2;
        return;
    }

    // No browser traces, screenshots, HAR, video or raw exception output.
    for (const key of [ 'DEBUG', 'PWDEBUG', 'NODE_DEBUG', 'PLAYWRIGHT_DEBUG', 'PLAYWRIGHT_TRACE',
        'PW_TEST_HTML_REPORT_OPEN', 'PW_TEST_TRACE', 'SSLKEYLOGFILE' ]) delete process.env[key];
    process.env.PATH = toolsPath;
    process.env.M1_HEADLESS ??= '1';
    process.umask(0o077);
    for (const signal of [ 'SIGINT', 'SIGTERM', 'SIGHUP' ]) process.on(signal, () => { canceled = true; });
    process.on('unhandledRejection', () => { canceled = true; });
    const run = { group };
    let completed = false;
    let clean = false;
    let locked = false;
    try {
        prepareSession(run);
        if (!probe) {
            run.label = 'M2-' + randomBytes(8).toString('hex');
            report('START_' + group.toUpperCase(), { headless: process.env.M1_HEADLESS === '1' });
            await scenario(run);
        }
        completed = !canceled;
    } catch (error) {
        locked = error?.swiftCode === 38;
        const reason = locked ? 'SESSION_LOCKED' : (probe || error?.swiftCode === 39 ? 'SESSION_UNKNOWN' : stage);
        report(reason, { ok: false, interrupted: canceled, line: sourceLine(error),
            ...(Number.isSafeInteger(error?.swiftCode) && { swiftCode: error.swiftCode }) });
    } finally {
        clean = await cleanup(run);
        report('CLEANUP', { clean, recoveryRequired: !clean, ...(!clean && { line: run.cleanupLine ?? 0 }),
            ...(Number.isSafeInteger(run.cleanupSwift) && { swiftCode: run.cleanupSwift }) });
    }
    const passed = completed && clean && !canceled && !run.abnormalExit && !run.dialogFailure;
    if (probe) {
        if (passed) report('SESSION_READY', { started: false });
        else process.exitCode = !clean ? 1 : (locked ? 2 : 3);
        return;
    }
    report('RESULT_' + group.toUpperCase(), { passed });
    if (!passed) process.exitCode = 1;
}

if (require.main === module) {
    main().catch(error => {
        report('INCOMPLETE', { passed: false, recoveryRequired: true, line: sourceLine(error) });
        process.exitCode = 1;
    });
}
