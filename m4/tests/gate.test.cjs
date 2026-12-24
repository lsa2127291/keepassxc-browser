'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { classify } = require('../integration/relay.cjs');
const { results, testInputs } = require('../../m3/gate/upgrade.cjs');
const { contracts } = require('../../m3/gate/results.cjs');
const { protectedInputs } = require('../../m3/gate/runner.cjs');
const { assertRuns, receipt, suites } = require('../../m3/gate/policy.cjs');

function packet(object) {
    const body = Buffer.from(typeof object === 'string' ? object : JSON.stringify(object));
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32LE(body.length);
    return Buffer.concat([ prefix, body ]);
}

test('AC-037 • independent native wire tap rejects extra fields, stale versions and duplicate JSON keys', () => {
    const version = '1.3.2.9';
    const permission = { type: 'permission', allowed: false };
    const health = { type: 'health', version, ready: true, desktop: 'ok' };
    const label = data => classify(packet(data), version);
    assert.equal(label(permission), 'hold');
    assert.equal(label({ ...permission, allowed: true }), 'allow');
    assert.equal(label(health), 'ready-ok');
    for (const other of [ { count: 0 }, { mode: false }, { url: 'test' }, { value: 'test' }, { nonce: 1 } ]) {
        for (const report of [ permission, health ]) assert.equal(label({ ...report, ...other }), 'invalid');
    }
    for (const sample of [ { ...health, version: '1.3.2.8' }, { ...health, desktop: 'ready' },
        { ...permission, allowed: 0 }, { ...health, allowed: true },
        '{"type":"permission","allowed":true,"allowed":false}', 'null', '{}' ]) assert.equal(label(sample), 'invalid');
    assert.equal(classify(Buffer.concat([ packet(health), packet(permission) ]), version), 'invalid');
    assert.equal(classify(packet(health).subarray(0, 6), version), 'invalid');
});

// These fixtures exercise the controller's rejection paths only. No
// controller accepts a file or argument containing this report.
const trial = { version: '1.3.2.9', archiveSha256: 'a'.repeat(64), commit: 'b'.repeat(40), tree: 'c'.repeat(40) };
function report() {
    return { ...trial, kind: 'm4-isolated-browser-v1', source: 'test-issuer', chrome: '151.0.0.0',
        versions: [ '1.3.2.8', trial.version, '1.3.2.10', trial.version ], elapsedMs: 60000, health: 3, permissions: 3,
        cases: [
            { name: 'seed', paired: true, filled: true },
            { name: 'permission', privatePending: 1, regularPending: 12, runningSwitches: 0, missingSwitches: 0 },
            { name: 'toolbar', count: 12, glyph: '9+', matches: 2, maintenance: 'red', notifications: 0 },
            { name: 'upgrade', paired: true, filled: true, settings: true, switches: 1 },
            { name: 'fault', receipts: 0, earlyRollback: false, fileOnlyVerified: false },
            { name: 'recovery', paired: true, filled: true, settings: true, retained: 2, reinstalled: 0 },
            { name: 'privacy', unexpectedFields: 0, writes: 0, leaks: 0 }
        ] };
}

test('AC-032/039 • only the checked ZIP, real load sequence and all seven observation groups count', () => {
    const text = value => JSON.stringify(value) + '\n';
    const valid = text(report());
    assert.deepEqual(results(valid, trial), [ 7 ]);
    for (const body of [ '', 'PASS', '{}\n', valid + valid, valid + 'warning\n', text({ passed: 7 }) ]) {
        assert.throws(() => results(body, trial));
    }
    for (const field of Object.keys(trial)) {
        assert.throws(() => results(valid, { ...trial, [field]: 'changed' }));
    }
    for (const alter of [
        r => r.cases.pop(), r => r.cases.reverse(), r => { r.elapsedMs--; }, r => { r.health--; },
        r => { r.permissions--; }, r => { r.versions[0] = trial.version; }, r => { r.versions[3] = r.versions[2]; },
        r => { r.source = 'verified-m3-rehearsal'; }, r => { r.cases[0].paired = false; },
        r => { r.cases[1].runningSwitches++; }, r => { r.cases[2].matches = 0; },
        r => { r.cases[3].switches++; }, r => { r.cases[4].fileOnlyVerified = true; },
        r => { r.cases[5].filled = false; }, r => { r.cases[6].unexpectedFields++; }
    ]) {
        const value = report();
        alter(value);
        assert.throws(() => results(text(value), trial));
    }
});

