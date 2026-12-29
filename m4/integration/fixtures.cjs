'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { check, unzip, MAX_BYTES } = require('../../m3/release/archive.cjs');
const { contains, ROOT, read } = require('../../m3/release/contract.cjs');
const { verify } = require('../../m3/verify.cjs');
const { fixture, variant } = require('./fixture.cjs');

function adjacent(version, direction) {
    const parts = version.split('.').map(Number);
    check(parts.length >= 2 && parts.length <= 4 && parts.every(n => Number.isInteger(n) && n >= 0 && n <= 65535),
        'invalid version');
    while (parts.length < 4) parts.push(0);
    for (let i = 3; i >= 0; --i) {
        parts[i] += direction;
        if (parts[i] >= 0 && parts[i] <= 65535 && parts.some(Boolean)) return parts.join('.');
        parts[i] = direction > 0 ? 0 : 65535;
    }
    throw new Error('no adjacent Chrome version');
}

function series(dir, bytes, trusted) {
    const { version } = JSON.parse(unzip(bytes).get('manifest.json').data);
    const serial = trusted ? trusted.serial - 1 : Date.now();
    return {
        seed: fixture(path.join(dir, 'seed'), variant(bytes, adjacent(version, -1)), serial, trusted?.basis),
        candidate: trusted || fixture(path.join(dir, 'candidate'), bytes, serial + 1),
        fault: fixture(path.join(dir, 'fault'), variant(bytes, adjacent(version, 1), true), serial + 2, trusted?.basis)
    };
}

// The independently supplied anchor is mandatory here. In particular, never
// infer its pin from a download, the public status record or our own summary.
function verified(bundle, anchor, pin, floor) {
    check(path.isAbsolute(bundle) && path.isAbsolute(anchor) && /^(?:0|[1-9]\d*)$/.test(floor), 'arguments');
    const { version, serial, archiveSha256, commit } = verify(bundle, anchor, pin, Number(floor));
    const proof = JSON.parse(read(path.join(bundle, 'proof.json')));
    const roots = new Set(proof.git.root.filter(([ mode ]) => mode === '40000').map(row => row[1]));
    check(!proof.git.root.some(([, name]) => name === 'M4-REGRESSION-ONLY') &&
        [ '.github', 'm1', 'm3', 'm4', 'keepassxc-browser' ].every(name => roots.has(name)) &&
        serial - 1 > Number(floor) && Number.isSafeInteger(serial + 1), 'real M3 trial required');
    const basis = { root: proof.git.root, sourceFiles: proof.privacy.sourceFiles };
    return { bundle, anchor, pin, version, serial, archiveSha256, commit, basis };
}

function copyVerified(dir, source) {
    const bundle = path.join(dir, 'bundle'), anchor = path.join(dir, 'trust/anchor.json');
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.mkdirSync(bundle, { mode: 0o700 });
    fs.mkdirSync(path.dirname(anchor), { mode: 0o700 });
    for (const file of [ 'extension.zip', 'proof.json', 'proof.sig' ]) {
        fs.copyFileSync(path.join(source.bundle, file), path.join(bundle, file), fs.constants.COPYFILE_EXCL);
    }
    fs.copyFileSync(source.anchor, anchor, fs.constants.COPYFILE_EXCL);
    return verified(bundle, anchor, source.pin, String(source.serial - 2));
}

// A separate manual test entry. No updater calls, host registration,
// production keys, configurable claims or user-provided gate evidence.
function generate(...args) {
    const output = args.pop();
    const real = args.length === 5 && args[0] === '--verified';
    check(real || args.length === 1, 'arguments');
    const source = real ? verified(...args.slice(1)) : null;
    const archive = real ? path.join(source.bundle, 'extension.zip') : args[0];
    check(path.isAbsolute(archive) && path.isAbsolute(output), 'absolute paths required');
    const bytes = read(archive, MAX_BYTES);
    const dir = fs.realpathSync(output);
    check(fs.lstatSync(output).isDirectory() && !contains(ROOT, dir) && fs.readdirSync(dir).length === 0,
        'empty external directory required');
    const candidate = source && copyVerified(path.join(dir, 'candidate'), source);
    const releases = series(dir, bytes, candidate);
    const summary = { kind: 'm4-test-fixtures-only', candidateOrigin: real ? 'verified-m3-rehearsal' : 'test-issuer' };
    for (const [ name, { version, serial, pin, archiveSha256, commit } ] of Object.entries(releases)) {
        summary[name] = { version, serial, anchorSha256: pin, archiveSha256, commit };
    }
    fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n',
        { mode: 0o600, flag: 'wx' });
    return summary;
}

module.exports = { generate, series, verified };
if (require.main === module) {
    try {
        console.log(JSON.stringify(generate(...process.argv.slice(2))));
    } catch {
        console.error('M4 test fixtures refused. Expected <chromium.zip> or --verified <bundle> <anchor> <pin> <previous-serial>, then <empty external directory>. Use absolute paths.');
        process.exitCode = 1;
    }
}
