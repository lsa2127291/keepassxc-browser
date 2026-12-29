'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { plan, assertEvidence } = require('../gate.cjs');
const { LAB, classify, approval, source, reviewKey, receipt } = require('../gate/policy.cjs');
const { protectedInputs } = require('../gate/runner.cjs');
const { contracts, upstream, whole } = require('../gate/results.cjs');

const base = 'b'.repeat(40), head = 'a'.repeat(40), commit = 'c'.repeat(40), tree = 'd'.repeat(40);
const pull = { repository: LAB, branch: 'master', number: 1, version: '1.10.5.1', headRef: 'm3/upstream-1.10.5.1',
    tag: 'v1.10.5.1', botId: 41898282, head, upstream: head, base };
const reviewer = 99001;
function review(e) {
    return { user: { id: reviewer, type: 'User' }, id: 123, state: 'APPROVED', commit_id: e.head,
        body: 'M3-APPROVE ' + reviewKey(e, 1) };
}
function fixture() {
    const e = { repository: LAB, branch: 'master', version: pull.version, tag: pull.tag, upstream: head,
        base, head, commit, tree, archiveSha256: '1'.repeat(64), sensitive: [], approval: null };
    const required = [ [ 'build', 1 ], [ 'lint', 1 ], [ 'upstream', 22, 2 ], [ 'm1', 62 ], [ 'm2', 114 ],
        [ 'chrome', 60 ], [ 'privacy', 2 ], [ 'forms', 30 ], [ 'integration', 13 ], [ 'm4', 53 ], [ 'upgrade', 7 ] ];
    e.checks = required.map(args => receipt(e, ...args));
    return e;
}

test('AC-031 • each manifest category, including archive-only differences, requires a current review', () => {
    const cases = [
        [ 'permissions', { permissions: [ 'tabs' ] } ], [ 'permissions', { optional_permissions: [ 'history' ] } ],
        [ 'hosts', { optional_host_permissions: [ '<all_urls>' ] } ], [ 'hosts', { host_permissions: [ 'https://*.example.test/*' ] } ],
        [ 'hosts', { permissions: [ 'https://*.example.test/*' ] } ],
        [ 'content-scripts', { content_scripts: [ { all_frames: true, matches: [ '<all_urls>' ] } ] } ],
        [ 'external', { externally_connectable: { ids: [ '*' ] } } ],
        [ 'external', { web_accessible_resources: [ { matches: [ '<all_urls>' ] } ] } ],
        [ 'csp', { content_security_policy: { extension_pages: "script-src 'self'" } } ],
        [ 'identity', { key: 'changed' } ], [ 'native-host', { permissions: [ 'nativeMessaging' ] } ],
        [ 'updater', { update_url: 'https://example.test' } ]
    ];
    for (const [ flag, changed ] of cases) {
        const sensitive = classify([], {}, changed);
        assert.ok(sensitive.includes(flag), flag);
        const e = { ...fixture(), sensitive };
        assert.throws(() => approval(e, 1, reviewer, []));
        assert.equal(approval(e, 1, reviewer, [ review(e) ]).review, 123);
        assert.ok(classify([ { path: 'dist/manifest_chromium.json', old: JSON.stringify(changed) } ], {}, {}).includes(flag));
    }
    assert.deepEqual(classify([], { version: '1' }, { version: '2' }), []);
});

test('AC-031 • inspect additions and removals, dynamic script APIs, package sources and release trust', () => {
    const samples = [
        [ 'native-host', 'platform/native-host.json' ], [ 'native-host', 'worker.js', 'runtime.connectNative(host)' ],
        [ 'content-scripts', 'bootstrap.js', 'scripting.registerContentScripts([])' ],
        [ 'external', 'whatever.ts', 'runtime.onMessageExternal.addListener' ],
        [ 'permissions', 'action.js', 'browser.permissions.request({})' ],
        [ 'installer', 'mac/install.sh' ], [ 'installer', 'setup.ps1' ], [ 'updater', 'tools/updater/main.go' ],
        [ 'build', 'build.js' ], [ 'build', 'package.json', '{"scripts":{"build":"changed"}}' ],
        [ 'dependencies', 'package-lock.json', '{"packages":{"pkg":{"resolved":"https://example.test"}}}' ],
        [ 'dependencies', '.npmrc' ], [ 'dependencies', 'keepassxc-browser/background/nacl.min.js' ],
        [ 'release', '.github/workflows/release.yml' ],
        [ 'release', 'scripts/publish.sh' ], [ 'identity', 'm1/identity.json' ], [ 'trust', 'm3/trust.json' ],
        [ 'trust', '.github/CODEOWNERS' ], [ 'trust', 'm3/gate/policy.cjs' ]
    ];
    for (const [ flag, file, value = '{}' ] of samples) {
        for (const side of [ 'old', 'next' ]) {
            const sensitive = classify([ { path: file, [side]: value } ], {}, {});
            assert.ok(sensitive.includes(flag), file);
            const e = { ...fixture(), sensitive };
            assert.throws(() => approval(e, 1, reviewer, []));
            assert.equal(approval(e, 1, reviewer, [ review(e) ]).review, 123);
        }
    }
    assert.deepEqual(classify([ { path: 'README.md' }, { path: 'keepassxc-browser/icons/key.svg' },
        { path: 'keepassxc-browser/content/form.js', next: 'render()' },
        { path: 'package.json', old: '{"version":"1"}', next: '{"version":"2"}' } ], {}, {}), []);
    assert.equal(approval(fixture(), 1, NaN, []), null);
});

