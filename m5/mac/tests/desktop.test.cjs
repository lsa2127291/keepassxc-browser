'use strict';

// The guarded native process and desktop CLI never run here. All process,
// lock, socket and executable identities in the host tests are in memory.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createHash } = require('node:crypto');
const { adapter } = require('../desktop.cjs');
const { origin } = require('../materials.cjs');
const { id } = require('../../../m1/identity.cjs');
const root = path.join(path.parse(process.execPath).root, 'private', 'tmp', 'kpxc-m2-abc123');

function fixture(version) {
    const tmp = path.resolve('os-temp');
    const bin = path.join(root, 'KeePassXC.app', 'Contents', 'MacOS');
    const proxy = path.join(bin, 'keepassxc-proxy');
    const executable = Buffer.from('test-object');
    const socketName = 'org.keepassxc.KeePassXC.BrowserServer';
    const name = version === '2.7.12' ? root : tmp;
    const id = ino => ({ dev: '2', ino: String(ino) });
    const state = { root, version, rootId: id(10), marker: id(11), proxy: id(12),
        driver: 100, desktop: 101, browser: path.resolve('test', 'Chrome'), lock: path.join(root, 'test.lock'),
        lockId: id(13), socket: path.join(name, socketName), socketId: id(14),
        proxySha: createHash('sha256').update(executable).digest('hex') };
    const marker = path.join(tmp, 'kpxc-m2-desktop.active', 'run');
    const info = (ino, type = 'file') => ({ dev: 2n, ino: BigInt(ino), uid: 123n, nlink: 1n, mode: 0o700n,
        isDirectory: () => type === 'dir', isSocket: () => type === 'socket' });
    const files = new Map([[root, info(10, 'dir')], [marker, info(11)], [proxy, info(12)],
        [state.lock, info(13)], [state.socket, info(14, 'socket')]]);
    const values = new Map([[proxy, executable], [marker, path.basename(root)], [state.lock, '101\n']]);
    const fake = {
        lstatSync: name => files.get(name),
        realpathSync: { native: value => value },
        readlinkSync: () => 'host-102',
        readFileSync: name => values.get(name)
    };
    const procs = new Map([
        [102, '100 123 ' + state.browser + ' --user-data-dir=' + path.join(root, 'profile') + ' --remote-debugging-pipe'],
        [101, '100 123 ' + [path.join(bin, 'KeePassXC'), '--config', path.join(root, 'settings.ini'),
            '--localconfig', path.join(root, 'local.ini'), '--pw-stdin', path.join(root, 'Primary', 'M2-Primary.kdbx')].join(' ')]
    ]);
    const local = { 'node:fs': fake, 'node:path': path, 'node:crypto': { createHash },
        'node:child_process': { execFileSync(program, args) {
            if (path.basename(program) === 'getconf') return Buffer.from(tmp);
            assert.equal(path.basename(program), 'ps');
            return Buffer.from(procs.get(Number(args[2])));
        } } };
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'proxy-guard.cjs'), 'utf8'), {
        module, __dirname: root, process: { getuid: () => 123, ppid: 102 },
        require: name => { assert.ok(Object.hasOwn(local, name)); return local[name]; }
    });
    return { check: module.exports.check, state, procs, files, values, fake, proxy, marker,
        other: path.join(name === root ? tmp : root, socketName) };
}

for (const version of ['2.7.12', '2.8.0']) {
    test('native host ' + version + ' requires the designated socket and fails closed on ownership drift', () => {
        const attempt = lab => {
            lab.state.origin = origin(id);
            return lab.check(lab.state, origin(id), [origin(id)]);
        };
        const clean = fixture(version);
        assert.equal(attempt(clean), clean.proxy);
        for (const mutate of [
            ({ files, state }) => { files.get(state.socket).ino++; },
            ({ files, state }) => { files.get(state.socket).uid++; },
            ({ files, state }) => { files.get(state.lock).nlink++; },
            ({ values, state }) => values.set(state.lock, '102\n'),
            ({ files, state, other }) => files.set(other, files.get(state.socket)),
            ({ files, state, other }) => {
                files.set(other, files.get(state.socket));
                files.delete(state.socket);
                state.socket = other;
            },
            ({ values, proxy }) => values.set(proxy, Buffer.from('different')),
            ({ values, marker }) => values.set(marker, 'another-run'),
            ({ fake }) => { fake.readlinkSync = () => 'host-103'; },
            ({ procs }) => procs.set(101, procs.get(101).replace('100 123', '99 123')),
            ({ procs }) => procs.set(102, procs.get(102).replace('profile', 'other')),
            ({ procs }) => procs.set(102, procs.get(102).replace('100 123', '100 124'))
        ]) {
            const lab = fixture(version);
            mutate(lab);
            assert.throws(() => attempt(lab));
        }
    });
}

function database() {
    const { d } = adapter(root);
    const dir = path.join(root, 'Primary');
    const directoryId = { isDirectory: () => true };
    const db = { directory: dir, file: path.join(dir, 'test'), dirId: directoryId };
    const current = { dev: 100n, ino: 1n, size: 15n, ctimeNs: 24n, mtimeNs: 26n };
    const run = { root, server: { origin: 'http://127.0.0.1' }, env: {}, d: {
        privateRoots() {}, disk: d.disk, parseExport: d.parseExport, same: (a, b) => a === b,
        stat: name => name === dir && directoryId,
        regular: name => { assert.equal(name, db.file); return { ...current }; }
    } };
    const xml = byte => Buffer.from('<KeePassFile><Root><Group><UUID>' +
        Buffer.alloc(16, byte).toString('base64') + '</UUID></Group></Root></KeePassFile>');
    return { run, db, current, xml };
}

test('a replaced export is discarded and only an authenticated, stable root is adopted', () => {
    const { run, db, current, xml } = database();
    let calls = 0;
    const outputs = [];
    run.d.cliRun = (_, args) => {
        assert.equal(args[0], 'export');
        ++calls;
        if (calls === 1) ++current.ino;
        const body = xml(calls);
        outputs.push(body);
        return body;
    };
    assert.deepEqual(run.d.disk(run, db), []);
    assert.equal(calls, 2);
    assert.equal(db.rootUuid, '02'.repeat(16));
    assert.equal(db.fileId.ino, 2n);
    assert.ok(outputs.every(buffer => buffer.every(value => value === 0)));
    assert.throws(() => run.d.disk(run, db), /database-substitution/);
    assert.equal(calls, 3);
});

test('repeated replacement has a finite read budget and a failed CLI never triggers another operation', () => {
    const { run, db, current, xml } = database();
    let calls = 0;
    run.d.cliRun = () => { ++calls; ++current.mtimeNs; return xml(1); };
    assert.throws(() => run.d.disk(run, db), /unstable-export/);
    assert.equal(calls, 4);
    assert.equal(db.fileId, undefined);
    assert.equal(db.rootUuid, undefined);
    run.d.cliRun = () => { ++calls; throw Error('command-refused'); };
    assert.throws(() => run.d.disk(run, db), /command-refused/);
    assert.equal(calls, 5);
});
