'use strict';

// Exercise the real runner in a VM. Its entire filesystem, timer, child
// process and macOS helper are in memory. No application, process list,
// user session, database, socket or accessibility service is contacted.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync, mkdtempSync, rmSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const filename = path.join(__dirname, '../desktop.cjs');
const source = readFileSync(filename, 'utf8');
const script = new vm.Script(source + `
    ({ main, prepareSession, reserve, startDesktop, stopDesktop, cleanup,
        configure: fn => { scenario = fn; } })
`, { filename });
const full = [ '--run-isolated-macos', 'core' ];
const probe = [ '--probe-session' ];
const root = '/private/tmp/kpxc-m2-abc123';
const system = '/synthetic';
const guard = system + '/kpxc-m2-desktop.active';
const gui = '/Applications/KeePassXC.app/Contents/MacOS/KeePassXC';

function fixture(options = {}) {
    const reports = [];
    const calls = [];
    const files = new Map();
    let inode = 10n;
    let now = 0;
    let child;
    let live = false;
    let launch;
    let run;
    let next = 0;
    const process = {
        platform: 'darwin', pid: 1000, getuid: () => 501, geteuid: () => 501,
        argv: [ 'node', 'desktop.cjs', ...(options.args || full) ],
        env: { M1_OUTPUT: '/fixture', DYLD_INSERT_LIBRARIES: 'ignored', QT_PLUGIN_PATH: 'ignored' },
        on() {}, umask() {}, exitCode: 0
    };
    function put(file, type = 'file', data = '') {
        const row = {
            uid: 501n, dev: 1n, ino: inode++, mode: 0o700n, nlink: 1n, data,
            isFile: () => type === 'file', isSocket: () => type === 'socket', isDirectory: () => type === 'dir'
        };
        files.set(file, row);
        return row;
    }
    put(system, 'dir');
    const fs = {
        lstatSync: file => files.get(file),
        realpathSync: file => file,
        mkdirSync(file) {
            assert.ok(!files.has(file));
            put(file, 'dir');
        },
        mkdtempSync(prefix) {
            const name = prefix + (prefix === '/private/tmp/kpxc-m2-' ? 'abc123' : String(++next));
            fs.mkdirSync(name);
            return name;
        },
        writeFileSync(file, data) { put(file, 'file', data); },
        readFileSync: file => files.get(file).data,
        readdirSync: file => [ ...files.keys() ].filter(name => path.dirname(name) === file).map(name => path.basename(name)),
        writeSync(fd, line) {
            assert.equal(fd, 1);
            const record = JSON.parse(line);
            assert.match(record.stage, /^[A-Z0-9_]+$/);
            for (const [ key, value ] of Object.entries(record)) {
                if (key !== 'stage') assert.ok(Number.isSafeInteger(value) || typeof value === 'boolean');
            }
            reports.push(record);
        },
        renameSync(file, to) {
            if (file === run[options.substituteDuringRename]) put(file, 'socket');
            files.set(to, files.get(file));
            files.delete(file);
        },
        unlinkSync(file) { assert.ok(files.delete(file)); },
        rmdirSync(file) {
            assert.ok(!Array.from(files.keys()).some(f => f.startsWith(file + '/')));
            assert.ok(files.delete(file));
        },
        rmSync(file) {
            assert.equal(file, root);
            for (const name of files.keys()) if (name === file || name.startsWith(file + '/')) files.delete(name);
        }
    };
    function finish(code, signal) {
        child.exitCode = code;
        child.signalCode = signal;
        live = false;
        if (!options.noExitEvent) child.emit('exit', code, signal);
    }
    function spawn(program, args, opts) {
        assert.equal(program, gui);
        assert.ok(!live);
        calls.push('spawn');
        launch = opts;
        child = Object.assign(new EventEmitter(), {
            pid: 2333, killed: false, exitCode: null, signalCode: null, spawnfile: program,
            spawnargs: [ program, ...args ], stdin: Object.assign(new EventEmitter(), { end() {} }),
            unref() { calls.push('unref'); }
        });
        live = true;
        put(run.lock, 'file', child.pid + '\n');
        put(run.socket, 'socket');
        put(run.localSocket, 'socket');
        return child;
    }
    function spawnSync(program, args) {
        const result = (status = 0, stdout = '') => ({ status, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) });
        if (program === '/usr/bin/xcrun') {
            calls.push('compile');
            if (options.compileError) return result(1);
            put(args.at(-1));
            return result();
        }
        if (program === '/usr/bin/pgrep') {
            calls.push('pgrep');
            if (args[1] !== 'KeePassXC') return result(1);
            if (options.daily) return result(0, '3888');
            return live ? result(0, String(child.pid)) : result(1);
        }
        if (program === '/usr/bin/getconf') return result(0, system);
        if (program === '/bin/ps') {
            assert.ok(live && args.includes(String(child.pid)));
            return result(0, process.pid + ' 501 ' + child.spawnargs.join(' '));
        }
        assert.equal(program, root + '/desktop-ax');
        const name = args[0];
        calls.push(name);
        if (name === 'session') {
            assert.equal(args.length, 1);
            return result(options.session || 0);
        }
        assert.equal(args[1], String(child.pid));
        assert.equal(args[2], run.lock);
        if (name === 'gone') return result(live || options.pidReused ? 40 : 0);
        assert.ok(live);
        if (name === 'peer') return result(options.peer || 0);
        if (name === 'ready') return result(now < (options.windowDelay || 0) ? 6 : 0);
        if (name === 'activate') return result();
        if (name === 'inspect') return result(options.lockDuringQuit ? 38 : 0, '0 0 0 0\n');
        if (name === 'quit-menu' && options.lockDuringQuit) return result(38);
        if (name === 'quit-menu' && options.menu) return result(options.menu);
        assert.ok(name === 'quit-menu' || name === 'quit');
        if (!options.staysAlive) {
            const [ code, signal ] = options.exit || [ 0, null ];
            finish(code, signal);
            options.afterExit?.({ run, files, put, child });
        }
        return result();
    }
    const modules = {
        'node:fs': fs, 'node:path': path, 'node:http': {}, 'node:os': { userInfo: () => ({ username: 'fixture' }) },
        'node:crypto': { randomBytes: () => Buffer.alloc(8) }, 'node:child_process': { spawn, spawnSync },
        'node:timers/promises': { async setTimeout(ms) { now += ms; } }
    };
    const api = script.runInNewContext({
        __filename: filename, __dirname: path.dirname(filename), Buffer, process, performance: { now: () => now },
        module: {}, require(name) { assert.ok(Object.hasOwn(modules, name)); return modules[name]; }
    });
    async function setup(target = { group: 'core' }) {
        run = target;
        if (!run.root) api.prepareSession(run);
        api.reserve(run);
        const directory = root + '/Primary';
        const file = directory + '/M2-Primary.kdbx';
        run.primary = { directory, file, dirId: put(directory, 'dir'), fileId: put(file), key: '' };
        await api.startDesktop(run);
    }
    return { api, process, options, files, reports, calls, put, setup, finish, get run() { return run; },
        get launch() { return launch; }, get child() { return child; } };
}

