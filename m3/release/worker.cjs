'use strict';

const { check, sha256 } = require('./archive.cjs');

const canonical = 'background/background_service.js';
const pattern = /^background\/m4-start-[0-9a-f]{64}\.js$/;
const text = "'use strict';\nimportScripts('background_service.js');\n";

// A worker URL must change with the code Chrome is expected to start.
// Exclude only one *exact* declarative wrapper to avoid hashing itself.
// Include script names as well as bytes, in a platform-independent order.
function jsDigest(files) {
    const entries = [];
    let wrapped = false;
    for (const name of [ ...files.keys() ].sort()) {
        if (!name.endsWith('.js')) continue;
        const { data } = files.get(name);
        if (pattern.test(name)) {
            check(!wrapped && data.equals(Buffer.from(text)), 'invalid worker wrapper');
            wrapped = true;
        } else entries.push([ name, sha256(data) ]);
    }
    check(files.has(canonical), 'missing canonical worker');
    return sha256(JSON.stringify(entries));
}

function versioned(files, manifest) {
    const digest = sha256(JSON.stringify([ 'm4-worker-v1', manifest.version, jsDigest(files) ]));
    return { path: 'background/m4-start-' + digest + '.js', data: Buffer.from(text) };
}

function validate(files, manifest, originalScripts) {
    const name = manifest.background?.service_worker;
    const wrappers = [ ...files.keys() ].filter(file => /^background\/m4-start-/i.test(file));
    if (name === canonical) {
        check(!wrappers.length && jsDigest(files) === originalScripts, 'changed scripts need a versioned worker');
    } else {
        const expected = versioned(files, manifest);
        check(name === expected.path && wrappers.length === 1 && wrappers[0] === name &&
            files.get(name).data.equals(expected.data), 'unknown or stale worker wrapper');
    }
}

// Prepare reviewed source changes BEFORE a trial. Do not modify the checkout,
// rebuild an already checked ZIP, or issue signatures or approvals here.
function propose(archive, output) {
    const fs = require('node:fs');
    const path = require('node:path');
    const { ROOT, contains, read } = require('./contract.cjs');
    const { MAX_BYTES, unzip, inspect } = require('./archive.cjs');
    check(path.isAbsolute(archive) && path.isAbsolute(output) && fs.lstatSync(output).isDirectory(), 'paths');
    const out = fs.realpathSync(output);
    check(!contains(ROOT, out) && !fs.readdirSync(out).length, 'empty external directory required');
    const bytes = read(archive, MAX_BYTES);
    const files = unzip(bytes);
    const manifest = JSON.parse(files.get('manifest.json').data);
    inspect(bytes, manifest.version);
    const previous = manifest.background?.service_worker;
    check(previous === canonical || pattern.test(previous), 'unsupported worker');
    const entry = versioned(files, manifest);
    check([ ...files.keys() ].every(name => !/^background\/m4-start-/i.test(name) || name === previous),
        'extra worker');
    if (previous !== canonical) check(files.delete(previous), 'missing worker');
    manifest.background.service_worker = entry.path;
    files.set(entry.path, { data: entry.data });
    validate(files, manifest);
    const put = (name, data) => {
        const file = path.join(out, name);
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(file, data, { flag: 'wx', mode: 0o644 });
    };
    const json = JSON.stringify(manifest, null, 4) + '\n';
    put('dist/manifest_chromium.json', json);
    put('keepassxc-browser/manifest.json', json);
    put('keepassxc-browser/' + entry.path, entry.data);
    return { worker: entry.path, remove: previous === canonical || previous === entry.path ? null : previous };
}

module.exports = { canonical, jsDigest, versioned, validate, propose };
if (require.main === module) {
    try {
        check(process.argv.length === 4, 'arguments');
        console.log(JSON.stringify(propose(...process.argv.slice(2))));
    } catch {
        console.error('Worker preparation refused. Expected <absolute chromium.zip> <empty external directory>.');
        process.exitCode = 1;
    }
}
