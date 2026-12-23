#!/usr/bin/env node
'use strict';

// M2 is a Chromium-only, unpacked test build. Never mutate the working tree's manifest.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const identity = require('./m1/identity.cjs');
const manifest = require('./dist/manifest_chromium.json');
const source = path.join(__dirname, 'keepassxc-browser');

assert.deepEqual(require('./keepassxc-browser/manifest.json'), manifest);
assert.equal(manifest.name, 'KeePassXC-Browser · 凭据补存 M2');
assert.equal(manifest.action.default_title, manifest.name);
assert.equal(manifest.version, require('./package.json').version);
assert.equal(identity.extensionId(manifest.key), identity.id);
assert.ok(manifest.permissions.includes('alarms') && manifest.permissions.includes('nativeMessaging'));
assert.ok(fs.readFileSync(path.join(source, 'background/client.js'), 'utf8')
    .includes(`keepassClient.nativeHostName = '${identity.host}'`));

const out = path.resolve(process.env.M1_OUTPUT || __dirname);
fs.mkdirSync(out, { recursive: true });
const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'kp-m2-build-'));
const archive = path.join(out, `keepassxc-browser_${manifest.version}_chromium.zip`);
try {
    const dir = path.join(staging, 'ext');
    fs.cpSync(source, dir, { recursive: true, filter(file) {
        const name = path.basename(file);
        if (name === 'tests' || name.startsWith('.')) return false;
        if (fs.lstatSync(file).isSymbolicLink() || /\.(kdbx|keyx?|pem|log|bak|zip|crx|har|map)$/i.test(name)) {
            throw new Error('Unexpected file in extension directory');
        }
        return true;
    } });
    const zip = path.join(staging, 'bundle.zip');
    if (process.platform === 'linux') {
        execFileSync('zip', [ '-q', '-r', zip, '.' ], { cwd: dir });
    } else {
        execFileSync('tar', [ '-a', '-cf', zip, ...fs.readdirSync(dir) ], { cwd: dir });
    }
    fs.copyFileSync(zip, archive);
    console.log('Chromium M2', path.basename(archive), identity.id);
} finally {
    fs.rmSync(staging, { recursive: true, force: true });
}