test('desktop refuses by default and on invalid invocation before any process or file operation', async () => {
    for (const args of [ [], [ '--run-isolated-macos' ], [ ...full, 'extra' ], [ '--probe-session', 'core' ] ]) {
        const f = fixture({ args });
        await f.api.main();
        assert.equal(f.process.exitCode, 2);
        assert.deepEqual(f.reports, [ { stage: 'DEFAULT_DENY', started: false } ]);
        assert.equal(f.calls.length, 0);
        assert.equal(f.files.size, 1);
    }
});

test('probe never enumerates or interacts with a daily instance, even on compile failure', async () => {
    for (const [ status, code, stage ] of [ [ 0, 0, 'SESSION_READY' ], [ 38, 2, 'SESSION_LOCKED' ],
        [ 39, 3, 'SESSION_UNKNOWN' ], [ -1, 3, 'SESSION_UNKNOWN' ] ]) {
        const f = fixture({ args: probe, daily: true, session: status, compileError: status < 0 });
        delete f.process.env.M1_OUTPUT;
        await f.api.main();
        assert.equal(f.process.exitCode, code);
        assert.ok(f.reports.some(row => row.stage === stage));
        assert.deepEqual(f.calls, status < 0 ? [ 'compile' ] : [ 'compile', 'session' ]);
        assert.deepEqual([ ...f.files.keys() ], [ system ]);
    }
});

