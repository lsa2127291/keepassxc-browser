'use strict';

// The observer is a public, read-only client. GitHub descriptions, actor
// identities, source code, review bodies and workflow logs never become
// updater state. Optional authentication is delegated to the local GitHub
// CLI for a pinned public repository only. The updater never handles a token.
const day = 86400000;
const positive = n => Number.isSafeInteger(n) && n > 0;
const commit = sha => typeof sha === 'string' && /^(?!0+$)[a-f0-9]{40}$/.test(sha);
const failed = result => ['failure', 'cancelled', 'timed_out', 'startup_failure', 'stale'].includes(result);
const approval = run => run.status === 'waiting' || run.conclusion === 'action_required';
const workflows = {
    sync: ['discover', 'Verify the protected fork and discover stable releases'],
    gate: ['inspect', 'Review the exact trial and run isolated checks (production disabled)'],
    release: ['rehearse', 'Run the lab and verify its disposable signature']
};

function check(value) {
    if (!value) throw new Error('Unverified public response');
}

function time(value) {
    check(typeof value === 'string' &&
        /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value));
    const ms = Date.parse(value);
    check(Number.isSafeInteger(ms) && ms >= 0);
    return ms;
}

function retryAt(headers, now) {
    const retry = headers?.get('retry-after');
    const reset = headers?.get('x-ratelimit-reset');
    const minimum = retry && /^\d+$/.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry) || 0;
    const until = headers?.get('x-ratelimit-remaining') === '0' && /^\d+$/.test(reset) ? Number(reset) * 1000 : 0;
    const at = Math.max(minimum, until);
    return Number.isSafeInteger(at) && at > now ? at : 0;
}