test('AC-032/039 • missing, skipped, substituted or misbound upgrade checks block both gate paths', () => {
    const e = { ...trial, approval: null, sensitive: [] };
    const checks = Object.entries(suites).map(([ name, n ]) => receipt(e, name, n, name === 'upstream' ? 2 : 0));
    assert.deepEqual(checks.slice(-2).map(r => r.name), [ 'm4', 'upgrade' ]);
    assertRuns({ ...e, checks });
    const refuse = altered => assert.throws(() => assertRuns({ ...e, checks: altered }));
    for (const target of [ 'm4', 'upgrade' ]) {
        refuse(checks.filter(r => r.name !== target));
        for (const r of [ receipt(e, target, 0), receipt(e, target, suites[target] - 1, 1),
            receipt({ ...e, tree: 'd'.repeat(40) }, target, suites[target]),
            receipt(e, 'upgrade-lab', 4), { ...checks.at(-1), status: 'pending' } ]) {
            refuse(checks.map(old => old.name === target ? r : old));
        }
    }
    for (const body of [ '', '1..0\n', 'ok 1 - no-op # SKIP\n', '# pass ' + suites.m4 ]) {
        assert.throws(() => contracts('m4', body, 'linux'));
    }
});

test('AC-032/039 • inventory binds the actual protected regression source, including test helpers', () => {
    const root = path.resolve(__dirname, '../..');
    const inputs = new Map();
    for (const name of [ 'm1/browser.cjs', 'm1/mock.cjs', 'm1/identity.cjs', 'm1/identity.json',
        'keepassxc-browser/background/nacl.min.js', 'm4/integration.cjs', ...[ 'tests', 'integration', 'observer' ]
            .flatMap(dir => fs.readdirSync(path.join(root, 'm4', dir)).map(file => 'm4/' + dir + '/' + file)) ]) {
        assert.throws(() => protectedInputs([ { path: name } ]));
        inputs.set(name, { data: fs.readFileSync(path.join(root, name)) });
    }
    const paths = testInputs(inputs);
    for (const name of [ ...paths, 'm4/integration.cjs', 'm4/integration/relay.cjs', 'm4/tests/updater-lab.cjs' ]) {
        const copy = new Map(inputs);
        copy.delete(name);
        assert.throws(() => testInputs(copy));
        copy.set(name, { data: Buffer.concat([ inputs.get(name).data, Buffer.from('\n') ]) });
        assert.throws(() => testInputs(copy));
    }
});

test('AC-039 • only an exact worker bootstrap tied to script paths, bytes and version may replace the original URL', () => {
    const { canonical, jsDigest, versioned, validate } = require('../../m3/release/worker.cjs');
    const source = data => ({ data: Buffer.from(data), mode: '100644' });
    const files = new Map([ [ canonical, source("importScripts('init.js');") ], [ 'background/init.js', source('init();') ] ]);
    const manifest = { version: '1.0.2', background: { service_worker: canonical } };
    const base = jsDigest(files);
    validate(files, manifest, base);
    files.set('background/init.js', source('updated();'));
    assert.throws(() => validate(files, manifest, base), /versioned/);
    const entry = versioned(files, manifest);
    assert.match(entry.path, /^background\/m4-start-[a-f0-9]{64}\.js$/);
    assert.equal(entry.data.toString(), "'use strict';\nimportScripts('background_service.js');\n");
    const digest = jsDigest(files);
    files.set(entry.path, source(entry.data));
    manifest.background.service_worker = entry.path;
    validate(files, manifest, base);
    assert.equal(jsDigest(files), digest);
    assert.throws(() => validate(files, { ...manifest, version: '1.0.3' }, base));
    files.set('background/other.js', files.get('background/init.js'));
    files.delete('background/init.js');
    assert.throws(() => validate(files, manifest, base));
    files.set('background/init.js', files.get('background/other.js'));
    files.delete('background/other.js');
    files.set(entry.path, source(entry.data + 'injected();'));
    assert.throws(() => validate(files, manifest, base));
    files.set(entry.path, source(entry.data));
    files.set('background/m4-start-' + 'f'.repeat(64) + '.js', source(entry.data));
    assert.throws(() => validate(files, manifest, base));
});
