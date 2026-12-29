'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { integrationDiagnostic } = require('../gate/runner.cjs');
const { whole } = require('../gate/results.cjs');
const names = 'updates correction blocked readback withdrawal ordering privacy quiet throttle manual waiting recovery fallback'.split(' ');
const rows = names.map((stage, i) => JSON.stringify({ stage, pass: true, errors: 0, leaks: 0,
    submissions: [ 2, 1, 1, 1, 4, 7, 2, 2, 6, 0, 1, 1, 1 ][i], writes: [ 1, 2, 0, 1, 0, 0, 0, 0, 0, 1, 1, 1, 0 ][i] }));
const fail = stage => JSON.stringify({ stage, pass: false });

test('AC-039 • only fixed M4 failure stages and bounded counters leave the runner', () => {
    const { diagnostic, results } = require('../gate/upgrade.cjs');
    const row = { stage: 'regular-submissions', pass: false, operation: 'session-count',
        attempt: 5, posts: 5, rows: 4, warnings: 0, errors: -1, invalid: 20000, leaks: 'one',
        detail: 'private input', allowed: true, held: 1.5 };
    const line = JSON.stringify(row);
    assert.deepEqual(diagnostic('untrusted text\n' + line + '\n'), { stage: row.stage, operation: row.operation,
        attempt: 5, posts: 5, rows: 4, warnings: 0 });
    assert.deepEqual(diagnostic(JSON.stringify({ stage: 'timeout', pass: false, operation: row.detail })),
        { stage: 'timeout', operation: 'unknown' });
    for (const text of [ '', line + '\n' + line, '{', fail(row.detail), JSON.stringify({ ...row, pass: true }) ]) {
        assert.deepEqual(diagnostic(text), { stage: 'unknown' });
    }
    assert.throws(() => results('{"version":"x","version":"y"}\n', {}), /ambiguous/);
});

test('AC-032 • only count verified consecutive groups, with a finite integration failure vocabulary', () => {
    const phases = [ 'updates-two-namesakes', 'correction-new-consent', 'blocked-read-only', 'readback-send',
        'withdrawal-discard', 'ordering-first-record', 'privacy-relock', 'privacy-private-projection',
        'throttle-299999', 'manual-command', 'waiting-real-timeout', 'recovery-no-replay', 'fallback-real-popup' ];
    for (const [ i, group ] of names.entries()) {
        const prefix = rows.slice(0, i).join('\n');
        for (const stage of [ group + '-setup', phases[i], group + '-cleanup' ]) {
            assert.deepEqual(integrationDiagnostic(prefix, fail(stage)), { passed: i, group, stage });
            assert.deepEqual(integrationDiagnostic('', fail(stage), group), { passed: 0, group, stage });
        }
        assert.throws(() => whole('integration', prefix));
    }
    assert.deepEqual(whole('integration', rows.join('\n')), [ 13 ]);
    for (const suffix of [ rows[0], rows[2], '{', fail('receipt-counts'),
        JSON.stringify({ ...JSON.parse(rows[1]), writes: 99 }) ]) {
        assert.deepEqual(integrationDiagnostic(rows[0] + '\n' + suffix, ''), { passed: 1, group: 'correction', stage: 'unknown' });
    }
});

test('AC-032 • no raw child output, invented stages, cross-group stages or duplicate failure signals reach Actions', () => {
    const sample = 'never-forward-this-value';
    for (const stderr of [ undefined, sample, fail('updates-' + sample), fail('recovery-attach'),
        fail('updates-setup') + '\n' + fail('updates-cleanup'), fail('updates-setup') + sample,
        JSON.stringify({ stage: 'updates-setup', pass: false, note: sample }) ]) {
        assert.deepEqual(integrationDiagnostic('', stderr), { passed: 0, group: 'updates', stage: 'unknown' });
    }
    const filename = require.resolve('../gate/runner.cjs');
    const fromRunner = createRequire(filename);
    const mod = { exports: {} }, messages = [];
    let calls = 0;
    vm.runInNewContext(fs.readFileSync(filename, 'utf8') + '\nmodule.exports.run = run;', {
        module: mod, __dirname: path.dirname(filename), console: { error: line => messages.push(line) },
        require: id => id === 'node:child_process' ? { spawnSync() {
            calls++;
            return { status: 1, stdout: rows.slice(0, 5).join('\n') + '\n' + fail('receipt-counts'),
                stderr: sample + '\n' + fail('ordering-release-rejected') + '\n' + sample };
        } } : fromRunner(id)
    });
    assert.throws(() => mod.exports.run('.', 'integration', 'docker', [], {}), /did not finish/);
    assert.equal(calls, 1);
    assert.equal(messages.length, 1);
    assert.deepEqual(JSON.parse(messages[0]), { executor: 'linux-docker', name: 'integration', exit: 1,
        timeout: false, passed: 5, group: 'ordering', stage: 'ordering-release-rejected' });
});

