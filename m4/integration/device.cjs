'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: pause } = require('node:timers/promises');
const { check, sha256, unzip } = require('../../m3/release/archive.cjs');
const u = require('../updater.cjs');

function matches(item, release) {
    return [ 'serial', 'version', 'commit', 'archiveSha256' ].every(name => item?.[name] === release[name]);
}

// Compare every file independently of the updater. Do not trust status alone.
function installed(stable, release) {
    const image = fs.readFileSync(path.join(release.bundle, 'extension.zip'));
    check(sha256(image) === release.archiveSha256 && fs.lstatSync(stable).isDirectory(), 'archive changed');
    const files = unzip(image);
    const expected = new Set(files.keys());
    const dirs = new Set([ '' ]);
    for (const name of expected) {
        const parts = name.split('/');
        for (let n = 1; n < parts.length; n++) dirs.add(parts.slice(0, n).join('/'));
    }
    for (const relative of fs.readdirSync(stable, { recursive: true })) {
        const file = path.join(stable, relative);
        const info = fs.lstatSync(file);
        const name = relative.split(path.sep).join('/');
        if (info.isDirectory()) check(dirs.has(name), 'extra installed directory');
        else check(info.isFile() && info.nlink === 1 && expected.delete(name) &&
            fs.readFileSync(file).equals(files.get(name).data), 'installed byte mismatch');
    }
    check(!expected.size, 'missing installed files');
    return fs.statSync(stable, { bigint: true }).ino;
}

async function start(root) {
    const child = spawn(process.execPath, [ '--require', require.resolve('./public.cjs'),
        require.resolve('../updater.cjs'), 'watch', root ], { stdio: 'ignore', env: {
        HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, PATH: process.env.PATH
    } });
    await once(child, 'spawn');
    return {
        async until(predicate, timeout = 45000) {
            const start = performance.now();
            while (performance.now() - start < timeout) {
                check(child.exitCode === null && child.signalCode === null, 'updater exited');
                const state = await u.status(root);
                if (predicate(state)) return state;
                await pause(150);
            }
            throw Error('updater timeout');
        },
        async stop() {
            if (child.exitCode !== null || child.signalCode !== null) return;
            const done = once(child, 'exit');
            child.kill('SIGTERM');
            const timer = setTimeout(() => child.kill('SIGKILL'), 12000);
            try {
                const [ code ] = await done;
                check(code === 0, 'updater exit');
            } finally { clearTimeout(timer); }
        }
    };
}

async function stage(root, release) {
    await u.trust(root, release.anchor, release.pin);
    const state = await u.stage(root, release.bundle);
    check(matches(state.pending, release) && !state.reviewKey && !state.sensitive.length &&
        state.view.issues.some(i => i.code === 'installable'), 'preflight mismatch');
    return state;
}

async function active(root, stable, release, inode, expected) {
    const state = await u.tick(root);
    check(!state.unknown && state.ready && matches(state.current, release) && state.switches === expected &&
        installed(stable, release) === inode, 'running directory replaced');
}

async function switched(monitor, stable, release, switches, recovery = false) {
    const result = await monitor.until(s => s.switches >= switches);
    check(result.switches === switches && !result.pending && matches(result.current, release) &&
        !result.verifiedAt && !result.ready && result.phase === (recovery ? 'recovery' : 'awaiting-load'),
    'file-only state');
    return installed(stable, release);
}

module.exports = { matches, installed, start, stage, active, switched };