function github({ repository, branch, fetch, now, cliId = null, anonymousPause = 0 }) {
    const project = 'https://github.com/' + repository;
    const query = encodeURIComponent(branch);
    // The CLI starts a bounded child per request. Keep the whole sequence
    // (including a possible public fallback) well within the 180s poll lease.
    const signal = AbortSignal.timeout(cliId === null ? 20000 : 60000);
    let calls = 0;
    let pause = 0;
    let unavailable = false;
    let useCli = cliId !== null;

    async function request(path) {
        if (useCli) {
            const response = await require('./cli.cjs').get(cliId, path, signal);
            if (response && response.headers.get('x-ratelimit-limit') !== '60') {
                if (response.ok) check(Number(response.headers.get('x-ratelimit-limit')) > 60);
                return response;
            }
            // Only an absent CLI or unavailable login can select public mode.
            // Never mix transports mid-poll or retry a 403/429 anonymously.
            check(path === '');
            useCli = false;
            if (response) return response;
        }
        if (now < anonymousPause) {
            pause = anonymousPause;
            throw new Error('Public quota paused');
        }
        return fetch('https://api.github.com/repos/' + repository + path, {
            method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store', signal,
            headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'KeePassXC-Browser-maintenance',
                'X-GitHub-Api-Version': '2026-03-10' }
        });
    }

    async function get(path) {
        // A partial page or an oversized response is never evidence of
        // recovery. Bound requests even if the repository suddenly grows.
        check(!unavailable && !pause && ++calls <= 24);
        let response;
        try {
            response = await request(path);
        } catch {
            unavailable = true;
            throw new Error('Network unavailable');
        }
        pause = retryAt(response.headers, now);
        if (response.status === 403 || response.status === 429) {
            pause = Math.max(pause, now + 60000);
        }
        if (!response.ok || response.status !== 200 || response.redirected ||
            Number(response.headers?.get('content-length')) > 8388608) {
            await response.body?.cancel?.();
            throw new Error('Public request unavailable');
        }
        return response.json();
    }

    async function start() {
        if (cliId === null) return;
        // Name changes, transfers, private repositories and replacements
        // must fail before reading workflow, release or pull data.
        const info = await get('');
        check(info?.id === cliId && info.full_name === repository && info.private === false &&
            info.visibility === 'public');
    }

    async function runs(kind) {
        const name = 'm3-' + kind + '.yml';
        const event = kind === 'sync' ? '&event=schedule' : '';
        const data = await get('/actions/workflows/' + name + '/runs?branch=' + query + event + '&per_page=30');
        check(Array.isArray(data.workflow_runs) && Number.isSafeInteger(data.total_count) &&
            data.total_count >= data.workflow_runs.length && (!data.total_count || data.workflow_runs.length));
        const list = data.workflow_runs.filter(run => {
            if (kind === 'sync' && run.event !== 'schedule') return false;
            if (kind === 'release' && run.event !== 'workflow_dispatch') return false;
            if (!['schedule', 'workflow_dispatch'].includes(run.event)) return false;
            check(run.path === '.github/workflows/' + name && run.head_branch === branch &&
                run.repository?.full_name === repository && run.repository.private === false &&
                run.head_repository?.full_name === repository && positive(run.id) && positive(run.run_attempt) &&
                commit(run.head_sha) && time(run.created_at) <= now && typeof run.status === 'string');
            return true;
        });
        return list.sort((a, b) => time(b.created_at) - time(a.created_at));
    }

    async function executed(kind, run, attempt) {
        const [name, operation] = workflows[kind];
        const data = await get('/actions/runs/' + run.id + '/attempts/' + attempt + '/jobs?per_page=100');
        check(Array.isArray(data.jobs) && data.total_count === data.jobs.length);
        const matches = data.jobs.filter(job => job.name === name);
        if (!matches.length) return null;
        const [job] = matches;
        // The attempt is pinned in the endpoint. GitHub can omit the
        // optional run_attempt member on individual job records.
        check(matches.length === 1 && job.run_id === run.id &&
            (job.run_attempt === undefined || job.run_attempt === attempt) && job.head_sha === run.head_sha);
        if (job.conclusion === 'skipped' || job.status !== 'completed') return null;
        check(Array.isArray(job.steps));
        const steps = job.steps.filter(step => step.name === operation);
        const [step] = steps;
        if (!step || step.status !== 'completed' || !['success', 'failure'].includes(step.conclusion)) return null;
        const startedAt = time(step.started_at);
        check(steps.length === 1 && startedAt >= time(run.created_at) && startedAt <= now);
        return { startedAt, passed: job.conclusion === 'success' && step.conclusion === 'success' };
    }

    async function workflow(kind, previous = []) {
        const list = await runs(kind);
        const problem = kind === 'sync' ? 'sync' : 'checks';
        const issues = [];
        let scheduledAt = null;
        // A re-run can go back to queued/in-progress. A green result from
        // *before* that failure cannot resolve it, even on the same branch.
        const prior = previous.find(issue => issue.code === problem);
        const runURL = run => project + '/actions/runs/' + run.id;
        let failure = prior;
        let resolved = false;
        for (const run of list) {
            const url = runURL(run);
            const retry = prior?.url === url;
            if (approval(run)) {
                issues.push({ code: 'approval', url });
            }
            if (resolved && (kind !== 'sync' || scheduledAt !== null)) continue;
            if (run.status !== 'completed' || run.conclusion === 'skipped' || approval(run)) {
                resolved ||= retry;
                continue;
            }
            // A re-run can resolve a failed workflow. It cannot make the
            // original schedule younger. Inspect attempt 1 for its real clock.
            const initial = kind === 'sync' ? await executed(kind, run, 1) : null;
            if (initial && scheduledAt === null) scheduledAt = initial.startedAt;
            if (!resolved) {
                if (failed(run.conclusion)) {
                    failure = { code: problem, url };
                    resolved = true;
                } else if (run.conclusion === 'success') {
                    const current = kind === 'sync' && run.run_attempt === 1 ? initial :
                        await executed(kind, run, run.run_attempt);
                    if (current?.passed) {
                        failure = null;
                        resolved = true;
                    }
                }
                resolved ||= retry;
            }
        }
        if (failure) issues.push(failure);
        return { scheduledAt, issues };
    }

    async function releases() {
        let latest = null;
        for (let page = 1; ; ++page) {
            const data = await get('/releases?per_page=100&page=' + page);
            check(Array.isArray(data) && data.length <= 100);
            for (const release of data) {
                if (release.draft || release.prerelease) continue;
                check(release.draft === false && release.prerelease === false && positive(release.id));
                const publishedAt = time(release.published_at);
                check(publishedAt <= now);
                if (!latest || latest.publishedAt < publishedAt) latest = { id: release.id, publishedAt };
            }
            if (data.length < 100) break;
        }
        return latest;
    }

    function candidate(pull) {
        return pull?.user?.id === 41898282 && pull.state === 'open' && pull.head?.repo?.full_name === repository &&
            pull.base?.repo?.full_name === repository && pull.base.ref === branch && positive(pull.number) &&
            /^m3\/upstream-\d{1,5}(?:\.\d{1,5}){1,3}$/.test(pull.head.ref) && commit(pull.head.sha);
    }

    async function pulls(previous = []) {
        const issues = [];
        for (let page = 1; ; ++page) {
            const batch = await get('/pulls?state=open&base=' + query + '&per_page=100&page=' + page);
            check(Array.isArray(batch) && batch.length <= 100);
            for (const item of batch.filter(candidate)) {
                const url = project + '/pull/' + item.number;
                const pull = await get('/pulls/' + item.number);
                check(candidate(pull) && pull.number === item.number && pull.head.sha === item.head.sha &&
                    pull.head.ref === item.head.ref && pull.base.sha === item.base.sha);
                const keep = code => previous.some(issue => issue.url === url && issue.code === code);
                if (pull.mergeable === false || pull.mergeable_state === 'dirty' ||
                    (pull.mergeable !== true && keep('conflict'))) {
                    issues.push({ code: 'conflict', url });
                }
                const checks = await get('/commits/' + item.head.sha + '/check-runs?filter=latest&per_page=100');
                check(Array.isArray(checks.check_runs) && checks.total_count === checks.check_runs.length);
                const matching = checks.check_runs.filter(check => check.head_sha === item.head.sha);
                const passed = matching.length && matching.every(check =>
                    check.status === 'completed' && check.conclusion === 'success');
                if (matching.some(check => failed(check.conclusion)) || (!passed && keep('checks'))) {
                    issues.push({ code: 'checks', url });
                }
                // "blocked" alone can mean an outstanding check. An explicit
                // review request or waiting check is evidence of approval.
                if (pull.requested_reviewers?.length || pull.requested_teams?.length || matching.some(approval)) {
                    issues.push({ code: 'approval', url });
                }
            }
            if (batch.length < 100) break;
        }
        return issues;
    }
    return { start, workflow, releases, pulls, get pause() { return pause; },
        get via() { return useCli ? 'github-cli' : 'anonymous'; } };
}

module.exports = { github, day };
