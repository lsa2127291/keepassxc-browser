'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { isDeepStrictEqual: same } = require('node:util');
const { assertEvidence, check, hash, classify, LAB } = require('./policy.cjs');
const { unzip, publicOnly, MAX_BYTES } = require('../release/archive.cjs');
const { canonical, jsDigest, validate } = require('../release/worker.cjs');

const ROOT = path.resolve(__dirname, '../..');
const LIMIT = 64 * 1024 * 1024;
const env = {
    PATH: '/usr/bin:/bin:/usr/local/bin', LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1',
    GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1',
    GIT_AUTHOR_NAME: 'M3 trial', GIT_AUTHOR_EMAIL: 'gate@example.invalid',
    GIT_COMMITTER_NAME: 'M3 trial', GIT_COMMITTER_EMAIL: 'gate@example.invalid',
    GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z'
};
function command(cwd, file, args, input) {
    const r = spawnSync(file, args, { cwd, env, input, timeout: 60000, maxBuffer: LIMIT });
    check(!r.error && r.status === 0, file + ' ' + args[0] + ' failed');
    return r.stdout;
}
function git(repo, ...args) {
    return command(repo, 'git', args).toString().trimEnd();
}

function init(out) {
    const repo = path.join(out, 'repo');
    fs.mkdirSync(repo);
    git(repo, 'init', '--quiet', '--template=', '--initial-branch=master');
    git(repo, 'config', 'core.hooksPath', '/dev/null');
    return repo;
}

function labRepo(out) {
    const repo = init(out);
    // Allow only project-owned development paths. Never sweep the working
    // directory for untracked profiles, archives, credentials or keys.
    const tracked = git(ROOT, 'ls-files', '-z', '--cached').split('\0').filter(Boolean);
    const additions = git(ROOT, 'ls-files', '-z', '--others', '--exclude-standard').split('\0').filter(name =>
        /^(?:m3\/(?:[A-Z]+\.md|(?:gate|sync|release|verify)\.cjs|(?:gate|sync|release)\/[\w-]+\.cjs|gate\/Dockerfile|sync\/history\.json|tests\/(?:gate|sync|release|verify)[\w-]*\.test\.cjs)|\.github\/(?:CODEOWNERS|workflows\/m3-(?:gate|release|sync)\.yml)|docs\/M[34][^/]*\.md)$/.test(name) ||
        /^m4\/(?:README\.md|engine\/mac\.c|(?:integration|updater|observer|host)\.cjs|(?:engine|observer|integration)\/[\w-]+\.cjs|tests\/(?:updater-lab|[\w-]+\.test)\.cjs)$/.test(name) ||
        /^keepassxc-browser\/background\/m4-start-[0-9a-f]{64}\.js$/.test(name) ||
        /^keepassxc-browser\/(?:background|popups|common|css)\/[\w-]*maintenance[\w-]*\.(?:js|css|html)$/i.test(name));
    for (const name of [ ...tracked, ...additions ]) {
        const src = path.join(ROOT, name);
        if (!fs.existsSync(src)) continue;
        check(fs.realpathSync(src) === src && fs.lstatSync(src).isFile() &&
            !/(?:^|\/)(?:\.env|\.npmrc|node_modules|personal|vault|passwords?|credentials?\.json|profile|secrets?|private)(?:[.\/-]|$)|\.(?:zip|kdbx?|keyx?|crx|pem|har|log)$/i.test(name),
        'unsafe snapshot input');
        if (additions.includes(name) && /^(m4|keepassxc-browser)\//.test(name)) publicOnly(fs.readFileSync(src));
        const dst = path.join(repo, name);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
    }
    git(repo, 'add', '--force', '--', '.');
    git(repo, 'commit', '-qm', 'Synthetic common ancestor');
    const version = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'))).version;
    check(/^\d+(?:\.\d+){1,3}$/.test(version), 'invalid lab version');
    const headRef = 'm3/upstream-' + version;
    git(repo, 'branch', headRef);
    git(repo, 'commit', '--allow-empty', '-qm', 'Isolated default branch');
    const base = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-q', headRef);
    fs.appendFileSync(path.join(repo, 'CHANGELOG'), '\nM3 lab only: documentation correction.\n');
    git(repo, 'commit', '-qam', 'Synthetic upstream documentation change');
    const head = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'tag', version, head);
    return { repo, pull: { repository: LAB, number: 1, branch: 'master', botId: 41898282, headRef, version,
        tag: version, upstream: head, head, base } };
}

function importRepo(out, { base, head }) {
    const tips = [ base, head ];
    check(tips.every(id => typeof id === 'string' && /^[a-f0-9]{40}$/.test(id)) && base !== head, 'invalid import revision');
    check(git(ROOT, 'rev-parse', '--is-shallow-repository') === 'false', 'incomplete trusted checkout');
    const repo = init(out);
    // Read only local objects, even for a non-tip commit. No fetch, PR URL, alternates or ref advertisement.
    const pack = path.resolve(repo, '.git/objects/pack/pack');
    command(ROOT, 'git', [ 'pack-objects', '--quiet', '--revs', '--missing=error', pack ], tips.join('\n') + '\n');
    check(tips.every(id => git(repo, 'cat-file', '-t', id) === 'commit'), 'imported object is not a commit');
    return repo;
}

