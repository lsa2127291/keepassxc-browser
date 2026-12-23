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
