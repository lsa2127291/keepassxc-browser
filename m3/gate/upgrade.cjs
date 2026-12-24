'use strict';

const fs = require('node:fs');
const { isDeepStrictEqual: same } = require('node:util');
const { check, hash } = require('./policy.cjs');
const { contracts } = require('./results.cjs');

// Digest of sorted [path, sha256(bytes)] pairs for the *test* side. This is
// independent of TAP title/count checks. Editing an assertion without changing
// the test's name also requires review of this protected controller.
const inputDigest = '9527b940c842696e0b2fd11e6a31ec1b4431283965dcdfe4c3145c977e01b4e5';
function testInputs(merged) {
    check(!merged.has('m4/engine/mac-observe'), 'prebuilt Mac observer forbidden');
    const files = [ ...merged.keys() ].filter(file =>
        /^m4\/(?:integration\.cjs|(?:tests|integration|observer)\/.*)$/.test(file) ||
        [ 'm1/browser.cjs', 'm1/mock.cjs', 'm1/identity.cjs', 'm1/identity.json',
            'keepassxc-browser/background/nacl.min.js' ].includes(file)).sort();
    const tests = files.filter(file => /^m4\/tests\/[\w-]+\.test\.cjs$/.test(file));
    check([ 'extension', 'observer', 'updater', 'gate' ].every(prefix =>
        tests.some(name => name.startsWith('m4/tests/' + prefix))), 'missing M4 test family');
    check(hash(JSON.stringify(files.map(file => [ file, hash(merged.get(file).data) ]))) === inputDigest,
        'unreviewed M4 regression inputs');
    return tests;
}

// Do not trust a green exit, test-issued proof, summary flag or named script.
// Independently reconcile the public observations with this exact trial.
function results(text, e) {
    check(typeof text === 'string' && text.length < 8192 && /^\{[^\n]+\}\n$/.test(text), 'missing M4 report');
    const report = JSON.parse(text);
    check(JSON.stringify(report) + '\n' === text, 'ambiguous M4 report');
    const { chrome, versions, elapsedMs, health, permissions } = report;
    const validVersion = v => typeof v === 'string' && /^\d+(?:\.\d+){1,3}$/.test(v) &&
        v.split('.').every(n => Number(n) <= 65535);
    const rank = v => v.split('.').concat([ 0, 0, 0 ]).slice(0, 4)
        .reduce((n, part) => n * 65536n + BigInt(part), 0n);
    check(typeof chrome === 'string' && /^\d+\.\d+\.\d+\.\d+$/.test(chrome) &&
        Array.isArray(versions) && versions.length === 4 && versions.every(validVersion) &&
        versions[1] === e.version && versions[3] === e.version &&
        rank(versions[0]) < rank(e.version) && rank(versions[2]) > rank(e.version) &&
        Number.isSafeInteger(elapsedMs) && elapsedMs >= 60000 &&
        Number.isSafeInteger(health) && health >= 3 && Number.isSafeInteger(permissions) && permissions >= 3,
    'invalid M4 observations');
    const cases = [
        { name: 'seed', paired: true, filled: true },
        { name: 'permission', privatePending: 1, regularPending: 12, runningSwitches: 0, missingSwitches: 0 },
        { name: 'toolbar', count: 12, glyph: '9+', matches: 2, maintenance: 'red', notifications: 0 },
        { name: 'upgrade', paired: true, filled: true, settings: true, switches: 1 },
        { name: 'fault', receipts: 0, earlyRollback: false, fileOnlyVerified: false },
        { name: 'recovery', paired: true, filled: true, settings: true, retained: 2, reinstalled: 0 },
        { name: 'privacy', unexpectedFields: 0, writes: 0, leaks: 0 }
    ];
    check(same(report, { kind: 'm4-isolated-browser-v1', source: 'test-issuer', version: e.version,
        archiveSha256: e.archiveSha256, commit: e.commit, tree: e.tree, chrome, versions,
        elapsedMs, health, permissions, cases }), 'invalid M4 regression report');
    return [ cases.length ];
}

// Never forward raw TAP, stacks or browser output from a candidate. Use only
// exact stage/operation matches and bounded public counters for diagnostics.
function diagnostic(stderr) {
    const stages = ('input first-install seed-browser seed-verify stage-upgrade missing-permission ' +
        'private-submission regular-submissions maintenance clear-regular clear-private exit-upgrade ' +
        'candidate-browser candidate-verify stage-fault load-fault timeout file-rollback recovery-browser ' +
        'recovery-verify quarantine privacy').split(' ');
    const operations = ('launch cold-login worker fault-code desktop pairing fill open-form attach-form ' +
        'form-ready measurement click site-count session-count popup toolbar panel').split(' ');
    const fallback = { stage: 'unknown' };
    const rows = (stderr || '').split(/\r?\n/).filter(line => line.startsWith('{'));
    if (rows.length !== 1 || rows[0].length > 2048) return fallback;
    let row;
    try { row = JSON.parse(rows[0]); } catch { return fallback; }
    const stage = stages.find(name => name === row?.stage);
    if (row?.pass !== false || !stage) return fallback;
    const detail = { stage, operation: operations.find(name => name === row.operation) || 'unknown' };
    for (const key of [ 'attempt', 'posts', 'rows', 'warnings', 'errors', 'leaks', 'writes', 'held',
        'allowed', 'invalid', 'disconnected' ]) {
        if (Number.isInteger(row[key]) && row[key] >= 0 && row[key] <= 10000) detail[key] = row[key];
    }
    return detail;
}

function regression(merged, execute, record, archive, platform, e) {
    const paths = testInputs(merged);
    function sameArchive() {
        check(fs.lstatSync(archive).isFile() && hash(fs.readFileSync(archive)) === e.archiveSha256,
            'archive changed during M4 checks');
    }
    sameArchive();
    record('m4', contracts('m4', execute('m4', [
        '--test', '--test-reporter=tap', ...paths
    ]), platform));
    sameArchive();
    const report = execute('upgrade', [ 'm4/integration.cjs', '--gate', e.version, e.archiveSha256, e.commit, e.tree ]);
    sameArchive();
    record('upgrade', results(report, e));
}

module.exports = { diagnostic, regression, results, testInputs };
