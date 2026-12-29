'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { verify } = require('../../m3/verify.cjs');
const { check, sha256, unzip, MAX_BYTES } = require('../../m3/release/archive.cjs');
const { ROOT, LAB, BRANCH, FORMAT, contains, controller, encode } = require('../../m3/release/contract.cjs');
const { canonical, validate, jsDigest } = require('../../m3/release/worker.cjs');
const { classify } = require('../../m3/gate/policy.cjs');
const { directory, read, write, exists, replace, syncDir } = require('./store.cjs');

const names = ['extension.zip', 'proof.json', 'proof.sig'];
const pinned = (state, serial) => path.join(state.root, 'anchor-' + serial + '.json');
const release = (state, serial) => path.join(state.root, 'release-' + serial);
const valid = serial => Number.isSafeInteger(serial) && serial > 0;
const baseline = require('../../dist/manifest_chromium.json');

function compareVersion(a, b) {
    const left = a.split('.').map(Number), right = b.split('.').map(Number);
    for (let index = 0; index < 4; index++) {
        const delta = (left[index] || 0) - (right[index] || 0);
        if (delta) return Math.sign(delta);
    }
    return 0;
}

// A pin is an administrative input from a separate channel. Never learn the
// issuer, a key, an approval or a fingerprint from the received bundle.
function trust(state, anchor, digest) {
    check(typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest) &&
        path.isAbsolute(anchor) && !contains(state.root, fs.realpathSync.native(anchor)), 'pin');
    const bytes = read(anchor);
    check(sha256(bytes) === digest, 'pin');
    const data = JSON.parse(bytes);
    const { serial, issuer } = data;
    check(encode(data).equals(bytes) && data.format === FORMAT && valid(serial) && serial > state.floor &&
        data.repository === LAB && data.branch === BRANCH &&
        same(issuer, controller(issuer.repository, issuer.repositoryId, issuer.commit, issuer.branch)) &&
        (issuer.kind === 'local' || issuer.repository === state.repository && issuer.branch === state.branch &&
            issuer.repositoryId === state.repositoryId), 'issuer');
    check(!state.pins[serial] || state.pins[serial] === digest, 'pin-conflict');
    replace(state.root, path.basename(pinned(state, serial)), bytes);
    state.pins[serial] = digest;
    return { serial, fingerprint: digest };
}

function paths(files) {
    const components = new Map();
    for (const name of files.keys()) {
        let prefix = '';
        for (const part of name.split('/')) {
            check(/^[\w-]+(?:\.[\w-]+)*$/.test(part) &&
                !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part), 'unsafe-path');
            prefix = prefix ? prefix + '/' + part : part;
            const key = prefix.toLowerCase();
            check(!components.has(key) || components.get(key) === prefix, 'case-collision');
            components.set(key, prefix);
            check(prefix === name || !files.has(prefix), 'path-collision');
        }
    }
}

function inspect(state, dir, serial, floor) {
    check(valid(serial) && state.pins[serial] && directory(dir) === dir, 'untrusted');
    const signed = read(path.join(dir, names[1]));
    const verified = verify(dir, pinned(state, serial), state.pins[serial], floor);
    check(verified.serial === serial, 'serial');
    const bytes = read(path.join(dir, names[0]), MAX_BYTES);
    check(sha256(bytes) === verified.archiveSha256, 'swapped');
    const files = unzip(bytes);
    paths(files);
    const manifest = JSON.parse(files.get('manifest.json').data);
    const worker = manifest.background?.service_worker;
    const scripts = jsDigest(files);
    validate(files, manifest, state.canonicalDigest || scripts);
    check(manifest.key === baseline.key && manifest.version.split('.').some(Number) &&
        typeof worker === 'string' && files.has(worker) && worker.endsWith('.js'), 'manifest');
    for (const field of ['permissions', 'optional_permissions', 'host_permissions', 'optional_host_permissions']) {
        const list = manifest[field] ?? [];
        check(Array.isArray(list) && list.every(value => typeof value === 'string' && value.length > 0) &&
            new Set(list).size === list.length, 'permissions');
    }
    check(signed.equals(read(path.join(dir, names[1]))), 'swapped-proof');
    const proof = JSON.parse(signed);
    check(proof.bundle.archiveSha256 === verified.archiveSha256 && proof.evidence.commit === verified.commit &&
        proof.bundle.manifestSha256 === sha256(files.get('manifest.json').data), 'proof');
    const item = { serial, version: verified.version, archiveSha256: verified.archiveSha256, commit: verified.commit,
        tree: verified.tree, extensionTree: proof.bundle.extensionTree, worker, scripts,
        workerSha256: sha256(files.get(worker).data),
        manifestSha256: proof.bundle.manifestSha256 };
    return { item, files, manifest, siblings: proof.git.root };
}

function existing(state, item) {
    const checked = inspect(state, release(state, item.serial), item.serial, 0);
    check(same(checked.item, item), 'local-object');
    return checked;
}

