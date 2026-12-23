'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isDeepStrictEqual: same } = require('node:util');
const { LAB, approval, assertEvidence, assertRuns, check, positive, receipt, reviewKey, source } = require('./gate/policy.cjs');
const { ROOT, git, labRepo, importRepo, trial, compare, markLabOnce, verifyTrial } = require('./gate/tree.cjs');
const { runCandidate } = require('./gate/runner.cjs');
const { exercise } = require('./gate/upgrade.cjs');

const WORKFLOW = '.github/workflows/m3-gate.yml';
const SCHEDULE = '47 */6 * * *';
const stop = 'BLOCKED: production merge and release disabled, M4 device upgrade protection unavailable';

async function rehearse({ out }) {
    check(path.isAbsolute(out) && fs.lstatSync(out).isDirectory() && !fs.readdirSync(out).length, 'empty absolute lab directory required');
    out = fs.realpathSync(out);
    check(out !== ROOT && !out.startsWith(ROOT + path.sep), 'lab must be outside checkout');
    const { repo, pull } = labRepo(out);
    source(pull, LAB, 1, 'master', git(repo, 'rev-parse', 'refs/heads/master'));
    const evidence = trial(repo, pull);
    const comparison = compare(repo, evidence);
    check(!comparison.sensitive.length, 'unexpected lab sensitivity');
    evidence.approval = null;
    const { archive, checks } = runCandidate(out, comparison, evidence, true);
    checks.push(receipt(evidence, 'upgrade-lab', exercise(out, archive, evidence.archiveSha256)));
    evidence.checks = checks;
    assertEvidence(evidence);
    markLabOnce(repo, evidence);
    return { repo, archive, evidence };
}

async function plan(env, api) {
    const repository = env.GITHUB_REPOSITORY, branch = env.M3_SYNC_BRANCH;
    const event = env.GITHUB_EVENT_NAME, base = env.GITHUB_SHA;
    const id = Number(env.GITHUB_REPOSITORY_ID), runId = Number(env.GITHUB_RUN_ID);
    const scheduled = event === 'schedule' && env.M3_GATE_SCHEDULE === SCHEDULE && !env.M3_PR;
    const manual = event === 'workflow_dispatch' && /^[1-9]\d*$/.test(env.M3_PR) && positive(Number(env.M3_PR));
    check(env.GITHUB_ACTIONS === 'true' && env.GITHUB_SERVER_URL === 'https://github.com' &&
        env.M3_SYNC_ENABLED === 'true' && repository === env.M3_SYNC_REPOSITORY &&
        env.GITHUB_REPOSITORY_ID === env.M3_SYNC_REPOSITORY_ID && positive(id) && positive(runId) &&
        env.GITHUB_REF === 'refs/heads/' + branch && env.GITHUB_REF_PROTECTED === 'true' &&
        env.GITHUB_WORKFLOW_REF === repository + '/' + WORKFLOW + '@' + env.GITHUB_REF &&
        env.GITHUB_WORKFLOW_SHA === base && /^[a-f0-9]{40}$/.test(base) && (manual || scheduled), 'untrusted gate event');
    const [ workflow, run, repo, sync ] = await Promise.all([ api.call('/actions/workflows/m3-gate.yml'),
        api.call('/actions/runs/' + runId), api.call(''), api.call('/actions/workflows/m3-sync.yml') ]);
    check(repo.id === id && repo.full_name === repository && repo.default_branch === branch && repo.fork === true &&
        repo.private === false && sync.path === '.github/workflows/m3-sync.yml' && sync.state === 'active' &&
        workflow.path === WORKFLOW && workflow.state === 'active' && positive(workflow.id) &&
        run.workflow_id === workflow.id && run.id === runId && run.path === WORKFLOW && run.repository.id === id &&
        run.head_repository.id === id && run.head_branch === branch && run.head_sha === base && run.event === event &&
        run.run_attempt === Number(env.GITHUB_RUN_ATTEMPT) && run.status === 'in_progress', 'inactive schedule or wrong run');
    if (manual) return [ Number(env.M3_PR) ];
    const candidates = await api.pages('/pulls?state=open&base=' + encodeURIComponent(branch));
    return candidates.filter(p => p.user?.id === 41898282 && p.head?.repo?.id === id &&
        /^m3\/upstream-\d/.test(p.head.ref)).map(p => p.number);
}

async function live(env, api, number, resolvePull) {
    const repository = env.GITHUB_REPOSITORY;
    const resolve = async () => source(await resolvePull({ repository, number, token: env.GH_TOKEN }),
        repository, number, env.M3_SYNC_BRANCH, env.GITHUB_SHA);
    const pull = await resolve();
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'm3-gate-'));
    try {
        const repo = importRepo(out, pull);
        const e = { ...trial(repo, pull), number };
        const comparison = compare(repo, e);
        e.sensitive = comparison.sensitive;
        const review = async () => approval(e, number, Number(env.M3_REVIEWER_ID),
            e.sensitive.length ? await api.pages('/pulls/' + number + '/reviews') : []);
        console.log(JSON.stringify({ ...e, number, reviewKey: e.sensitive.length ? reviewKey(e, number) : null }));
        e.approval = await review();
        const { checks } = runCandidate(out, comparison, e, false, r => console.log(JSON.stringify(r)));
        assertRuns({ ...e, checks });
        verifyTrial(repo, e);
        check(same(pull, await resolve()) && same(e.approval, await review()), 'PR or approval changed, retest');
        console.log(JSON.stringify({ number, ...e, checks, upgrade: 'missing', merge: 'disabled', release: 'disabled' }));
    } finally {
        fs.rmSync(out, { recursive: true, force: true });
    }
    // This path has no call to markLabOnce, update-ref, a write API or a release workflow.
    throw new Error(stop);
}

async function checkPulls(env) {
    const { github, SyncError } = require('./sync/github.cjs');
    const { resolvePull } = require('./sync.cjs');
    const api = github(env.GITHUB_REPOSITORY, env.GH_TOKEN, globalThis.fetch);
    const numbers = await plan(env, api);
    check(git(ROOT, 'rev-parse', 'HEAD') === env.GITHUB_SHA, 'controller checkout drift');
    if (!numbers.length) return console.log('No open sync PR. No eligibility granted.');
    for (const n of numbers) {
        try {
            await live(env, api, n, resolvePull);
        } catch (error) {
            // Never forward candidate output or untrusted server messages to Actions.
            const reason = (error.constructor === Error || error instanceof SyncError) && /^[A-Za-z0-9 ,:.-]{1,120}$/.test(error.message) ?
                error.message : 'gate failed';
            console.error(JSON.stringify({ number: n, blocked: reason }));
        }
    }
    throw new Error(stop);
}

module.exports = { rehearse, assertEvidence, plan };

if (require.main === module) {
    const task = process.argv[2] === 'check' && process.argv.length === 3 ? checkPulls(process.env) :
        process.argv[2] === 'rehearse' && process.argv.length === 4 ?
            rehearse({ out: process.argv[3] }).then(result => console.log(JSON.stringify(result))) :
            Promise.reject(new Error('usage: check or rehearse <empty absolute directory>'));
    task.catch(error => {
        console.error(error.message === stop ? stop : 'M3 gate blocked. No merge or release.');
        process.exitCode = 1;
    });
}
