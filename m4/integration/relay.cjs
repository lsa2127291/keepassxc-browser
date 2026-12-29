'use strict';

// Test-only, in the isolated profile. Chrome starts this direct ancestor
// of the generated maintenance executable. Inspect the original framed
// bytes before host validation. Never log packet contents or parse errors.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { isDeepStrictEqual: same } = require('node:util');
const { nativeManifest } = require('../../m1/identity.cjs');
const { check } = require('../../m3/release/archive.cjs');

function classify(frame, version) {
    if (frame.length < 5 || frame.readUInt32LE() !== frame.length - 4 || frame.length > 1028) return 'invalid';
    try {
        const raw = frame.toString('utf8', 4);
        const value = JSON.parse(raw);
        // Reject duplicate keys, trailing data, unexpected values or fields,
        // even if the host would have silently ignored them.
        if (JSON.stringify(value) !== raw) return 'invalid';
        if (same(value, { type: 'permission', allowed: true })) return 'allow';
        if (same(value, { type: 'permission', allowed: false })) return 'hold';
        const { ready, desktop } = value;
        if (typeof ready === 'boolean' && [ 'ok', 'unpaired', 'locked', 'unavailable' ].includes(desktop) &&
            same(value, { type: 'health', version, ready, desktop })) {
            return ready ? 'ready-' + desktop : 'failed';
        }
    } catch {}
    return 'invalid';
}

function install(dir, profile, proxy, manifest) {
    const hosts = path.join(profile, 'NativeMessagingHosts');
    fs.mkdirSync(hosts, { mode: 0o700 });
    const save = data => fs.writeFileSync(path.join(hosts, data.name + '.json'), JSON.stringify(data),
        { mode: 0o600, flag: 'wx' });
    const database = nativeManifest(proxy);
    const maintenance = JSON.parse(fs.readFileSync(manifest));
    check(maintenance.name === 'org.keepassxc.browser_maintenance' && maintenance.type === 'stdio' &&
        same(maintenance.allowed_origins, database.allowed_origins) && path.isAbsolute(maintenance.path) &&
        fs.lstatSync(maintenance.path).isFile(), 'maintenance manifest');
    const program = path.join(dir, 'tap');
    const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
    const argv = [ process.execPath, __filename, dir, maintenance.path ].map(quote).join(' ');
    fs.writeFileSync(program, '#!/bin/sh\nexec ' + argv + ' "$@"\n', { mode: 0o700, flag: 'wx' });
    save(database);
    save({ ...maintenance, path: program });
    const trace = path.join(dir, 'events');
    fs.writeFileSync(trace, '', { mode: 0o600, flag: 'wx' });
    return {
        events() { return fs.readFileSync(trace, 'utf8').split('\n').filter(Boolean); },
        disconnect() { fs.writeFileSync(path.join(dir, 'offline'), '', { flag: 'wx', mode: 0o600 }); },
        reconnect() { fs.unlinkSync(path.join(dir, 'offline')); }
    };
}

async function relay(dir, program, ...args) {
    const event = name => fs.appendFileSync(path.join(dir, 'events'), name + '\n');
    let frame = Buffer.alloc(0);
    for await (const data of process.stdin.iterator({ destroyOnReturn: false })) {
        frame = Buffer.concat([ frame, data ]);
        if (frame.length > 1028 || frame.length >= 4 && frame.readUInt32LE() > 1024) break;
        if (frame.length >= 4 && frame.readUInt32LE() + 4 <= frame.length) break;
    }
    process.stdin.destroy();
    const { version } = JSON.parse(fs.readFileSync(path.join(dir, 'device/stable/manifest.json')));
    const label = classify(frame, version);
    event(label);
    if (label === 'invalid' || fs.existsSync(path.join(dir, 'offline'))) {
        event('disconnected');
        return;
    }
    const peer = spawn(program, args, { stdio: [ 'pipe', 'pipe', 'ignore' ] });
    peer.on('error', () => process.exit(1));
    peer.stdin.on('error', () => process.exit(1));
    peer.stdout.pipe(process.stdout);
    peer.stdin.end(frame);
}

module.exports = { classify, install };
if (require.main === module) {
    process.stdout.on('error', () => process.exit(1));
    setTimeout(() => process.exit(1), 12000).unref();
    relay(...process.argv.slice(2)).catch(() => process.exit(1));
}