test('locked, unconfirmed, or occupied session never gets a guard, test database or GUI', async () => {
    for (const options of [ { session: 38 }, { session: 39 }, { daily: true } ]) {
        const f = fixture(options);
        await f.api.main();
        assert.equal(f.process.exitCode, 1);
        assert.equal(f.reports.at(-1).passed, false);
        assert.equal(f.reports.at(-2).clean, true);
        assert.deepEqual(f.calls, [ 'compile', 'session', ...(options.daily ? [ 'pgrep' ] : []) ]);
        assert.deepEqual([ ...f.files.keys() ], [ system ]);
    }
});

test('direct isolated launch, one targeted activation, then Qt menu first and cleanup', async () => {
    const f = fixture({ windowDelay: 2000 });
    await f.setup();
    assert.equal(f.launch.detached, false);
    assert.equal(f.launch.cwd, root);
    assert.equal(f.launch.env.HOME, root);
    assert.equal(f.launch.env.TMPDIR, root + '/');
    for (const key of [ 'CFFIXED_USER_HOME', 'DYLD_INSERT_LIBRARIES', 'QT_PLUGIN_PATH' ]) {
        assert.equal(f.launch.env[key], undefined);
    }
    assert.deepEqual(f.child.spawnargs, [ gui, '--config', f.run.config, '--localconfig', f.run.local,
        '--pw-stdin', f.run.primary.file ]);
    assert.equal(f.calls.filter(name => name === 'activate').length, 1);
    assert.equal(f.calls.filter(name => name === 'peer').length, 1);
    assert.equal(await f.api.cleanup(f.run), true);
    assert.ok(f.calls.includes('quit-menu') && !f.calls.includes('quit'));
    assert.ok(f.reports.some(row => row.stage === 'DESKTOP_EXIT' && row.normal && row.requested));
    assert.deepEqual([ ...f.files.keys() ], [ system ]);
});

test('a session lock between the initial probe and GUI startup prevents launch', async () => {
    const f = fixture();
    const run = { group: 'core' };
    f.api.prepareSession(run);
    f.options.session = 38;
    await assert.rejects(f.setup(run), { swiftCode: 38 });
    assert.ok(!f.calls.includes('spawn'));
    assert.equal(await f.api.cleanup(run), true);
    assert.deepEqual([ ...f.files.keys() ], [ system ]);
});

test('signal, nonzero or missing exit code fails acceptance but verified artifacts are disposed', async () => {
    for (const options of [ { exit: [ null, 'SIGTERM' ] }, { exit: [ 6, null ] }, { exit: [ null, null ] },
        { lockDuringQuit: true, exit: [ null, 'SIGTERM' ] } ]) {
        const f = fixture(options);
        f.api.configure(f.setup);
        await f.api.main();
        assert.equal(f.process.exitCode, 1);
        assert.equal(f.reports.at(-1).passed, false);
        assert.equal(f.reports.at(-2).clean, true);
        assert.ok(f.reports.some(row => row.stage === 'DESKTOP_EXIT' && !row.normal && row.requested));
        assert.ok(f.calls.includes('gone'));
        if (options.lockDuringQuit) assert.ok(f.calls.indexOf('quit-menu') < f.calls.indexOf('quit'));
        else assert.ok(!f.calls.includes('quit'));
        assert.deepEqual([ ...f.files.keys() ], [ system ]);
    }
});

test('verified zero exit is successful even if the application already removed all endpoints', async () => {
    const f = fixture({ afterExit: ({ run, files }) => {
        for (const file of [ run.lock, run.socket, run.localSocket ]) files.delete(file);
    } });
    f.api.configure(f.setup);
    await f.api.main();
    assert.equal(f.process.exitCode, 0);
    assert.equal(f.reports.at(-1).passed, true);
    assert.equal(f.reports.at(-2).clean, true);
    assert.ok(f.calls.includes('gone'));
    assert.ok(!f.reports.some(row => row.stage.startsWith('RETIRED_')));
    assert.deepEqual([ ...f.files.keys() ], [ system ]);
});