test('AC-031 • stale base, version, content, PR, wrong reviewer, dismissal and revocation all invalidate approval', () => {
    const e = { ...fixture(), sensitive: [ 'trust' ] }, good = review(e);
    for (const key of [ 'repository', 'branch', 'version', 'tag', 'base', 'head', 'upstream', 'commit', 'tree', 'sensitive' ]) {
        assert.throws(() => approval({ ...e, [key]: key === 'sensitive' ? [ 'csp' ] : 'other' }, 1, reviewer, [ good ]));
    }
    for (const change of [ { state: 'DISMISSED' }, { state: 'CHANGES_REQUESTED' }, { state: 'PENDING' },
        { body: good.body + ' ' }, { commit_id: base }, { user: { id: reviewer, type: 'Bot' } }, { id: null } ]) {
        assert.throws(() => approval(e, 1, reviewer, [ good, { ...good, ...change } ]));
    }
    assert.throws(() => approval(e, 2, reviewer, [ good ]));
    assert.throws(() => approval(e, 1, 17, [ good ]));
    assert.throws(() => approval(e, 1, 41898282, [ { ...good, user: { id: 41898282, type: 'User' } } ]));
});

test('AC-032 • no name-only bot, external project, hand-edited head, branch drift or self-replacement', () => {
    const validate = p => source(p, LAB, 1, 'master', base);
    validate(pull);
    for (const change of [ { botId: 1, login: 'github-actions[bot]' }, { repository: 'outside/other' },
        { number: 2 }, { branch: 'other' }, { headRef: 'm3/manual' }, { tag: 'v2.0' },
        { base: tree }, { head: commit }, { upstream: commit }, { head: base, upstream: base } ]) {
        assert.throws(() => validate({ ...pull, ...change }));
    }
    for (const file of [ 'm3/gate.cjs', 'm3/gate/results.cjs', 'm1/chrome.cjs', 'm2/tests/state.test.cjs',
        'playwright.config.ts', 'tests/page.spec.ts', '.github/workflows/m3-gate.yml', '.github/CODEOWNERS',
        'm4/integration.cjs', 'm4/integration/fixture.cjs', 'm4/tests/updater.test.cjs', 'm4/engine/verify.cjs' ]) {
        assert.throws(() => protectedInputs([ { path: file } ]));
    }
});

test('AC-032/033 • strict lab receipts bind the entire content and every run, including upgrade protection', () => {
    assertEvidence(fixture());
    for (const key of [ 'repository', 'branch', 'version', 'tag', 'base', 'head', 'upstream', 'commit', 'tree', 'archiveSha256' ]) {
        const e = fixture();
        e[key] = key === 'archiveSha256' ? '2'.repeat(64) : 'f'.repeat(40);
        assert.throws(() => assertEvidence(e));
    }
    for (const change of [
        e => { e.head = e.upstream = 'e'.repeat(40); }, e => { e.tag = e.version = '1.12.0'; },
        e => { e.sensitive.push('external'); }, e => { e.approval = { status: 'approved' }; },
        e => { e.checks.pop(); }, e => { e.checks = []; }, e => { e.checks[0] = e.checks[1]; },
        e => { e.checks.push(e.checks.at(-1)); }, e => { e.checks[3].passed = 0; },
        e => { e.checks[4].skipped = 2; }, e => { e.checks[2].passed = 24; },
        e => { e.checks[8].binding = '0'.repeat(64); }, e => { e.merge = 'enabled'; }
    ]) {
        const e = fixture();
        change(e);
        assert.throws(() => assertEvidence(e));
    }
    for (const status of [ 'pending', 'approval-required', 'skipped', 'cancelled', 'failed', 'queued' ]) {
        const e = fixture();
        e.checks[3].status = status;
        assert.throws(() => assertEvidence(e));
    }
});