function trial(repo, pull) {
    const { base, head, repository, branch, version, tag, upstream } = pull;
    git(repo, 'checkout', '--quiet', '--detach', base);
    try {
        git(repo, 'merge', '--no-ff', '--no-commit', '--no-verify', head);
        check(git(repo, 'rev-parse', 'MERGE_HEAD') === head, 'no merge');
    } catch {
        throw new Error('merge conflict, unrelated histories or already merged');
    }
    const tree = git(repo, 'write-tree');
    const commit = git(repo, 'commit-tree', tree, '-p', base, '-p', head, '-m', 'M3 isolated trial');
    git(repo, 'reset', '--hard', commit);
    return { repository, branch, version, tag, upstream, base, head, commit, tree };
}

// Read Git objects (including exact bytes and mode), never export-ignore / export-subst or a dirty checkout.
function contents(repo, commit) {
    const records = git(repo, 'ls-tree', '-rz', commit).split('\0').filter(Boolean);
    const seen = new Set();
    const files = records.map(record => {
        const match = /^(100644|100755) blob ([a-f0-9]{40})\t([^\x00-\x1f\\]+)$/.exec(record);
        check(match && !/(^|\/)(?:\.git|\.\.?|node_modules)(?:\/|$)/i.test(match[3]), 'unsafe tree entry');
        const key = match[3].normalize().toLowerCase();
        check(!seen.has(key), 'ambiguous tree entry');
        seen.add(key);
        return { mode: match[1], id: match[2], path: match[3] };
    });
    const blobs = command(repo, 'git', [ 'cat-file', '--batch' ], files.map(f => f.id + '\n').join(''));
    let offset = 0;
    for (const file of files) {
        const end = blobs.indexOf(10, offset);
        const [ id, type, size ] = blobs.toString('ascii', offset, end).split(' ');
        check(id === file.id && type === 'blob' && end > offset, 'missing git blob');
        file.data = blobs.subarray(end + 1, end + 1 + Number(size));
        offset = end + 2 + Number(size);
    }
    check(offset === blobs.length, 'truncated git contents');
    return new Map(files.map(f => [ f.path, f ]));
}

function compare(repo, e) {
    const base = contents(repo, e.base), merged = contents(repo, e.commit);
    const changes = [];
    for (const name of new Set([ ...base.keys(), ...merged.keys() ])) {
        const a = base.get(name), b = merged.get(name);
        if (a?.id !== b?.id || a?.mode !== b?.mode) changes.push({ path: name, old: a?.data, next: b?.data });
    }
    check(changes.length, 'empty trial');
    const manifest = 'keepassxc-browser/manifest.json';
    const before = JSON.parse(base.get(manifest).data), after = JSON.parse(merged.get(manifest).data);
    const sensitive = classify(changes, before, after);
    const originalScripts = before.background.service_worker === canonical ?
        jsDigest(new Map([ ...base ].filter(([ n ]) => n.startsWith('keepassxc-browser/'))
            .map(([ n, item ]) => [ n.slice('keepassxc-browser/'.length), item ]))) : null;
    return { merged, changes, before, sensitive, originalScripts };
}

function materialize(files, dir) {
    fs.mkdirSync(dir);
    for (const f of files.values()) {
        const dst = path.join(dir, f.path);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.writeFileSync(dst, f.data, { flag: 'wx', mode: parseInt(f.mode, 8) });
    }
}

// One bounded ZIP parser for gate and release. The gate still compares the complete Git inventory independently.
function inspect(archive, comparison, version) {
    const stat = fs.lstatSync(archive);
    check(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= MAX_BYTES, 'bad archive');
    const bytes = fs.readFileSync(archive);
    const payload = unzip(bytes);
    const expected = new Map([ ...comparison.merged ].filter(([ n ]) => n.startsWith('keepassxc-browser/'))
        .map(([ n, f ]) => [ n.slice('keepassxc-browser/'.length), f ]));
    check(payload.size === expected.size && payload.has('manifest.json'), 'archive inventory differs from trial');
    const manifest = JSON.parse(payload.get('manifest.json').data);
    const sensitive = classify(comparison.changes, comparison.before, manifest);
    check(manifest.version === version && JSON.parse(comparison.merged.get('package.json').data).version === version,
        'version drift');
    check(same(manifest, JSON.parse(comparison.merged.get('dist/manifest_chromium.json').data)),
        'archive differs from distribution manifest');
    for (const [ name, file ] of expected) {
        const entry = payload.get(name);
        check(entry?.mode === file.mode && file.data.equals(entry.data), 'archive differs from trial');
    }
    if (manifest.manifest_version === 3) validate(payload, manifest, comparison.originalScripts);
    return { sensitive, archiveSha256: hash(bytes) };
}

function verifyTrial(repo, e) {
    check(git(repo, 'rev-parse', 'HEAD') === e.commit && git(repo, 'rev-parse', 'HEAD^{tree}') === e.tree &&
        git(repo, 'log', '-1', '--format=%P') === e.base + ' ' + e.head && !git(repo, 'status', '--porcelain'),
    'trial changed');
}

function markLabOnce(repo, e) {
    assertEvidence(e);
    verifyTrial(repo, e);
    // One atomic ref transaction checks both tips and the tag. No default branch update.
    command(repo, 'git', [ 'update-ref', '--stdin' ], [
        'verify refs/heads/master ' + e.base, 'verify refs/heads/m3/upstream-' + e.version + ' ' + e.head,
        'verify refs/tags/' + e.tag + ' ' + e.head, 'verify HEAD ' + e.commit,
        'create refs/m3-lab/eligible/' + e.version + ' ' + e.commit, ''
    ].join('\n'));
}

module.exports = { ROOT, env, git, labRepo, importRepo, trial, compare, materialize, inspect, verifyTrial, markLabOnce };