test('a failed startup with a verified peer and no AX window still reclaims proven leftovers', async () => {
    const f = fixture({ windowDelay: Infinity, menu: 6, exit: [ null, 'SIGTERM' ] });
    f.api.configure(f.setup);
    await f.api.main();
    assert.ok(f.reports.some(row => row.stage === 'OWNED_AX_WINDOW' && row.swiftCode === 6));
    assert.equal(f.reports.at(-1).passed, false);
    assert.equal(f.reports.at(-2).clean, true);
    assert.deepEqual([ ...f.files.keys() ], [ system ]);
});

test('unexpected exit during the scenario is a failure even when the kernel confirms death', async () => {
    const f = fixture();
    await f.setup();
    f.finish(0, null);
    await assert.rejects(f.api.stopDesktop(f.run));
    assert.equal(f.run.abnormalExit, true);
    assert.equal(f.run.child, undefined);
    assert.ok(!f.calls.includes('quit-menu') && !f.calls.includes('quit'));
    assert.equal(await f.api.cleanup(f.run), true);
    assert.deepEqual([ ...f.files.keys() ], [ system ]);
});

test('live or reused PID, missing child event and unknown modal retain all objects, with no escalation', async () => {
    for (const options of [ { staysAlive: true }, { pidReused: true }, { noExitEvent: true }, { menu: 42 } ]) {
        const f = fixture(options);
        await f.setup();
        assert.equal(await f.api.cleanup(f.run), false);
        assert.ok(f.calls.includes('unref'));
        assert.equal(f.calls.filter(name => name === 'quit-menu').length, 1);
        assert.ok(!f.calls.includes('quit'));
        for (const file of [ guard, root, f.run.marker, f.run.lock, f.run.socket, f.run.primary.file ]) {
            assert.ok(f.files.has(file));
        }
    }
});

test('replacement inode, wrong lock contents, missing peer proof or changed marker blocks disposal', async () => {
    for (const mutate of [
        ({ run, put }) => put(run.socket, 'socket'),
        ({ run, put }) => put(run.localSocket, 'socket'),
        ({ run, put, child }) => put(run.lock, 'file', String(child.pid)),
        ({ run, put }) => put(run.marker, 'file', path.basename(root)),
        ({ run, files }) => { files.get(run.lock).data = '77'; },
        ({ run, files }) => { files.get(run.socket).nlink = 2n; },
        ({ child }) => { child.exitCode = 9; },
        ({ run }) => { run.launchHandle = {}; },
        ({ run }) => { delete run.socketId; },
        ({ run }) => { run.absentAtLaunch.clear(); }
    ]) {
        const f = fixture({ afterExit: mutate });
        await f.setup();
        assert.equal(await f.api.cleanup(f.run), false);
        assert.ok(!f.reports.some(row => row.stage.startsWith('RETIRED_')));
        for (const file of [ guard, root, f.run.marker, f.run.lock, f.run.socket, f.run.localSocket ]) {
            assert.ok(f.files.has(file));
        }
    }
});

test('a substituted test database is preserved under its guard, even after verified exit', async () => {
    const f = fixture({ afterExit: ({ run, put }) => put(run.primary.file) });
    await f.setup();
    assert.equal(await f.api.cleanup(f.run), false);
    assert.ok(f.files.has(guard) && f.files.has(f.run.primary.file));
});

test('a race during quarantine preserves the substituted object and marker even on a second cleanup', async () => {
    for (const [ field, parent ] of [ [ 'socket', guard ], [ 'localSocket', root ] ]) {
        const f = fixture({ substituteDuringRename: field });
        await f.setup();
        await assert.rejects(f.api.stopDesktop(f.run));
        assert.equal(await f.api.cleanup(f.run), false);
        assert.ok(f.files.has(f.run.marker));
        assert.ok([ ...f.files.keys() ].some(file => file.startsWith(parent + '/retired-') && file.endsWith('/object')));
        assert.ok(f.files.has(f.run.primary.file));
    }
});

test('an ambiguous menu result never leads to a second request or a different exit method', async () => {
    const f = fixture({ menu: 36 });
    await f.setup();
    await assert.rejects(f.api.stopDesktop(f.run));
    assert.equal(await f.api.cleanup(f.run), false);
    assert.equal(f.calls.filter(name => name === 'quit-menu').length, 1);
    assert.ok(!f.calls.includes('quit'));
    assert.ok(f.files.has(f.run.marker) && f.files.has(f.run.primary.file));
});

