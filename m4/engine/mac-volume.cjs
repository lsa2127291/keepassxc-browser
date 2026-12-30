'use strict';

// APFS can assign a different st_dev at boot. Only initialization and the
// watcher's startup transaction may bind a volume. Normal scans still compare
// the live device and inode, and never adopt a changed profile in mid-session.
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { check, sha256 } = require('../../m3/release/archive.cjs');

function tool(program, args, options = {}) {
    try {
        return execFileSync(program, args, { timeout: 5000, maxBuffer: 256 * 1024,
            env: { LC_ALL: 'C', PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
            stdio: ['pipe', 'pipe', 'ignore'], ...options });
    } catch {
        throw Error('volume-unavailable');
    }
}

function volume(file, stat) {
    // Do not put the registered path in argv. Check the utility observed the
    // very same directory before using its BSD disk identifier.
    const row = tool('/usr/bin/stat', ['-f', '%d:%i:%Sd', '.'], { cwd: file }).toString().trim();
    const match = /^(\d+):(\d+):(disk\d+(?:s\d+)*)$/.exec(row);
    check(match && match[1] === String(stat.dev) && match[2] === String(stat.ino), 'volume-device');
    const input = tool('/usr/sbin/diskutil', ['info', '-plist', match[3]]);
    const field = key => tool('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', '-'], { input })
        .toString().trim();
    const uuid = field('VolumeUUID').toLowerCase();
    check(field('DeviceIdentifier') === match[3] && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(uuid) &&
        /[1-9a-f]/.test(uuid), 'volume-uuid');
    return uuid;
}

function snapshot(file) {
    const stat = fs.lstatSync(file, { bigint: true });
    check(stat.isDirectory() && fs.realpathSync.native(file) === file && stat.uid === BigInt(process.getuid()) &&
        stat.ino > 0n && stat.birthtimeNs > 0n, 'directory-identity');
    return stat;
}

function bind(state) {
    const entries = [state, ...state.profiles];
    const paths = [state.root, ...state.profiles.map(profile => profile.path)];
    const volumes = new Map();
    const observed = paths.map(file => {
        const stat = snapshot(file);
        if (!volumes.has(stat.dev)) volumes.set(stat.dev, volume(file, stat));
        return { stat, digest: sha256(JSON.stringify(['mac-volume-v1', file, volumes.get(stat.dev),
            String(stat.ino), String(stat.birthtimeNs)])) };
    });
    const known = Object.hasOwn(state, 'macDirectories');
    check(!known || (Array.isArray(state.macDirectories) && state.macDirectories.length === paths.length),
        'directory-bindings');
    // No enrollment from a mismatched legacy identity. No partial repair if
    // any one of the registered directories has gone missing or been replaced.
    const next = observed.map(({ stat, digest }, i) => {
        const now = snapshot(paths[i]);
        const id = String(now.dev) + ':' + String(now.ino);
        check(stat.dev === now.dev && stat.ino === now.ino && stat.birthtimeNs === now.birthtimeNs &&
            (known ? state.macDirectories[i] === digest && /^\d+:\d+$/.test(entries[i].identity) &&
                entries[i].identity.split(':')[1] === String(now.ino) : entries[i].identity === id),
        'directory-changed');
        return id;
    });
    if (!known) state.macDirectories = observed.map(item => item.digest);
    entries.forEach((entry, i) => { entry.identity = next[i]; });
}

module.exports = { bind };
