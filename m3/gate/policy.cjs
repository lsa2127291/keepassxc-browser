'use strict';
const { createHash } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');

const LAB = 'm3-lab/keepassxc-browser';
const SHA = /^(?!0+$)[a-f0-9]{40}$/;
const DIGEST = /^(?!0+$)[a-f0-9]{64}$/;
const CATEGORIES = [ 'permissions', 'hosts', 'content-scripts', 'external', 'csp', 'identity',
    'native-host', 'installer', 'updater', 'build', 'dependencies', 'release', 'trust' ];
const hash = data => createHash('sha256').update(data).digest('hex');
const positive = n => Number.isSafeInteger(n) && n > 0;
const lintConfig = file => /(?:^|\/)eslint\.config\./i.test(file);
function check(ok, reason) {
    if (!ok) throw new Error(reason);
}

function source(p, repository, number, branch, base) {
    check(p.repository === repository && p.number === number && positive(number) && p.branch === branch &&
        p.base === base && p.botId === 41898282 && p.headRef === 'm3/upstream-' + p.version &&
        p.upstream === p.head && [ p.head, p.base ].every(s => typeof s === 'string' && SHA.test(s)) &&
        p.base !== p.head && typeof p.version === 'string' &&
        /^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){1,3}$/.test(p.version) &&
        p.version.split('.').every(n => Number(n) < 65536) && [ p.version, 'v' + p.version ].includes(p.tag),
    'untrusted or stale PR');
    return p;
}