// Compile only the pure classifier and the PID check. Use exclusively
// synthetic dictionaries and the test program's own PID and child. Never
// run the real helper or query the WindowServer, IORegistry or other apps.
test('Swift classifier requires consistent console records and the kernel confirms only a reaped test child', {
    skip: process.platform !== 'darwin'
}, () => {
    const { spawnSync } = require('node:child_process');
    const swift = readFileSync(path.join(__dirname, '../desktop-ax.swift'), 'utf8');
    const start = swift.indexOf('func classifySession(');
    const end = swift.indexOf('func sessionStatus()');
    assert.ok(start >= 0 && end > start);
    const classifier = swift.slice(start, end);
    assert.doesNotMatch(classifier, /CGSessionCopyCurrentDictionary|IORegistry|AXUIElement|NSRunningApplication/);
    const code = `
import Foundation
import CoreGraphics
${classifier}
if CommandLine.arguments.count == 2 { exit(7) }
let active: [String: Any] = [kCGSessionUserIDKey: 501, kCGSessionOnConsoleKey: true, kCGSessionLoginDoneKey: true]
func changed(_ key: String, _ value: Any?) -> [String: Any] {
    var other = active
    other[key] = value
    return other
}
func expect(_ condition: Bool) { if !condition { exit(1) } }
let locked = changed("CGSSessionScreenIsLocked", true)
let explicit = changed("CGSSessionScreenIsLocked", false)
let other = changed(kCGSessionUserIDKey, 502)
let sessionA = changed("CGSSessionUniqueSessionUUID", "11111111-1111-4111-8111-111111111111")
let sessionB = changed("CGSSessionUniqueSessionUUID", "22222222-2222-4222-8222-222222222222")
expect(classifySession(active, users: [active], uid: 501) == 0)
expect(classifySession(explicit, users: [explicit], uid: 501) == 0)
expect(classifySession(sessionA, users: [sessionA], uid: 501) == 0)
expect(classifySession(sessionA, users: [sessionB], uid: 501) == 39)
expect(classifySession(locked, users: [active], uid: 501) == 38)
expect(classifySession(active, users: [locked], uid: 501) == 38)
expect(classifySession(active, users: [active, other], uid: 501) == 39)
expect(classifySession(nil, users: [active], uid: 501) == 39)
expect(classifySession(active, users: nil, uid: 501) == 39)
expect(classifySession(active, users: [active], uid: 0) == 39)
for invalid in [other, changed(kCGSessionLoginDoneKey, false), changed(kCGSessionOnConsoleKey, false),
                changed(kCGSessionOnConsoleKey, nil), changed(kCGSessionUserIDKey, "501"),
                changed("CGSSessionScreenIsLocked", "no"), changed("CGSSessionScreenLockedTime", 100)] {
    expect(classifySession(invalid, users: [active], uid: 501) == 39)
    expect(classifySession(active, users: [invalid], uid: 501) == 39)
}
expect(!pidIsGone(getpid()) && !pidIsGone(0))
let child = Process()
child.executableURL = URL(fileURLWithPath: CommandLine.arguments[0])
child.arguments = ["fixture"]
do { try child.run() } catch { exit(2) }
let target = child.processIdentifier
child.waitUntilExit()
expect(child.terminationStatus == 7 && pidIsGone(target))
`;
    const temp = mkdtempSync('/private/tmp/kpxc-m2-fixture-');
    const binary = path.join(temp, 'classify');
    const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: temp, CFFIXED_USER_HOME: temp, TMPDIR: temp + '/' };
    try {
        const compile = spawnSync('/usr/bin/xcrun', [ '--sdk', 'macosx', 'swiftc', '-warnings-as-errors',
            '-module-cache-path', path.join(temp, 'modules'), '-o', binary, '-' ],
        { env, input: code, timeout: 120000, stdio: [ 'pipe', 'ignore', 'ignore' ] });
        assert.equal(compile.status, 0, 'Synthetic classifier compilation failed');
        const result = spawnSync(binary, [], { env, timeout: 10000, stdio: 'ignore' });
        assert.equal(result.status, 0, 'Synthetic classifier rejected a test expectation');
    } finally {
        rmSync(temp, { recursive: true, force: false });
    }
});
