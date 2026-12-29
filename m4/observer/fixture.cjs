'use strict';

// Test-only server responses shared by offline observer and Chrome tests.
// Uses the public REST schemas, never a token, browser URL or actual account.
const repository = 'fixture/isolated';
const branch = 'master';
const digest = 'f'.repeat(40);
const project = { full_name: repository, private: false };
const jobs = {
    sync: ['discover', 'Verify the protected fork and discover stable releases'],
    gate: ['inspect', 'Review the exact trial and run isolated checks (production disabled)'],
    release: ['rehearse', 'Run the lab and verify its disposable signature']
};
const iso = ms => new Date(ms).toISOString();
const day = 86400000;
const ids = { sync: 12, gate: 21, release: 34 };

function action(kind, at, overrides = {}) {
    return { id: ids[kind], path: '.github/workflows/m3-' + kind + '.yml', run_attempt: 1,
        created_at: iso(at), event: kind === 'release' ? 'workflow_dispatch' : 'schedule',
        status: 'completed', conclusion: 'success', head_branch: branch, head_sha: digest,
        repository: project, head_repository: project, ...overrides };
}

function job(kind, run, overrides = {}) {
    const [name, operation] = jobs[kind];
    return { name, run_id: run.id, run_attempt: 1, head_sha: run.head_sha, status: 'completed',
        conclusion: run.conclusion, steps: [{ name: operation, started_at: run.created_at,
            status: 'completed', conclusion: run.conclusion }], ...overrides };
}

function fixture(now) {
    const source = {
        calls: [], repository, branch, now, online: true,
        sync: [action('sync', now)], gate: [action('gate', now)], release: [action('release', now)],
        jobs: new Map(), checks: [], pulls: [], releases: [],
        pull: { number: 9, state: 'open', user: { id: 41898282 }, mergeable: true, mergeable_state: 'clean',
            head: { ref: 'm3/upstream-1.11.0', repo: project, sha: digest },
            base: { ref: branch, repo: project, sha: 'b'.repeat(40) } },
        async fetch(url, options) {
            const request = new URL(url);
            const base = '/repos/' + repository;
            const route = request.pathname.slice(base.length);
            source.calls.push({ url, options });
            if (request.origin !== 'https://api.github.com' || !request.pathname.startsWith(base + '/') ||
                request.username || request.password || request.hash || options.method !== 'GET' ||
                options.body || options.credentials !== 'omit' || options.redirect !== 'error' ||
                new Headers(options.headers).has('authorization')) throw new Error('Unexpected public request');
            const custom = await source.intercept?.(route, request, options);
            if (custom) return custom;
            const workflow = /^\/actions\/workflows\/m3-(sync|gate|release)\.yml\/runs$/.exec(route);
            if (workflow) {
                const list = source[workflow[1]];
                return Response.json({ total_count: list.length, workflow_runs: list });
            }
            const attempt = /^\/actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs$/.exec(route);
            if (attempt) {
                const kind = Object.keys(jobs).find(name => source[name].some(run => run.id === Number(attempt[1])));
                const run = source[kind].find(item => item.id === Number(attempt[1]));
                const list = source.jobs.get(attempt[1] + '/' + attempt[2]) ||
                    [job(kind, run, { run_attempt: Number(attempt[2]) })];
                return Response.json({ total_count: list.length, jobs: list });
            }
            if (route === '/releases') return Response.json(source.releases);
            if (route === '/pulls') return Response.json(source.pulls);
            if (route === '/pulls/9') return Response.json(source.pull);
            if (route === '/commits/' + digest + '/check-runs') {
                return Response.json({ total_count: source.checks.length, check_runs: source.checks });
            }
            throw new Error('Unexpected public route');
        }
    };
    source.faults = () => {
        source.sync = [action('sync', now - day - 3600000)];
        source.gate = [action('gate', now, { conclusion: 'failure' })];
        source.release = [action('release', now, { status: 'waiting', conclusion: null })];
        source.pull.mergeable = false;
        source.pull.mergeable_state = 'dirty';
        source.pulls = [source.pull];
        return source;
    };
    return source;
}

module.exports = { fixture, action, job, repository, branch, digest, iso };
