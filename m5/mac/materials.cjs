'use strict';

// The three hashes below are from the independent M4 acceptance record.
// No untrusted archive, summary, device or invocation supplies these pins.
const fs = require('node:fs');
const path = require('node:path');
const { createPublicKey, verify: signature } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { extensionId, id, host } = require('../../m1/identity.cjs');
const { verify } = require('../../m3/verify.cjs');
const { check, sha256, unzip, MAX_BYTES } = require('../../m3/release/archive.cjs');
const { ROOT, contains } = require('../../m3/release/contract.cjs');
const { verified } = require('../../m4/integration/fixtures.cjs');
const { directory, read } = require('../../m4/engine/store.cjs');
const { paths, compareVersion } = require('../../m4/engine/releases.cjs');

const pins = Object.freeze({
    summary: 'a221e55a3716d4953b43b0698ba4dce5065ffc14e1f1761a7340ad798f8c1063',
    candidate: '00f8b0d0919c019c2eb9aa2104a5ad6ee3f64e2f4be4fe966cfef25e79a4cc99',
    zip: 'ce87f2486960a92e18ad3128ff0178dcae69e6c1e67f3c573c871d40f21ad8ed',
    crx: 'd96f5f7f41522369c36c396e1cdd4f5f1ee4e93aa5f434fd1f3ce5d64908a510',
    store: 'b5e4096227b83f82101fc2aa49f2a251accde3d98471464dd17d1819b43786b0'
});
const officialId = 'oboonakemofpalcgghocfoadofidjkkk';
const officialHost = 'org.keepassxc.keepassxc_browser';
const maintenance = 'org.keepassxc.browser_maintenance';
const system = name => path.join(path.parse(process.execPath).root, 'usr', 'bin', name);
const origin = extension => 'chrome-extension://' + extension + '/';

function external(file) {
    check(path.isAbsolute(file) && fs.realpathSync.native(file) === file &&
        !contains(ROOT, file) && !contains(file, ROOT), 'external-input');
    return file;
}

function identicalContents(left, right) {
    return left.size === right.size && [...left].every(([name, entry]) =>
        right.get(name)?.mode === entry.mode && right.get(name).data.equals(entry.data));
}

function releases(fixtures, build) {
    const raw = read(path.join(directory(external(fixtures)), 'summary.json'));
    check(sha256(raw) === pins.summary, 'summary');
    const summary = JSON.parse(raw);
    check(summary.kind === 'm4-test-fixtures-only' && summary.candidateOrigin === 'verified-m3-rehearsal' &&
        summary.candidate.anchorSha256 === pins.candidate && summary.candidate.archiveSha256 === pins.zip, 'candidate');
    const original = read(external(path.join(directory(external(build)),
        'keepassxc-browser_1.10.5.1_chromium.zip')), MAX_BYTES);
    check(!contains(fixtures, build), 'build');
    const result = {};
    let prior;
    for (const name of ['seed', 'candidate', 'fault']) {
        const claim = summary[name], pin = claim.anchorSha256;
        const bundle = directory(external(path.join(fixtures, name, 'bundle')));
        const anchor = external(path.join(fixtures, name, 'trust', 'anchor.json'));
        const release = verify(bundle, anchor, pin, prior?.serial || 0);
        check(['version', 'serial', 'commit', 'archiveSha256'].every(field => release[field] === claim[field]) &&
            release.privacy.findings === 0 && release.production.distribution === 'disabled' &&
            (!prior || release.serial === prior.serial + 1 && compareVersion(release.version, prior.version) > 0), 'claims');
        const bytes = read(path.join(bundle, 'extension.zip'), MAX_BYTES);
        check(sha256(bytes) === release.archiveSha256, 'archive');
        const files = unzip(bytes);
        paths(files);
        if (name === 'candidate') {
            verified(bundle, anchor, pins.candidate, String(release.serial - 2));
            // Timestamps can change on a rebuild. Compare every unpacked file
            // and mode, but install only the exact signed and pinned archive.
            check(sha256(bytes) === pins.zip && identicalContents(files, unzip(original)), 'build-differs');
            result.sameArchive = bytes.equals(original);
        }
        const manifest = JSON.parse(files.get('manifest.json').data);
        const worker = manifest.background.service_worker;
        check(extensionId(manifest.key) === id && files.has(worker) && manifest.version === release.version &&
            ['alarms', 'notifications', 'nativeMessaging'].every(p => manifest.permissions.includes(p)) &&
            files.get('background/client.js').data.includes("'" + host + "'"), 'identity');
        prior = result[name] = { name, id, host, worker, files, bundle, anchor, pin, ...claim };
    }
    check(new Set([result.seed.worker, result.candidate.worker, result.fault.worker]).size === 3, 'worker');
    return result;
}