// Use both sides of the final diff, including deletions, and the actual archive manifest.
function classify(changes, before, unpacked) {
    const flags = new Set();
    const add = (...names) => names.forEach(name => flags.add(name));
    function manifest(a, b) {
        const changed = (...keys) => keys.some(k => !same(a[k], b[k]));
        if (changed('permissions', 'optional_permissions')) {
            add('permissions');
            const all = m => [ ...(m.permissions || []), ...(m.optional_permissions || []) ];
            const hosts = m => all(m).filter(x => x.includes('://') || x === '<all_urls>');
            if (!same(hosts(a), hosts(b))) add('hosts');
            if (all(a).includes('nativeMessaging') !== all(b).includes('nativeMessaging')) add('native-host');
        }
        if (changed('host_permissions', 'optional_host_permissions', 'web_accessible_resources', 'file_browser_handlers')) add('hosts');
        if (changed('content_scripts', 'user_scripts')) add('content-scripts');
        if (changed('externally_connectable', 'web_accessible_resources', 'oauth2', 'cross_origin_opener_policy',
            'cross_origin_embedder_policy')) add('external');
        if (changed('content_security_policy', 'sandbox')) add('csp');
        if (changed('key', 'applications', 'browser_specific_settings')) add('identity');
        if (changed('update_url', 'minimum_chrome_version')) add('updater');
        if (changed('incognito', 'storage', 'manifest_version')) add('trust');
    }
    manifest(before, unpacked);
    for (const { path, old, next } of changes) {
        const name = path.toLowerCase();
        const json = data => data ? JSON.parse(data) : {};
        if (lintConfig(name)) add('build', 'trust');
        if (/(^|\/)manifest(?:[._-][^/]*)?\.json$/.test(name)) manifest(json(old), json(next));
        if (/(^|\/)(?:native[-_.]?messaging|native[-_.]?host|proxy|hosts?)(?:[./_-]|$)|background\/client\.js$/.test(name)) add('native-host');
        if (/^m1\/identity\.|(?:extension|custom)[-_.]?id\b/.test(name)) add('identity', 'native-host');
        if (/(^|[./_-])(?:(?:un)?install(?:er|ation)?s?|setup)(?:[./_-]|$)|installer\.|\.(msi|pkg|dmg)$/.test(name)) add('installer');
        if (/(^|[./_-])(?:updat(?:e|er|ing)|upgrad(?:e|er)|rollback)s?(?:[./_-]|$)|updater\.|^m4\//.test(name)) add('updater');
        if (/(^|[./_-])(?:build|bundl(?:e|er)|webpack|rollup|vite|gulpfile|gruntfile|makefile|dockerfile|packag(?:e|ing)|scripts?)(?:[./_-]|$)/.test(name) &&
            !/(^|\/)package(?:-lock)?\.json$/.test(name)) add('build');
        if (/(^|\/)(?:\.npmrc|\.yarnrc.*|\.gitmodules|.*\.lock|pnpm-lock\.yaml|npm-shrinkwrap\.json|(?:vendor|node_modules)\/.*|.*\.min\.js|requirements\.txt|cargo\.toml|go\.mod|pyproject\.toml)$/.test(name)) add('dependencies');
        if (/(^|\/)package(?:-lock)?\.json$/.test(name)) {
            const normalize = raw => {
                const obj = json(raw);
                delete obj.version;
                if (obj.packages?.['']) delete obj.packages[''].version;
                return obj;
            };
            const a = normalize(old), b = normalize(next);
            if (!same(a.scripts, b.scripts) || !same(a.main, b.main)) add('build');
            delete a.scripts;
            delete b.scripts;
            if (!same(a, b)) add('dependencies');
        }
        if (/^\.github\/(?:workflows|actions)\/|(?:^|[./_-])(?:release|publish|deploy|distribution|signing|ci)(?:[./_-]|$)/.test(name)) add('release');
        if (/^m3\/|^\.github\/(?:workflows|actions)\/|(?:^|[./_-])(?:trust\w*|policy|codeowners|signing|certs?|secrets?|keys?|identity|gate|verification|allowlist|approv\w*)(?:[./_-]|$)|\.(pem|crt|pub)$/.test(name) &&
            !/\.(svg|png|jpg)$/.test(name)) add('trust');
        if (/\.(?:[cm]?[jt]sx?|json|py|sh|ps1|swift|go|rs|html)$/.test(name) && !/manifest[^/]*\.json$/.test(name)) {
            const content = String(old || '') + '\n' + String(next || '');
            if (/connectNative|sendNativeMessage|nativeHostName|allowed_origins|NativeMessagingHosts/i.test(content)) add('native-host');
            if (/(?:register|update|unregister|getRegistered)ContentScripts|executeScript|insertCSS|userScripts\./.test(content)) add('content-scripts');
            if (/on(?:Connect|Message)External|externally_connectable/.test(content)) add('external');
            if (/Content-Security-Policy|content_security_policy/i.test(content)) add('csp');
            if (/permissions\s*\.\s*request\b/.test(content)) add('permissions', 'hosts');
        }
    }
    return [ ...flags ].sort();
}

// The tree binds every reviewed file byte. ZIP timestamps are not stable between builds.
// Check receipts additionally bind the bytes of this particular ZIP.
function reviewKey(e, number) {
    return hash(JSON.stringify([ 'm3-review-v1', e.repository, number, e.branch, e.version, e.tag, e.upstream,
        e.base, e.head, e.commit, e.tree, e.sensitive ]));
}
function approval(e, number, reviewer, reviews) {
    if (!e.sensitive.length) return null;
    const key = reviewKey(e, number);
    const last = reviews.findLast(r => r.user?.id === reviewer);
    check(positive(reviewer) && reviewer !== 41898282 && last?.user.type === 'User' && positive(last.id) &&
        last.commit_id === e.head && last.state === 'APPROVED' && last.body === 'M3-APPROVE ' + key,
    'sensitive review missing, stale or revoked');
    return { reviewer, review: last.id, key };
}

const suites = Object.freeze({
    build: 1, lint: 1, upstream: 22, m1: 62, m2: 114,
    chrome: 60, privacy: 2, forms: 30, integration: 13, 'upgrade-lab': 4
});
function receipt(e, name, passed, skipped = 0) {
    const result = { name, status: 'passed', passed, skipped };
    const binding = hash(JSON.stringify([ 'm3-check-v1', reviewKey(e, e.number || 1), e.approval, e.archiveSha256, result ]));
    return { ...result, binding };
}

function assertRuns(e, lab = false) {
    check(typeof e.archiveSha256 === 'string' && DIGEST.test(e.archiveSha256), 'missing archive digest');
    const expected = Object.entries(suites).filter(([ name ]) => lab || name !== 'upgrade-lab');
    check(Array.isArray(e.checks) && e.checks.length === expected.length, 'required checks missing');
    expected.forEach(([ name, count ], i) => {
        const r = e.checks[i];
        const excluded = name === 'upstream' ? 2 : name === 'm2' && r?.skipped === 1 ? 1 : 0;
        check(same(r, receipt(e, name, count - (name === 'm2' ? excluded : 0), excluded)), 'invalid ' + name + ' check');
    });
}

function assertEvidence(e) {
    check(same(Object.keys(e).sort(), [ 'repository', 'branch', 'version', 'tag', 'upstream', 'base', 'head',
        'commit', 'tree', 'archiveSha256', 'sensitive', 'approval', 'checks' ].sort()), 'evidence schema');
    source({ ...e, number: 1, botId: 41898282, headRef: 'm3/upstream-' + e.version }, LAB, 1, 'master', e.base);
    check([ e.commit, e.tree ].every(x => typeof x === 'string' && SHA.test(x)) &&
        new Set([ e.commit, e.tree, e.base, e.head ]).size === 4 &&
        typeof e.archiveSha256 === 'string' && DIGEST.test(e.archiveSha256), 'bad content identifiers');
    check(Array.isArray(e.sensitive) && same(e.sensitive, [ ...new Set(e.sensitive) ].sort()) &&
        e.sensitive.every(c => CATEGORIES.includes(c)), 'unknown sensitivity');
    // The lab has exactly one ordinary change, no review authority and no real device check.
    check(e.sensitive.length === 0 && e.approval === null, 'lab cannot supply a human review');
    assertRuns(e, true);
}

module.exports = { LAB, approval, assertEvidence, assertRuns, check, classify, hash, lintConfig, positive, receipt, reviewKey, source, suites };