const { chromeArgs, chromeDiagnostic } = require('../gate/runner.cjs');
test('AC-032 • bounded Chrome progress, exact stages and the expected synthetic outcome of each round', () => {
    const stdout = [ 'warm', 'cold' ].flatMap(mode =>
        [ 5, 10, 15, 20, 25, 30 ].map(n => 'progress ' + mode + ' ' + n)).join('\n');
    const record = chromeDiagnostic(stdout, "FAIL cold 29 discard banner expire AssertionError [ERR_ASSERTION] [ '.cjs:137' ]");
    assert.deepEqual(record, { progress: [ 40, 45, 50, 55, 60 ], mode: 'cold', round: 30,
        outcome: 'discard', stage: 'banner expire', error: 'AssertionError', frames: [] });
    for (const mode of [ 'warm', 'cold' ]) {
        for (let i = 0; i < 30; i++) {
            const outcome = [ 'success', 'drop', 'cancel', 'failed', 'discard' ][i % 5];
            const summary = chromeDiagnostic('', 'FAIL ' + mode + ' ' + i + ' ' + outcome + ' restore TimeoutError []');
            assert.equal(summary.round, i + 1);
            assert.equal(summary.mode, mode);
            assert.equal(summary.stage, 'restore');
        }
    }
    assert.equal(chromeDiagnostic('', 'FAIL AC-011 private registration Error undefined').stage, 'AC-011 private registration');
    for (const stage of [ 'cold 30 success restore', 'warm 1 cancel confirm', 'cold 1 drop locked projection',
        'warm 4 discard banner expire', 'cold 2 cancel private-string', 'AC-018 high occupancy extra' ]) {
        assert.equal(chromeDiagnostic('', 'FAIL ' + stage + ' Error []').stage, 'unknown');
    }
    assert.throws(() => whole('chrome', stdout));
});

test('AC-032 • Chrome error observer preserves failure and only identifies matching approved source frames', t => {
    const { spawnSync } = require('node:child_process');
    const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'm3-frames-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const dir = path.join(tmp, 'm1');
    fs.mkdirSync(dir);
    const source = fs.readFileSync(path.join(__dirname, '../../m1/chrome.cjs'), 'utf8');
    const handler = source.slice(source.lastIndexOf('run().catch(error => {'));
    fs.writeFileSync(path.join(dir, 'other.cjs'), "module.exports = () => require('node:assert/strict').fail('hidden-sentinel');\n");
    fs.writeFileSync(path.join(dir, 'browser.cjs'), "\nmodule.exports = () => require('./other.cjs')();\n");
    fs.writeFileSync(path.join(dir, 'chrome.cjs'), "const stage = 'warm 3 failed confirm';\n\n" +
        "async function run() { require('./browser.cjs')(); }\n" + handler);
    const invoke = args => spawnSync(process.execPath, args, { cwd: tmp, env: { HOME: tmp, TMPDIR: tmp }, encoding: 'utf8' });
    const ordinary = invoke([ 'm1/chrome.cjs' ]);
    const observed = invoke(chromeArgs());
    assert.equal(ordinary.status, 1);
    assert.equal(observed.status, ordinary.status);
    assert.ok(observed.stderr.startsWith(ordinary.stderr));
    const result = chromeDiagnostic(observed.stdout, observed.stderr);
    assert.equal(result.stage, 'confirm');
    assert.equal(result.error, 'AssertionError');
    assert.deepEqual(result.frames.slice(0, 2), [ { file: 'm1/browser.cjs', line: 2 }, { file: 'm1/chrome.cjs', line: 3 } ]);
    assert.doesNotMatch(JSON.stringify(result), /other|hidden-sentinel|m3-frames-/);
});

test('AC-032 • raw Chrome text, mixed signals, invented progress and unmatched or out-of-range lines stay private', () => {
    const marker = 'hidden-text';
    const stdout = 'progress cold 36\nprogress warm 5\nprogress warm 10 ' + marker + '\nprogress warm 5';
    const header = "FAIL bootstrap Error [ '.cjs:75', '.cjs:469', '.cjs:464' ]";
    const result = chromeDiagnostic(stdout, header + '\nM3-LOC C75 B464 C469 C12\n' + marker);
    assert.deepEqual(result, { progress: [ 5 ], stage: 'bootstrap', error: 'Error',
        frames: [ { file: 'm1/chrome.cjs', line: 75 } ] });
    for (const extra of [ 'M3-LOC B75\nM3-LOC C75', 'M3-LOC C75 ' + marker, 'M3-LOC X75', 'FAIL bootstrap Error []' ]) {
        assert.deepEqual(chromeDiagnostic('', header + '\n' + extra).frames, []);
    }
    const unknown = chromeDiagnostic(marker, 'FAIL bootstrap SomethingPrivate []');
    assert.equal(unknown.error, 'unknown');
    assert.doesNotMatch(JSON.stringify(unknown), /SomethingPrivate|hidden-text/);
    for (const [ file, code ] of [ [ 'chrome', 'C' ], [ 'browser', 'B' ] ]) {
        const n = fs.readFileSync(path.join(__dirname, '../../m1', file + '.cjs'), 'utf8').trimEnd().split('\n').length;
        const input = "FAIL bootstrap Error [ '.cjs:" + n + "', '.cjs:" + (n + 1) + "' ]\nM3-LOC " + code + n + ' ' + code + (n + 1);
        assert.deepEqual(chromeDiagnostic('', input).frames, [ { file: 'm1/' + file + '.cjs', line: n } ]);
    }
});
