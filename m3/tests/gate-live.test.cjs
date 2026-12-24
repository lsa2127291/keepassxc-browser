'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const tree = require('../gate/tree.cjs');
const policy = require('../gate/policy.cjs');

// Drive the private read-only controller with a real Git trial, a simulated GitHub reader
// and synthetic runner receipts. No mutable test hooks on the deployed controller.
test('AC-032 • only complete M4 regressions and a second source and approval check yield a read-only pass', async t => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'm3-controller-')));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const seed = tree.labRepo(dir);
    // The ordinary candidate is reachable but has no ref of its own. A second commit needs an installer review.
    tree.git(seed.repo, 'tag', '-d', seed.pull.tag);
    fs.writeFileSync(path.join(seed.repo, 'install.sh'), '# synthetic installer\n');
    tree.git(seed.repo, 'add', '--', 'install.sh');
    tree.git(seed.repo, 'commit', '-qm', 'Sensitive change');
    const sensitive = tree.git(seed.repo, 'rev-parse', 'HEAD');
    tree.git(seed.repo, 'checkout', '--detach', seed.pull.base);
    const trusted = require(path.join(seed.repo, 'm3/gate/tree.cjs'));
    assert.equal(trusted.ROOT, seed.repo);
    const env = { GITHUB_REPOSITORY: 'protected/example', GITHUB_SHA: seed.pull.base,
        M3_SYNC_BRANCH: 'master', M3_REVIEWER_ID: '72' };
    const script = fs.readFileSync(path.join(__dirname, '../gate.cjs'), 'utf8');
    for (const [ scenario, reason, expected ] of [
        [ 'ordinary', null, [ 2, 1, 0 ] ], [ 'approved', null, [ 2, 1, 2 ] ],
        [ 'pending', /review missing/, [ 1, 0, 1 ] ], [ 'external', /untrusted/, [ 1, 0, 0 ] ],
        [ 'drift', /changed/, [ 2, 1, 0 ] ], [ 'dismiss', /revoked/, [ 2, 1, 2 ] ],
        [ 'failed', /failed tests/, [ 1, 1, 0 ] ], [ 'empty', /checks missing/, [ 1, 1, 0 ] ],
        [ 'missing-upgrade', /checks missing/, [ 1, 1, 0 ] ], [ 'skipped-upgrade', /invalid upgrade/, [ 1, 1, 0 ] ],
        [ 'old-archive', /invalid upgrade/, [ 1, 1, 0 ] ], [ 'missing-contracts', /checks missing/, [ 1, 1, 0 ] ]
    ]) {
        const head = [ 'pending', 'dismiss', 'approved' ].includes(scenario) ? sensitive : seed.pull.head;
        const pull = { ...seed.pull, repository: env.GITHUB_REPOSITORY, number: 9, head, upstream: head };
        let reads = 0, runs = 0, reviews = 0, key, result;
        const api = { pages: async route => {
            assert.equal(route, '/pulls/9/reviews');
            reviews++;
            const state = scenario === 'dismiss' && reviews === 2 ? 'DISMISSED' : 'APPROVED';
            return scenario === 'pending' ? [] : [ { id: 75, user: { type: 'User', id: 72 }, state,
                body: 'M3-APPROVE ' + key, commit_id: pull.head } ];
        } };
        const resolve = async () => {
            reads++;
            if (scenario === 'external') return { ...pull, repository: 'different/project' };
            if (scenario === 'drift' && reads === 2) return { ...pull, upstream: 'e'.repeat(40), head: 'e'.repeat(40) };
            return { ...pull };
        };
        const hooks = {
            './gate/policy.cjs': policy,
            './gate/runner.cjs': { runCandidate(out, comparison, e, lab) {
                assert.equal(lab, false);
                assert.equal(e.head, head);
                assert.deepEqual(comparison.sensitive, head === sensitive ? [ 'installer' ] : []);
                runs++;
                if (scenario === 'failed') throw Error('failed tests');
                e.archiveSha256 = '1'.repeat(64);
                const checks = Object.entries(policy.suites)
                    .map(([ name, n ]) => policy.receipt(e, name, name === 'm2' ? 113 : n,
                        name === 'm2' ? 1 : name === 'upstream' ? 2 : 0));
                if (scenario === 'missing-upgrade') checks.pop();
                if (scenario === 'missing-contracts') checks.splice(checks.findIndex(r => r.name === 'm4'), 1);
                if (scenario === 'skipped-upgrade') checks.at(-1).skipped++;
                if (scenario === 'old-archive') checks[checks.length - 1] = policy.receipt(
                    { ...e, archiveSha256: 'b'.repeat(64) }, 'upgrade', policy.suites.upgrade);
                return { checks: scenario === 'empty' ? [] : checks };
            } },
            './gate/tree.cjs': { ...trusted, markLabOnce: assert.fail }
        };
        const mod = { exports: {} };
        vm.runInNewContext(script + '\nmodule.exports.live = live;', {
            module: mod, require: id => hooks[id] || require(id), console: { log(line) {
                const item = JSON.parse(line);
                if (item.checks) result = item;
                else key = item.reviewKey;
            } }
        });
        if (reason) {
            await assert.rejects(mod.exports.live(env, api, 9, resolve), reason);
            assert.equal(result, undefined);
        } else {
            await mod.exports.live(env, api, 9, resolve);
            assert.equal(result.upgrade, 'passed');
            assert.equal(result.merge, 'disabled');
            assert.equal(result.release, 'disabled');
            assert.deepEqual(result.checks.slice(-2).map(r => r.name), [ 'm4', 'upgrade' ]);
        }
        assert.deepEqual([ reads, runs, reviews ], expected, scenario);
    }
});