test('AC-032 • status-only, empty, omitted, extra skipped and synthetic counts cannot stand in for test execution', () => {
    for (const name of [ 'm1', 'm2', 'm4' ]) {
        assert.throws(() => contracts(name, '1..0\n# pass 0', 'darwin'));
        assert.throws(() => contracts(name, 'ok 1 - placeholder\n# pass 114', 'darwin'));
    }
    for (const name of [ 'chrome', 'forms', 'integration', 'privacy' ]) {
        assert.throws(() => whole(name, 'PASS'));
        assert.throws(() => whole(name, '{"pass":true,"submissions":29,"writes":7}'));
    }
    const stats = { expected: 22, skipped: 2, unexpected: 0, flaky: 0 };
    assert.throws(() => upstream({ stats, errors: [], suites: [] }));
    const files = { 'content-scripts.spec.ts': [ 'Input field matching tests', 'Search field tests',
        'TOTP field tests', 'Password change tests' ], 'global.spec.ts': [ 'compareVersion', 'matchesWithNodeName',
        'siteMatch', 'slashNeededForUrl', 'trimURL', 'elementsOverlap', 'containsPlaceholder' ].map(x => 'Test ' + x + '()'),
    'page.spec.ts': [ 'Test getTopLevelDomainFromUrl()' ] };
    const specs = Object.entries(files).flatMap(([ file, titles ]) => titles.map(title => ({
        file, title, tests: [ 'firefox', 'chromium' ].map(projectName => {
            const skip = file === 'page.spec.ts', status = skip ? 'skipped' : 'passed';
            return { projectName, projectId: projectName, expectedStatus: status, status: skip ? status : 'expected',
                annotations: skip ? [ { type: 'skip' } ] : [], results: [ { status, retry: 0, workerIndex: 1, errors: [] } ] };
        })
    })));
    const report = { stats, specs, errors: [] };
    assert.deepEqual(upstream(report), [ 22, 2 ]);
    const swapped = structuredClone(report);
    [ swapped.specs[0].tests, swapped.specs.at(-1).tests ] = [ swapped.specs.at(-1).tests, swapped.specs[0].tests ];
    assert.throws(() => upstream(swapped));
    specs[0].tests[0].results = [];
    assert.throws(() => upstream(report));
});

test('AC-032 • actual schedule, event, repository, protected default and read-only workflow permissions', async () => {
    const yaml = fs.readFileSync(path.join(__dirname, '../../.github/workflows/m3-gate.yml'), 'utf8');
    const config = require('js-yaml').load(yaml);
    assert.deepEqual(Object.keys(config.on), [ 'schedule', 'workflow_dispatch' ]);
    assert.deepEqual(config.on.schedule, [ { cron: '47 */6 * * *' } ]);
    assert.deepEqual(Object.keys(config.on.workflow_dispatch.inputs), [ 'pr' ]);
    assert.deepEqual(config.permissions, {});
    assert.deepEqual(Object.keys(config.jobs), [ 'inspect' ]);
    const job = config.jobs.inspect;
    assert.deepEqual(job.permissions, { contents: 'read', 'pull-requests': 'read', actions: 'read' });
    assert.equal(job.steps.length, 3);
    assert.equal(job.steps[0].with['persist-credentials'], false);
    assert.equal(job.steps[0].with['fetch-depth'], 0);
    assert.equal(job.steps[0].with.ref, '${{ github.sha }}');
    assert.ok(job.steps.slice(0, 2).every(s => /^actions\/(checkout|setup-node)@[a-f0-9]{40}$/.test(s.uses)));
    assert.equal(job.steps[2].run, 'node m3/gate.cjs check');
    assert.doesNotMatch(yaml, /: write|pull_request|secrets\.|id-token|continue-on-error/);
    const workflow = '.github/workflows/m3-gate.yml';
    const env = { GITHUB_ACTIONS: 'true', GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: LAB,
        GITHUB_REPOSITORY_ID: '5', M3_SYNC_REPOSITORY: LAB, M3_SYNC_REPOSITORY_ID: '5', M3_SYNC_ENABLED: 'true',
        M3_SYNC_BRANCH: 'master', GITHUB_REF_PROTECTED: 'true', GITHUB_REF: 'refs/heads/master',
        GITHUB_WORKFLOW_REF: LAB + '/' + workflow + '@refs/heads/master', GITHUB_SHA: base, GITHUB_WORKFLOW_SHA: base,
        GITHUB_EVENT_NAME: 'schedule', M3_GATE_SCHEDULE: '47 */6 * * *', GITHUB_RUN_ID: '7', GITHUB_RUN_ATTEMPT: '1' };
    const repo = { id: 5, full_name: LAB, default_branch: 'master', fork: true, private: false };
    const runs = { id: 7, workflow_id: 9, path: workflow, head_repository: repo, repository: repo, head_branch: 'master',
        head_sha: base, status: 'in_progress', run_attempt: 1, event: 'schedule' };
    const sync = { path: '.github/workflows/m3-sync.yml', state: 'active' };
    const api = { call: async route => ({ '': repo, '/actions/workflows/m3-gate.yml': { id: 9, path: workflow, state: 'active' },
        '/actions/workflows/m3-sync.yml': sync, '/actions/runs/7': runs })[route], pages: async route => {
        assert.equal(route, '/pulls?state=open&base=master');
        const pr = { user: { id: 41898282 }, head: { repo, ref: pull.headRef }, number: 91 };
        return [ pr, { ...pr, user: { id: 3, login: 'github-actions[bot]' } }, { ...pr, head: { ref: pull.headRef, repo: { id: 8 } } } ];
    } };
    assert.deepEqual(await plan(env, api), [ 91 ]);
    for (const key of [ 'GITHUB_REF', 'GITHUB_SHA', 'GITHUB_WORKFLOW_REF', 'GITHUB_REF_PROTECTED', 'M3_SYNC_ENABLED',
        'M3_SYNC_REPOSITORY_ID', 'M3_GATE_SCHEDULE', 'GITHUB_EVENT_NAME', 'GITHUB_RUN_ATTEMPT' ]) {
        await assert.rejects(plan({ ...env, [key]: 'changed' }, api));
    }
    sync.state = 'disabled_inactivity';
    await assert.rejects(plan(env, api));
    sync.state = 'active';
    runs.event = 'workflow_dispatch';
    await assert.rejects(plan(env, api));
    assert.deepEqual(await plan({ ...env, GITHUB_EVENT_NAME: runs.event, M3_PR: '21' }, api), [ 21 ]);
    await assert.rejects(plan({ ...env, GITHUB_EVENT_NAME: runs.event, M3_PR: '21;exit' }, api));
});

