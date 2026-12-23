'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { load } = require('js-yaml'); // Existing package-lock dev dependency. Never loaded by the writer.
const { github, WORKFLOW_DIGEST } = require('../sync/github.cjs');

const file = path.join(__dirname, '../../.github/workflows/m3-sync.yml');
const bytes = readFileSync(file);
const workflow = load(bytes.toString());

test('AC-032 • parse the actual YAML and pin the schedule, opt-in and protected workflow conditions', () => {
    assert.equal(createHash('sha256').update(bytes).digest('hex'), WORKFLOW_DIGEST);
    assert.deepEqual(workflow.on, { schedule: [ { cron: '17 */6 * * *' } ], workflow_dispatch: null });
    assert.deepEqual(workflow.permissions, {});
    assert.deepEqual(workflow.concurrency, { group: 'm3-upstream-discovery', 'cancel-in-progress': false });
    assert.deepEqual(Object.keys(workflow.jobs), [ 'discover' ]);
    const job = workflow.jobs.discover;
    assert.equal(job['runs-on'], 'ubuntu-24.04');
    assert.equal(job['timeout-minutes'], 15);
    assert.deepEqual(job.permissions, { actions: 'read', contents: 'write', 'pull-requests': 'write' });
    const required = [
        "vars.M3_SYNC_ENABLED == 'true'", 'vars.M3_SYNC_REPOSITORY == github.repository',
        'vars.M3_SYNC_REPOSITORY_ID == github.repository_id',
        'vars.M3_SYNC_BRANCH == github.event.repository.default_branch',
        'github.event.repository.fork == true', 'github.event.repository.private == false',
        "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)",
        'github.ref_protected == true', 'github.workflow_sha == github.sha',
        "github.workflow_ref == format('{0}/.github/workflows/m3-sync.yml@{1}', github.repository, github.ref)",
        "(github.event_name == 'workflow_dispatch' || (github.event_name == 'schedule' && " +
            "github.event.schedule == '17 */6 * * *'))"
    ];
    assert.equal(job.if.replace(/\s+/g, ' '), required.join(' && '));
});

test('AC-032 • the writer checks out only trusted discovery files and runs no PR/build/install commands', () => {
    const { steps } = workflow.jobs.discover;
    assert.equal(steps.length, 3);
    const [ checkout, setup, writer ] = steps;
    assert.match(checkout.uses, /^actions\/checkout@[a-f0-9]{40}$/);
    assert.deepEqual(checkout.with, {
        ref: '${{ github.sha }}', 'persist-credentials': false, submodules: false,
        'sparse-checkout-cone-mode': false, 'sparse-checkout': '/m3/sync.cjs\n/m3/sync/\n'
    });
    assert.match(setup.uses, /^actions\/setup-node@[a-f0-9]{40}$/);
    assert.deepEqual(setup.with, { 'node-version': '24', 'package-manager-cache': false });
    assert.equal(writer.run, 'node m3/sync.cjs');
    assert.equal(writer.env.GH_TOKEN, '${{ github.token }}');
    assert.equal(writer.env.M3_SYNC_SCHEDULE, '${{ github.event.schedule }}');
    for (const variable of [ 'M3_SYNC_ENABLED', 'M3_SYNC_REPOSITORY', 'M3_SYNC_REPOSITORY_ID', 'M3_SYNC_BRANCH' ]) {
        assert.equal(writer.env[variable], '${{ vars.' + variable + ' }}');
    }
    assert.doesNotMatch(bytes.toString(), /pull_request_target|workflow_run|secrets\.|npm |id-token|attestations/);
});

test('AC-032 • local execution is disabled and the shared read-only client cannot mutate GitHub', async () => {
    const secret = 'test-value-not-for-output';
    const result = spawnSync(process.execPath, [ path.join(__dirname, '../sync.cjs') ],
        { env: { GH_TOKEN: secret }, encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /sync-not-enabled-on-protected-default/);
    assert.ok(!(result.stderr + result.stdout).includes(secret));
    let requests = 0;
    const reject = () => { requests++; throw Error('no HTTP'); };
    for (const repository of [ 'keepassxreboot/keepassxc-browser', 'example/..', 'example/../other', 'x?y/z' ]) {
        assert.throws(() => github(repository, secret, reject), /invalid-fork/);
    }
    for (const writable of [ false, true ]) {
        const api = github('example/repo', secret, reject, writable);
        for (const [ method, endpoint, body ] of [
            [ 'DELETE', '/git/refs/heads/main' ], [ 'PUT', '/pulls/1/merge' ], [ 'POST', '/releases' ],
            [ 'POST', '/git/refs', { ref: 'refs/heads/main' } ], [ 'PATCH', '/git/refs/heads/main' ],
            [ 'PUT', '/contents/m3-sync.json', { branch: 'main' } ], [ 'POST', '/actions/workflows/x/dispatches' ]
        ]) {
            await assert.rejects(api.call(endpoint, method, body), /forbidden-api-operation/);
        }
        if (!writable) await assert.rejects(api.call('/pulls', 'POST', { head: 'm3/upstream-2.0' }), /forbidden/);
    }
    assert.equal(requests, 0);
});
