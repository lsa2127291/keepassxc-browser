'use strict';

// Test issuer ONLY. The browser regression must run before the M3 gate can
// issue its real receipts. These synthetic receipts and disposable keys never
// leave the test channel or go back into m3/release.cjs.
const fs = require('node:fs');
const path = require('node:path');
const { crc32, deflateRawSync } = require('node:zlib');
const { generateKeyPairSync, sign } = require('node:crypto');
const { check, inspect, unzip, sha256, gitId } = require('../../m3/release/archive.cjs');
const { LAB, BRANCH, FORMAT, anchorFor, controller, delivery, encode } = require('../../m3/release/contract.cjs');
const { receipt, suites } = require('../../m3/gate/policy.cjs');
const { verify } = require('../../m3/verify.cjs');
const { canonical, versioned } = require('../../m3/release/worker.cjs');

// Assemble a synthetic source proof from this exact archive. A conspicuous
// root entry distinguishes it from a Git trial performed by the M3 controller.
function testProof(bytes, serial, basis) {
    const { version } = JSON.parse(unzip(bytes).get('manifest.json').data);
    const bundle = inspect(bytes, version);
    const marker = Buffer.from('M4 isolated regression fixture ' + serial + '\n');
    const root = [ ...(basis?.root || []).filter(([, name]) => name !== 'keepassxc-browser'),
        [ '100644', 'M4-REGRESSION-ONLY', gitId('blob', marker) ],
        [ '40000', 'keepassxc-browser', bundle.extensionTree ] ];
    const sortKey = ([ mode, name ]) => Buffer.from(name + (mode === '40000' ? '/' : ''));
    root.sort((a, b) => Buffer.compare(sortKey(a), sortKey(b)));
    const tree = gitId('tree', Buffer.concat(root.flatMap(([ mode, name, id ]) =>
        [ Buffer.from(mode + ' ' + name + '\0'), Buffer.from(id, 'hex') ])));
    const author = 'M3 trial <gate@example.invalid> 946684800 +0000';
    const commitText = (parents, title) => 'tree ' + tree + '\n' + parents.map(id => 'parent ' + id + '\n').join('') +
        'author ' + author + '\ncommitter ' + author + '\n\n' + title + '\n';
    const base = gitId('commit', Buffer.from(commitText([], 'M4 test base')));
    const head = gitId('commit', Buffer.from(commitText([], 'M4 test head')));
    const merge = commitText([ base, head ], 'M3 isolated trial');
    const evidence = { repository: LAB, branch: BRANCH, version, tag: version, upstream: head, base, head,
        commit: gitId('commit', Buffer.from(merge)), tree, archiveSha256: bundle.archiveSha256,
        sensitive: [], approval: null };
    evidence.checks = Object.entries(suites).map(([ name, count ]) =>
        receipt(evidence, name, count, name === 'upstream' ? 2 : 0));
    return { format: FORMAT, serial, issuer: controller(LAB), evidence, git: { merge, root }, bundle,
        privacy: { sourceFiles: (basis?.sourceFiles || bundle.files) + 1, archiveFiles: bundle.files, findings: 0 },
        status: delivery('merged', 'released', 'verified') };
}

function fixture(dir, bytes, serial, basis) {
    check(Number.isSafeInteger(serial) && serial > 0, 'fixture serial');
    const proof = testProof(bytes, serial, basis);
    const signed = encode(proof);
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const trusted = encode(anchorFor(proof, publicKey.export({ format: 'der', type: 'spki' }).toString('base64')));
    const pin = sha256(trusted);
    const bundle = path.join(dir, 'bundle');
    const anchor = path.join(dir, 'trust/anchor.json');
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.mkdirSync(bundle, { mode: 0o700 });
    fs.mkdirSync(path.dirname(anchor), { mode: 0o700 });
    const write = (file, data) => fs.writeFileSync(file, data, { mode: 0o600, flag: 'wx' });
    write(anchor, trusted);
    write(path.join(bundle, 'extension.zip'), bytes);
    write(path.join(bundle, 'proof.json'), signed);
    write(path.join(bundle, 'proof.sig'), sign(null, signed, privateKey));
    const { version, archiveSha256, commit } = verify(bundle, anchor, pin, 0);
    return { bundle, anchor, pin, version, serial, archiveSha256, commit };
}

// ZIP32 for test variants only. Preserve the verified Git modes on Windows
// too, without platform-specific archivers or unpacking untrusted paths.
function pack(files) {
    const local = [], central = [];
    let offset = 0;
    for (const [ name, { data, mode } ] of files) {
        const file = Buffer.from(name, 'ascii');
        const packed = deflateRawSync(data);
        const header = Buffer.alloc(30);
        header.writeUInt32LE(0x04034b50);
        header.writeUInt16LE(20, 4);
        header.writeUInt16LE(8, 8);
        header.writeUInt16LE(33, 12); // 1980-01-01
        header.writeUInt32LE(crc32(data), 14);
        header.writeUInt32LE(packed.length, 18);
        header.writeUInt32LE(data.length, 22);
        header.writeUInt16LE(file.length, 26);
        const index = Buffer.alloc(46);
        index.writeUInt32LE(0x02014b50);
        index.writeUInt16LE(0x0314, 4);
        header.copy(index, 6, 4);
        index.writeUInt16LE(parseInt(mode, 8), 40);
        index.writeUInt32LE(offset, 42);
        local.push(header, file, packed);
        central.push(index, file);
        offset += header.length + file.length + packed.length;
    }
    const directory = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50);
    end.writeUInt16LE(files.size, 8);
    end.writeUInt16LE(files.size, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([ ...local, directory, end ]);
}

function variant(bytes, version, fault = false) {
    const files = unzip(bytes);
    const manifest = JSON.parse(files.get('manifest.json').data);
    const worker = manifest.background.service_worker;
    check(files.has(worker) && typeof version === 'string' && /^\d+(?:\.\d+){1,3}$/.test(version), 'fixture version');
    if (worker !== canonical) {
        const expected = versioned(files, manifest);
        check(expected.path === worker && files.get(worker).data.equals(expected.data), 'unknown worker');
        files.delete(worker);
    }
    manifest.version = manifest.version_name = version;
    // Stall a real initialization dependency. Leave the worker, native
    // client and maintenance code intact. There must be no startup receipt.
    if (fault) {
        const init = files.get('background/init.js');
        const text = init.data.toString();
        const start = 'await keepass.keyRingReady;';
        check(text.split(start).length === 2, 'startup fixture no longer matches');
        init.data = Buffer.from(text.replace(start, 'await new Promise(() => {});\n    ' + start));
    }
    const entry = versioned(files, manifest);
    manifest.background.service_worker = entry.path;
    files.set(entry.path, { data: entry.data, mode: '100644' });
    files.get('manifest.json').data = encode(manifest);
    const result = pack(files);
    inspect(result, version);
    return result;
}

module.exports = { fixture, variant, pack };
