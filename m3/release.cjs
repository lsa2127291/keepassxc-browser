'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { generateKeyPairSync, sign } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { check, inspect, publicOnly, sha256, MAX_BYTES } = require('./release/archive.cjs');
const { ROOT, FORMAT, read, contains, encode, delivery, evidence, sourceProof, anchorFor } =
    require('./release/contract.cjs');
const { origin, mergeLab, inspectSource } = require('./release/source.cjs');
const { verify } = require('./verify.cjs');

function reserve(directory) {
    check(typeof directory === 'string' && directory.length > 0 && !directory.startsWith('-'), 'output');
    const dest = path.resolve(directory);
    const parent = fs.realpathSync(path.dirname(dest));
    const output = path.join(parent, path.basename(dest));
    check(!contains(ROOT, output) && !contains(ROOT, fs.realpathSync(os.tmpdir())), 'inside-project');
    if (!fs.existsSync(output)) fs.mkdirSync(output, { mode: 0o700 });
    check(fs.lstatSync(output).isDirectory() && !contains(ROOT, fs.realpathSync(output)) &&
        !fs.readdirSync(output).length, 'not-empty');
    fs.mkdirSync(path.join(output, '.pending'), { mode: 0o700 });
    return output;
}
function write(file, bytes) {
    fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
}

function seal(dir, proof, bytes) {
    const signed = encode(proof);
    publicOnly(signed);
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const anchor = encode(anchorFor(proof, publicKey.export({ type: 'spki', format: 'der' }).toString('base64')));
    publicOnly(anchor);
    const bundle = path.join(dir, 'bundle');
    const trust = path.join(dir, 'trust');
    fs.mkdirSync(bundle, { mode: 0o700 });
    fs.mkdirSync(trust, { mode: 0o700 });
    write(path.join(bundle, 'extension.zip'), bytes);
    write(path.join(bundle, 'proof.json'), signed);
    write(path.join(bundle, 'proof.sig'), sign(null, signed, privateKey));
    write(path.join(trust, 'anchor.json'), anchor);
    return sha256(anchor);
}

// This is intentionally a single in-process path, with no external PR, command,
// URL, key, gate report, archive or production mode accepted as input.
async function rehearse(directory) {
    const issuer = origin(process.env);
    const output = reserve(directory);
    const pending = path.join(output, '.pending');
    let stage = 'gate', merge = 'unverified', out, movedTrust = false, wroteStatus = false;
    try {
        out = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'm3-gate-')));
        const tested = await require('./gate.cjs').rehearse({ out });
        stage = 'evidence';
        const { repo, archive } = tested;
        const e = structuredClone(tested.evidence);
        evidence(e);
        stage = 'merge';
        const { git, confirm } = mergeLab(out, repo, e);
        merge = 'merged';
        stage = 'archive';
        check(path.isAbsolute(archive) && contains(out, fs.realpathSync(archive)), 'archive-location');
        const bytes = read(archive, MAX_BYTES);
        check(sha256(bytes) === e.archiveSha256, 'archive-replaced');
        const bundle = inspect(bytes, e.version);
        stage = 'source';
        sourceProof(e, git, bundle);
        const privacy = inspectSource(repo, e, bundle);
        stage = 'signature';
        const status = delivery('merged', 'released', 'verified');
        const proof = { format: FORMAT, serial: Date.now(), issuer, evidence: e, git, bundle, privacy, status };
        const fingerprint = seal(pending, proof, bytes);
        stage = 'verification';
        const result = verify(path.join(pending, 'bundle'), path.join(pending, 'trust/anchor.json'), fingerprint, 0);
        check(same(issuer, origin(process.env)), 'controller-changed');
        confirm();
        stage = 'export';
        fs.renameSync(path.join(pending, 'trust'), path.join(output, 'trust'));
        movedTrust = true;
        write(path.join(output, 'status.json'), encode(result));
        wroteStatus = true;
        fs.renameSync(path.join(pending, 'bundle'), path.join(output, 'bundle'));
        return { ...result, anchorSha256: fingerprint };
    } catch {
        if (movedTrust) {
            fs.rmSync(path.join(output, 'trust/anchor.json'), { force: true });
            fs.rmdirSync(path.join(output, 'trust'));
        }
        if (wroteStatus) fs.rmSync(path.join(output, 'status.json'), { force: true });
        const status = delivery(merge, merge === 'merged' ? 'failed' : 'blocked', stage);
        write(path.join(output, 'status.json'), encode(status));
        throw new Error('M3 rehearsal stopped at ' + stage);
    } finally {
        fs.rmSync(pending, { recursive: true, force: true });
        if (out) fs.rmSync(out, { recursive: true, force: true });
    }
}

module.exports = { rehearse };
if (require.main === module) {
    if (process.argv.length !== 3) {
        console.error('Expected one empty output directory outside the project.');
        process.exitCode = 1;
    } else {
        rehearse(process.argv[2]).then(result => console.log(JSON.stringify(result)), () => {
            console.error('M3 rehearsal refused. Check the output directory and status.json if present.');
            process.exitCode = 1;
        });
    }
}