// CRX3 signatures cover the signed header with the extension ID and the
// entire ZIP. Only the pinned Store release is decoded, never arbitrary ZIPs.
function fields(bytes) {
    let pos = 0;
    function number() {
        let n = 0;
        for (let shift = 0; shift < 28; shift += 7) {
            const b = bytes.readUInt8(pos++);
            n += (b & 127) << shift;
            if (!(b & 128)) return n;
        }
        throw Error('protobuf');
    }
    const entries = [];
    while (pos < bytes.length) {
        const tag = number(), length = number();
        check((tag & 7) === 2 && pos + length <= bytes.length, 'field');
        entries.push([tag >>> 3, bytes.subarray(pos, pos + length)]);
        pos += length;
    }
    return entries;
}

function storePayload(raw) {
    check(sha256(raw) === pins.crx && raw.toString('ascii', 0, 4) === 'Cr24' && raw.readUInt32LE(4) === 3, 'crx');
    const zipOffset = 12 + raw.readUInt32LE(8);
    const header = fields(raw.subarray(12, zipOffset));
    const signed = new Map(header).get(10000);
    const zip = raw.subarray(zipOffset);
    const length = Buffer.alloc(4);
    length.writeUInt32LE(signed.length);
    const data = Buffer.concat([Buffer.from('CRX3 SignedData\0'), length, signed, zip]);
    const signedId = new Map(fields(signed)).get(1);
    let key, store;
    for (const [tag, proof] of header) {
        if (tag !== 2) continue;
        const attributes = new Map(fields(proof)), der = attributes.get(1);
        const publicKey = createPublicKey({ key: der, format: 'der', type: 'spki' });
        check(signature('sha256', data, publicKey, attributes.get(2)), 'signature');
        if (sha256(der) === pins.store) store = true;
        if (extensionId(der.toString('base64')) === officialId &&
            signedId.toString('hex') === sha256(der).slice(0, 32)) key = der.toString('base64');
    }
    check(key && store && id !== officialId, 'store-identity');
    return { key, zip };
}

function official(file) {
    const { key, zip } = storePayload(read(external(file), MAX_BYTES));
    // Store ZIPs lack the Unix modes required by the M3 release decoder.
    // Decode only in memory. No archive-provided name is used for extraction.
    const output = execFileSync(system('python3'), ['-I', '-B', '-c', [
        'import io, zipfile, sys, base64, json',
        'z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))',
        'print(json.dumps([[i.filename,base64.b64encode(z.read(i)).decode()] for i in z.infolist() if not i.is_dir()]))'
    ].join('\n')], { input: zip, maxBuffer: MAX_BYTES, timeout: 10000, env: {}, stdio: ['pipe', 'pipe', 'pipe'] });
    const records = JSON.parse(output);
    const files = new Map(records.map(([name, value]) => [name, { data: Buffer.from(value, 'base64') }]));
    check(files.size === records.length && files.delete('_metadata/verified_contents.json'), 'metadata');
    paths(files);
    const manifest = JSON.parse(files.get('manifest.json').data);
    const worker = manifest.background.service_worker;
    check(!manifest.key && manifest.name === 'KeePassXC-Browser' && manifest.version === '1.10.5.1' &&
        manifest.manifest_version === 3 && files.has(worker) && files.get('background/client.js').data
            .includes("'" + officialHost + "'"), 'official');
    // Chromium supplies the signing public key on CRX installation. It is
    // absent in the signed payload. Restore only that field in our copy.
    files.set('manifest.json', { data: Buffer.from(JSON.stringify({ ...manifest, key })) });
    return { name: 'official', id: officialId, host: officialHost, worker, version: manifest.version, files };
}

module.exports = { official, releases, external, origin, system, officialId, officialHost, maintenance, pins, identicalContents };