test('AC-032 • Actions rehearsals and every real PR require Docker, only local synthetic checks use the host', () => {
    const { useDocker } = require('../gate/runner.cjs');
    assert.equal(useDocker(true, {}), false);
    assert.equal(useDocker(true, { GITHUB_ACTIONS: 'true', M3_RELEASE_ENABLED: 'true' }), true);
    assert.equal(useDocker(true, { GITHUB_ACTIONS: 'true', M3_FORCE_LOCAL: 'true' }), true);
    assert.equal(useDocker(false, {}), true);
    assert.equal(useDocker(false, { GITHUB_ACTIONS: 'true' }), true);
    assert.equal(useDocker(undefined, {}), true);
});

test('AC-032 • real PR commands have no host authority, trusted dependencies and fresh read-only mounts', () => {
    const { containerArgs } = require('../gate/runner.cjs');
    const dockerfile = fs.readFileSync(path.join(__dirname, '../gate/Dockerfile'), 'utf8');
    assert.match(dockerfile, /^FROM node:24-bookworm@sha256:[a-f0-9]{64}$/m);
    assert.match(dockerfile, /npm ci --ignore-scripts/);
    assert.match(dockerfile, /install --with-deps chromium firefox/);
    assert.match(dockerfile, /ENV PLAYWRIGHT_BROWSERS_PATH=\/browsers/);
    assert.match(dockerfile, /usermod --uid "\$GATE_UID" --home \/tmp\/home node/);
    assert.match(dockerfile, /COPY preflight\.cjs/);
    const command = name => containerArgs('/tmp/src', '/tmp/out', 'test-image', name, [ 'test.js' ]);
    if (process.getuid() === 0) return assert.throws(() => command('build'), /root runner/);
    for (const name of [ 'preflight', 'build', 'upstream', 'm1', 'm2', 'integration', 'm4', 'upgrade' ]) {
        const argv = command(name);
        for (const flag of [ '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges' ]) {
            assert.ok(argv.includes(flag), flag);
        }
        assert.doesNotMatch(argv.join(' '), /GITHUB|TOKEN|\.git|docker\.sock|--privileged|--env-file|--mount/);
        assert.equal(argv[argv.indexOf('--user') + 1], process.getuid() + ':' + process.getgid());
        const values = flag => argv.filter((_, i) => argv[i - 1] === flag);
        assert.deepEqual(values('-v'), [ '/tmp/src:/src:ro', '/tmp/out:/out:' + (name === 'build' ? 'rw' : 'ro') ]);
        assert.deepEqual(values('-e'), [ 'HOME=/tmp/home', 'CI=1', 'M1_HEADLESS=1', 'M1_OUTPUT=/out' ]);
        assert.deepEqual(values('--tmpfs'), [ '/tmp:rw,exec,nosuid,nodev,size=2g,mode=1777' ]);
    }
});
