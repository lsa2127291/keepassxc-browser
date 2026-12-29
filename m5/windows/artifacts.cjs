'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { extensionId } = require('../../m1/identity.cjs');
const { verify } = require('../../m3/verify.cjs');
const { sha256, unzip, MAX_BYTES } = require('../../m3/release/archive.cjs');
const { verified } = require('../../m4/integration/fixtures.cjs');
const { read } = require('../../m4/engine/store.cjs');
const { compareVersion, paths, checkTree, expand } = require('../../m4/engine/releases.cjs');
const { check, need, custom, official, directory, emit, Failure } = require('./kit.cjs');

// A pin comes from the controller's independent record. Never bootstrap trust
// from a digest or key next to the downloaded bundle.
function releases(input) {
    const root = directory(input.fixtures);
    const raw = read(path.join(root, 'summary.json'));
    check(sha256(raw) === input.pin, 'summary-pin');
    const summary = JSON.parse(raw);
    check(summary.kind === 'm4-test-fixtures-only' && summary.candidateOrigin === 'verified-m3-rehearsal',
        'signed-m3-candidate-required');
    const result = {};
    let floor = 0, prior;
    for (const name of ['seed', 'candidate', 'fault']) {
        const item = summary[name];
        const slot = directory(path.join(root, name));
        const bundle = directory(path.join(slot, 'bundle'));
        const anchor = path.join(directory(path.join(slot, 'trust')), 'anchor.json');
        const pin = item.anchorSha256;
        let report;
        try { report = verify(bundle, anchor, pin, floor); }
        catch (error) {
            // Missing material is a blocker. The verifier rejecting present
            // material is a measured mismatch, with no raw exception output.
            if (['ENOENT', 'EACCES', 'EPERM'].includes(error?.code)) throw error;
            throw new Failure('signed-integrity-' + name, 'FAIL');
        }
        const proof = JSON.parse(read(path.join(bundle, 'proof.json')));
        const synthetic = proof.git.root.some(([, key]) => key === 'M4-REGRESSION-ONLY');
        check(synthetic === (name !== 'candidate') && proof.issuer.kind === 'local' &&
            ['serial', 'version', 'commit', 'archiveSha256'].every(k => report[k] === item[k]) &&
            report.privacy.findings === 0 && report.production.distribution === 'disabled' &&
            (!prior || report.serial === prior.serial + 1 && compareVersion(report.version, prior.version) > 0),
        'release-claims');
        if (!synthetic) verified(bundle, anchor, pin, String(floor - 1));
        const zip = read(path.join(bundle, 'extension.zip'), MAX_BYTES);
        check(sha256(zip) === report.archiveSha256, 'package-replaced');
        const files = unzip(zip);
        paths(files);
        const manifest = JSON.parse(files.get('manifest.json').data);
        const worker = manifest.background.service_worker;
        check(extensionId(manifest.key) === custom.id && files.has(worker) &&
            ['alarms', 'nativeMessaging', 'notifications'].every(p => manifest.permissions.includes(p)),
        'custom-identity');
        let replay = true;
        try { verify(bundle, anchor, pin, report.serial); }
        catch (err) { replay = err.message !== 'replay-or-format'; }
        check(!replay, 'same-serial-accepted');
        const { serial, version, archiveSha256, commit } = report;
        prior = result[name] = { ...custom, name, version, serial, archiveSha256, commit,
            bundle, anchor, pin, files, worker };
        floor = serial;
        emit('verified', { name, version, serial, commit, archiveSha256, files: files.size,
            synthetic, replayDenied: true, checks: report.checks, privacyFindings: 0 });
    }
    check(new Set(Object.values(result).map(r => r.worker)).size === 3, 'worker-reused');
    return result;
}

// Only a separately pinned, intact unpacked Web Store distribution is eligible.
// A release ZIP with no original manifest.key cannot stand in for that identity.
function officialFiles(root) {
    const files = new Map();
    let total = 0;
    function walk(dir, prefix) {
        need(prefix.length < 240, 'official-path');
        for (const entry of fs.readdirSync(directory(dir), { withFileTypes: true })) {
            need(/^[\w-]+(?:\.[\w-]+)*$/.test(entry.name), 'official-path');
            const file = path.join(dir, entry.name), name = prefix + entry.name;
            if (entry.isDirectory()) walk(file, name + '/');
            else {
                need(entry.isFile() && files.size < 2048, 'official-object');
                const data = read(file, MAX_BYTES - total);
                total += data.length;
                files.set(name, { data });
            }
        }
    }
    walk(root, '');
    paths(files);
    const index = [...files.keys()].sort().map(name => [name, sha256(files.get(name).data)]);
    return { files, digest: sha256(JSON.stringify(index)) };
}
function officialRelease(input) {
    const { files, digest } = officialFiles(input.official);
    check(input.officialPin === digest, 'official-pin');
    const manifest = JSON.parse(files.get('manifest.json').data);
    const version = manifest.version, worker = manifest.background?.service_worker;
    need(manifest.manifest_version === 3 && manifest.name === 'KeePassXC-Browser' &&
        typeof manifest.key === 'string' && extensionId(manifest.key) === official.id && files.has(worker) &&
        typeof version === 'string' && /^\d+(?:\.\d+){1,3}$/.test(version) &&
        files.get('background/client.js')?.data.includes(official.host), 'official-distribution-required');
    return { ...official, name: 'official', version, worker, files };
}
function copyOfficial(run, release) {
    const dir = path.join(run.dir, 'official');
    expand(dir, release.files);
    checkTree(dir, release.files);
    return dir;
}

module.exports = { releases, officialFiles, officialRelease, copyOfficial };
