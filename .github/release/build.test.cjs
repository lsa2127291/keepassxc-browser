'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const { load } = require('js-yaml');
const { hash } = require('../../m3/gate/policy.cjs');
const { approved, firstRelease } = require('./build.cjs');

const yaml = readFileSync(join(__dirname, '../workflows/production.yml'));
const spec = load(yaml.toString());
const record = Buffer.from('| AC-040 | PASS | fixture |\n');
const commit = 'a'.repeat(40);
const env = {
    GITHUB_SERVER_URL: 'https://github.com', GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REPOSITORY: 'lsa2127291/keepassxc-browser', GITHUB_REPOSITORY_ID: '1508547376',
    GITHUB_ACTOR_ID: '8937941', GITHUB_REF: 'refs/heads/master', GITHUB_REF_PROTECTED: 'true',
    GITHUB_RUN_ATTEMPT: '1', GITHUB_SHA: commit, GITHUB_WORKFLOW_SHA: commit, RELEASE_COMMIT: commit,
    GITHUB_WORKFLOW_REF: 'lsa2127291/keepassxc-browser/.github/workflows/production.yml@refs/heads/master',
    RELEASE_ACCEPTANCE_SHA256: hash(record), RELEASE_WORKFLOW_SHA256: hash(yaml)
};

test('AC-033 approval binds every event, identity, ref, workflow and acceptance input', () => {
    approved(env, record, yaml);
    for (const key of Object.keys(env)) {
        assert.throws(() => approved({ ...env, [key]: undefined }, record, yaml));
        assert.throws(() => approved({ ...env, [key]: 'x' + env[key] }, record, yaml));
    }
    assert.throws(() => approved(env, record, Buffer.concat([yaml, Buffer.from('\n')])));
    assert.throws(() => approved(env, Buffer.concat([record, Buffer.from('\n')]), yaml));
});

test('AC-040 a missing, failed, ambiguous or blocked result cannot be released even with matching pins', () => {
    for (const value of ['', 'PASS', '| AC-040 | BLOCKED |', '| AC-040 | FAIL |', record + '' + record,
        record + '| AC-040 | BLOCKED |', '| AC-040 | PASSING |']) {
        const bytes = Buffer.from(value);
        assert.throws(() => approved({ ...env, RELEASE_ACCEPTANCE_SHA256: hash(bytes) }, bytes, yaml), /incomplete/);
    }
});

test('AC-033 no runtime, dependency or test substitution can enter this first release', () => {
    const diff = { changes: [{ path: '.github/workflows/production.yml', next: yaml }], sensitive: ['release', 'trust'] };
    firstRelease(diff);
    for (const file of ['keepassxc-browser/manifest.json', 'm3/gate/runner.cjs', 'm4/updater.cjs',
        'm5/session/run.cjs', '.github/workflows/extra.yml', 'package-lock.json', 'build.js', '.github/CODEOWNERS']) {
        assert.throws(() => firstRelease({ ...diff, changes: [...diff.changes, { path: file, next: Buffer.from('x') }] }));
    }
    assert.throws(() => firstRelease({ ...diff, changes: [{ path: 'README.md' }] }));
    assert.throws(() => firstRelease({ ...diff, sensitive: [] }));
});

test('AC-033 the publisher consumes only the tested artifact and cannot run checkout or project code', () => {
    const { build, publish } = spec.jobs;
    assert.deepEqual(spec.on, { workflow_dispatch: null });
    assert.deepEqual(spec.permissions, {});
    assert.deepEqual(Object.keys(spec.jobs), ['build', 'publish']);
    assert.deepEqual(build.permissions, { contents: 'read' });
    assert.equal(publish.needs, 'build');
    assert.match(publish.if, /needs.build.result == 'success'/);
    assert.equal(publish.environment, 'production');
    assert.deepEqual(Object.keys(publish.permissions).sort(), ['attestations', 'contents', 'id-token']);
    assert.ok(Object.values(publish.permissions).every(access => access === 'write'));
    const actions = job => job.steps.filter(step => step.uses).map(step => step.uses);
    assert.deepEqual(actions(publish).map(name => name.split('@')[0]), ['actions/download-artifact', 'actions/attest']);
    for (const item of [...actions(build), ...actions(publish)]) assert.match(item, /^actions\/[a-z-]+@[0-9a-f]{40}$/);
    for (const job of [build, publish]) {
        for (const step of job.steps) {
            assert.ok(!step['continue-on-error'] && !step.if);
            if (step.run) assert.equal(spawnSync('bash', ['-n'], { input: step.run }).status, 0);
        }
    }
    const command = publish.steps.at(-1).run;
    for (const guard of ['gh attestation verify', '--source-ref', '--source-digest', '--signer-workflow',
        '--signer-digest', '--deny-self-hosted-runners', 'git ls-remote', 'test -z "$refs"']) {
        assert.ok(command.includes(guard) && command.indexOf(guard) < command.indexOf('gh release create'));
    }
    assert.match(command, /--target "\$GITHUB_SHA"/);
    assert.doesNotMatch(command, /--clobber|--prerelease|m3-lab|npm |node /);
});
