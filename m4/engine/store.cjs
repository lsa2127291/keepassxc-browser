'use strict';

// One OS-managed SQLite writer per device. A killed process drops its lock.
// The *intent* to rename directories commits before any of those renames.
// Another invocation can therefore finish a switch even after SIGKILL.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { ROOT, contains } = require('../../m3/release/contract.cjs');
const { check } = require('../../m3/release/archive.cjs');

const exists = file => !!fs.lstatSync(file, { throwIfNoEntry: false });
const absolute = file => typeof file === 'string' && path.isAbsolute(file) && !/[\0\r\n]/.test(file);
const canonical = file => fs.realpathSync.native(file);
const identity = stat => String(stat.dev) + ':' + String(stat.ino);

function directory(file) {
    check(absolute(file) && fs.lstatSync(file).isDirectory(), 'directory');
    return canonical(file);
}

function device(file, create = false) {
    check(absolute(file), 'device');
    const root = path.join(canonical(path.dirname(file)), path.basename(file));
    check(!contains(ROOT, root) && !contains(root, ROOT), 'device');
    if (create && !exists(root)) fs.mkdirSync(root, { mode: 0o700 });
    const stat = fs.lstatSync(root);
    check(stat.isDirectory() && path.relative(root, canonical(root)) === '' &&
        (process.platform === 'win32' || stat.uid === process.getuid()), 'device');
    if (create) {
        check(!fs.readdirSync(root).length, 'device-not-empty');
        if (process.platform !== 'win32') fs.chmodSync(root, 0o700);
    } else check(process.platform === 'win32' || !(stat.mode & 0o077), 'private-device');
    return root;
}

function syncDir(dir) {
    if (process.platform === 'win32') return; // Windows does not expose directory fsync through Node.
    const fd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function write(file, data, mode = 0o600) {
    const fd = fs.openSync(file, 'wx', mode);
    try {
        fs.writeFileSync(fd, data);
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
}

function replace(root, name, data) {
    const tmp = path.join(root, '.write-' + randomUUID());
    write(tmp, data);
    fs.renameSync(tmp, path.join(root, name));
    syncDir(root);
}

// Refuse links, junctions and hard links. Recheck the *open* file as well as
// the directory entry. Bound reads even if a source file grows while copied.
function read(file, limit = 65536) {
    const meta = fs.lstatSync(file);
    check(meta.isFile() && meta.nlink === 1 && meta.size > 0 && meta.size <= limit, 'file');
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
        const stat = fs.fstatSync(fd);
        check(stat.isFile() && stat.nlink === 1 && identity(stat) === identity(meta) && stat.size === meta.size, 'file');
        const bytes = Buffer.alloc(stat.size);
        for (let offset = 0; offset < bytes.length;) {
            const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
            check(count, 'file');
            offset += count;
        }
        check(fs.fstatSync(fd).size === stat.size, 'file');
        return bytes;
    } finally {
        fs.closeSync(fd);
    }
}

function open(root) {
    const file = path.join(root, 'device.sqlite');
    for (const suffix of ['', '-journal', '-wal', '-shm']) {
        const stat = fs.lstatSync(file + suffix, { throwIfNoEntry: false });
        if (suffix || stat) {
            check(!stat || stat.isFile() && stat.nlink === 1, 'database');
        } else throw Error('uninitialized');
    }
    const db = new DatabaseSync(file, { timeout: 6000, enableDoubleQuotedStringLiterals: false });
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON');
    return db;
}

function create(root, state) {
    if (process.platform === 'darwin') require('./mac-volume.cjs').bind(state);
    write(path.join(root, 'device.sqlite'), Buffer.alloc(0));
    const db = open(root);
    try {
        db.exec('CREATE TABLE device (id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL) STRICT');
        db.prepare('INSERT INTO device VALUES(1,?)').run(JSON.stringify(state));
    } finally {
        db.close();
    }
    syncDir(root);
}

function access(location, action, readOnly, startup) {
    const root = device(location);
    const db = open(root);
    try {
        db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
        const original = db.prepare('SELECT state FROM device WHERE id=1').get().state;
        const state = JSON.parse(original);
        check(state.schema === 1 && state.root === root, 'device');
        if (startup && process.platform === 'darwin') require('./mac-volume.cjs').bind(state);
        check(state.identity === identity(fs.statSync(root)), 'device');
        const result = action(state);
        check(!result?.then, 'async-transaction');
        const next = JSON.stringify(state);
        check(!readOnly || original === next, 'read-only');
        if (original !== next) db.prepare('UPDATE device SET state=? WHERE id=1').run(next);
        db.exec('COMMIT');
        return result;
    } finally {
        db.close();
    }
}

function transaction(location, action, readOnly = false) {
    return access(location, action, readOnly, false);
}

function startWatch(location) {
    return access(location, state => !!state.repository, process.platform !== 'darwin', true);
}

module.exports = { absolute, exists, identity, directory, device, syncDir, read, write, replace, create, transaction,
    startWatch };
