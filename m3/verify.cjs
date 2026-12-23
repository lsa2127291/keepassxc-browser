'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createPublicKey, verify: verifySignature } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { check, inspect, publicOnly, sha256, MAX_BYTES } = require('./release/archive.cjs');
const { FORMAT, read, contains, encode, delivery, controller, evidence, sourceProof, anchorFor } =
    require('./release/contract.cjs');

// The anchor, its fingerprint and the last accepted serial are supplied by the
// verifier's trusted channel/state. No installer or automatic trust bootstrap.
function verify(directory, anchorPath, fingerprint, previous) {
    const dir = fs.realpathSync(directory);
    check(!contains(dir, fs.realpathSync(anchorPath)) &&
        same(fs.readdirSync(dir).sort(), ['extension.zip', 'proof.json', 'proof.sig']), 'unexpected-bundle');
    const rawAnchor = read(anchorPath);
    check(sha256(rawAnchor) === fingerprint && Number.isSafeInteger(previous) && previous >= 0, 'anchor');
    const anchor = JSON.parse(rawAnchor);
    check(anchor.format === FORMAT && anchor.serial > previous && Number.isSafeInteger(anchor.serial) &&
        encode(anchor).equals(rawAnchor), 'replay-or-format');
    const key = createPublicKey({ key: Buffer.from(anchor.publicKey, 'base64'), type: 'spki', format: 'der' });
    check(key.asymmetricKeyType === 'ed25519' &&
        key.export({ type: 'spki', format: 'der' }).toString('base64') === anchor.publicKey, 'key');

    const signed = read(path.join(dir, 'proof.json'));
    const signature = read(path.join(dir, 'proof.sig'), 64);
    check(signature.length === 64 && verifySignature(null, signed, key, signature), 'signature');
    publicOnly(signed);
    const proof = JSON.parse(signed);
    const { issuer, evidence: e, serial, git } = proof;
    check(same(anchor, anchorFor(proof, anchor.publicKey)) &&
        same(issuer, controller(issuer.repository, issuer.repositoryId, issuer.commit, issuer.branch)), 'wrong-source');
    evidence(e);
    const zip = read(path.join(dir, 'extension.zip'), MAX_BYTES);
    check(sha256(zip) === e.archiveSha256, 'package-digest');
    const bundle = inspect(zip, e.version);
    sourceProof(e, git, bundle);
    const status = delivery('merged', 'released', 'verified');
    const sourceFiles = proof.privacy.sourceFiles;
    check(Number.isSafeInteger(sourceFiles) && sourceFiles >= bundle.files, 'privacy');
    const privacy = { sourceFiles, archiveFiles: bundle.files, findings: 0 };
    check(encode({ format: FORMAT, serial, issuer, evidence: e, git, bundle, privacy, status }).equals(signed), 'claims');
    return { format: FORMAT, serial, version: e.version, commit: e.commit, tree: e.tree,
        archiveSha256: e.archiveSha256, files: bundle.files, checks: e.checks.length, privacy, ...status };
}

module.exports = { verify };
if (require.main === module) {
    try {
        const [directory, anchor, fingerprint, floor] = process.argv.slice(2);
        check(process.argv.length === 6 && /^(0|[1-9]\d*)$/.test(floor), 'arguments');
        console.log(JSON.stringify(verify(directory, anchor, fingerprint, Number(floor))));
    } catch {
        console.error('M3 verification refused. Expected <bundle> <trusted-anchor> <pinned-sha256> <previous-serial>.');
        process.exitCode = 1;
    }
}