function sensitivity(before, next) {
    const changes = [];
    if (before) {
        for (const name of new Set([...before.files.keys(), ...next.files.keys()])) {
            const a = before.files.get(name), b = next.files.get(name);
            if (a?.mode === b?.mode && a?.data.equals(b?.data)) continue;
            changes.push({ path: 'keepassxc-browser/' + name, old: a?.data, next: b?.data });
        }
    } else {
        const client = 'background/client.js';
        const old = read(path.join(ROOT, 'keepassxc-browser', client), MAX_BYTES);
        const data = next.files.get(client).data;
        if (!old.equals(data)) changes.push({ path: client, old, next: data });
    }
    // Only a verified, content-addressed wrapper is interchangeable with
    // the canonical entry. No other manifest member or script is omitted.
    const normalize = manifest => ({ ...manifest, background: { ...manifest.background, service_worker: canonical } });
    const base = normalize(before?.manifest || baseline), after = normalize(next.manifest);
    const flags = new Set(classify(changes, base, after));
    const ordinary = ['description', 'name', 'version', 'version_name', 'author', 'short_name', 'homepage_url', 'icons'];
    for (const field of new Set([...Object.keys(base), ...Object.keys(after)])) {
        if (!ordinary.includes(field) && !same(base[field], after[field]) && !flags.size) flags.add('trust');
    }
    // The signed source proof supplies only root Git entries for non-extension
    // changes. Treat protected subtree changes conservatively at this boundary.
    if (before) {
        const tree = value => new Map(value.siblings.map(([mode, name, hash]) => [name, mode + hash]));
        const prior = tree(before), later = tree(next);
        for (const [key, why] of Object.entries({ '.github': 'release', m1: 'identity', m3: 'trust', m4: 'updater',
            'build.js': 'build', 'package-lock.json': 'dependencies', 'package.json': 'dependencies' })) {
            if (later.get(key) !== prior.get(key)) flags.add(why);
        }
    }
    return [...flags].sort();
}

function preflight(state, next) {
    const { item } = next;
    check(item.serial > state.floor && (!state.highest || compareVersion(item.version, state.highest) >= 0), 'replay');
    check(!state.quarantined.some(q => q.extensionTree === item.extensionTree ||
        q.serial === item.serial || q.archiveSha256 === item.archiveSha256), 'quarantined');
    const before = state.current && existing(state, state.current);
    const sensitive = sensitivity(before, next);
    const reviewKey = sensitive.length ? sha256(encode(['m4-local-review-v1', state.current?.archiveSha256 || null,
        state.pins[item.serial], item, sensitive])) : null;
    return { item, sensitive, reviewKey };
}

function receive(state, input) {
    check(!state.intent && !state.pending && !state.rollback, 'pending');
    const source = directory(input);
    check(!contains(state.root, source) && !contains(source, state.root) &&
        same(fs.readdirSync(source).sort(), names), 'invalid-bundle');
    const tmp = path.join(state.root, 'receiving-' + randomUUID());
    fs.mkdirSync(tmp, { mode: 0o700 });
    try {
        for (const name of names) {
            const limit = name === names[0] ? MAX_BYTES : name === names[1] ? 65536 : 64;
            write(path.join(tmp, name), read(path.join(source, name), limit));
        }
        syncDir(tmp);
        const { serial } = JSON.parse(read(path.join(tmp, names[1])));
        const pending = preflight(state, inspect(state, tmp, serial, state.floor));
        const dest = release(state, serial);
        check(!exists(dest), 'existing-object');
        fs.renameSync(tmp, dest);
        syncDir(state.root);
        state.pending = pending;
        state.approval = null;
        state.installError = false;
    } finally {
        if (exists(tmp)) fs.rmSync(tmp, { recursive: true, force: true });
    }
}

function candidate(state) {
    if (state.rollback) {
        check(state.verified.some(item => same(item, state.rollback)), 'unverified-rollback');
        return existing(state, state.rollback);
    }
    const { item } = state.pending;
    const next = inspect(state, release(state, item.serial), item.serial, state.floor);
    check(same(preflight(state, next), state.pending), 'review-changed');
    return next;
}

function approve(state, key) {
    check(typeof key === 'string' && key.length === 64 && !state.rollback && !state.intent &&
        state.pending?.reviewKey === key, 'approval');
    candidate(state);
    state.approval = key;
}

function expand(dir, files) {
    fs.mkdirSync(dir, { mode: 0o700 });
    const dirs = new Set([dir]);
    for (const [name, file] of files) {
        const dst = path.join(dir, ...name.split('/'));
        check(contains(dir, dst), 'unsafe-path');
        let parent = dir;
        for (const part of name.split('/').slice(0, -1)) {
            parent = path.join(parent, part);
            if (dirs.has(parent)) continue;
            fs.mkdirSync(parent, { mode: 0o700 });
            dirs.add(parent);
        }
        write(dst, file.data);
    }
    for (const folder of [...dirs].reverse()) syncDir(folder);
    syncDir(path.dirname(dir));
}

function checkTree(dir, files) {
    const unseen = new Set(files.keys());
    function walk(root, prefix) {
        check(directory(root) === root, 'replaced-directory');
        for (const item of fs.readdirSync(root, { withFileTypes: true })) {
            const name = prefix + item.name, target = path.join(root, item.name);
            if (item.isDirectory()) {
                check([...unseen].some(file => file.startsWith(name + '/')), 'unexpected-directory');
                walk(target, name + '/');
            } else {
                check(item.isFile() && unseen.delete(name) &&
                    read(target, MAX_BYTES).equals(files.get(name).data), 'installed-bytes');
            }
        }
    }
    walk(dir, '');
    check(!unseen.size, 'incomplete-tree');
}

module.exports = { trust, compareVersion, paths, receive, existing, candidate, approve, expand, checkTree };
