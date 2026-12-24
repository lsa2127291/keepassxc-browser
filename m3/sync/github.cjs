'use strict';

const { createHash } = require('node:crypto');

const OFFICIAL = 'keepassxreboot/keepassxc-browser';
const OFFICIAL_ID = 115543662;
const STATE = 'm3/sync-state';
const WORKFLOW = '.github/workflows/m3-sync.yml';
const WORKFLOW_DIGEST = 'f36c077af8b44224c79d627338246465e16b22247578da4ea3bbc53406f88125';
const CRON = '17 */6 * * *';
const BASELINE = '5edba08b02333664b4282f2230d01b7a5316f23b';

class SyncError extends Error {
    constructor(code, status) {
        super(code);
        this.status = status;
    }
}

function check(ok, code) {
    if (!ok) throw new SyncError(code);
}

const isId = n => Number.isSafeInteger(n) && n > 0;
const isSha = s => typeof s === 'string' && /^[0-9a-f]{40}$/.test(s) && !/^0+$/.test(s);
const isBranch = s => typeof s === 'string' && /^[\w-]+(?:[./][\w-]+)*$/.test(s);

// Never follow links from API payloads, including pagination or redirects.
// A caller gets a read-only client unless the Actions entry point explicitly opts in.
function github(repository, token, fetchImpl, writable = false) {
    check(typeof repository === 'string' && /^[a-z\d-]+\/[a-z\d_.-]+$/i.test(repository) &&
        !/\/\.{1,2}$/.test(repository) && repository.toLowerCase() !== OFFICIAL, 'invalid-fork');
    check(typeof token === 'string' && token.length > 0, 'missing-token');
    async function request(path, method = 'GET', data) {
        check(method === 'GET' || writable && (
            method === 'PUT' && path === '/contents/m3-sync.json' && data?.branch === STATE && isSha(data.sha) ||
            method === 'POST' && path === '/git/refs' && isSha(data?.sha) &&
                /^refs\/heads\/m3\/upstream-\d+(?:\.\d+){1,3}$/.test(data.ref) ||
            method === 'POST' && path === '/pulls' && /^m3\/upstream-\d+(?:\.\d+){1,3}$/.test(data?.head)
        ), 'forbidden-api-operation');
        const where = !path || path.startsWith('/') ? repository + path : path;
        try {
            const response = await fetchImpl('https://api.github.com/repos/' + where, {
                method, redirect: 'error', signal: AbortSignal.timeout(30000),
                headers: {
                    Accept: 'application/vnd.github+json',
                    Authorization: 'Bearer ' + token,
                    'User-Agent': 'm3-discovery',
                    'X-GitHub-Api-Version': '2026-03-10',
                    'Content-Type': 'application/json'
                },
                body: data && JSON.stringify(data)
            });
            if (response.status !== (method === 'POST' ? 201 : 200)) {
                if (path.startsWith('/codeowners/errors?')) {
                    throw new SyncError('github-codeowners-failed', response.status);
                }
                throw new SyncError('github-' + method.toLowerCase() + '-failed', response.status);
            }
            return { item: await response.json(), more: /rel="next"/.test(response.headers.get('link') || '') };
        } catch (error) {
            if (error instanceof SyncError) throw error;
            throw new SyncError('github-response-unknown');
        }
    }
    async function pages(path) {
        const rows = [];
        for (let i = 1; i <= 100; i++) {
            const { item, more } = await request(path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + i);
            check(Array.isArray(item) && item.length <= 100, 'invalid-page');
            rows.push(...item);
            if (!more && item.length < 100) return rows;
        }
        throw new SyncError('pagination-limit');
    }
    const call = async (...args) => (await request(...args)).item;
    return { repository, call, pages };
}

async function readFile(api, path, ref) {
    const file = await api.call('/contents/' + path + '?ref=' + ref);
    check(file?.type === 'file' && file.path === path && isSha(file.sha) && file.encoding === 'base64' &&
        typeof file.content === 'string' && file.content.length < 1300000, 'invalid-trusted-file');
    return { sha: file.sha, bytes: Buffer.from(file.content, 'base64') };
}

async function protectedBranch(api, branch) {
    const value = await api.call('/branches/' + encodeURIComponent(branch));
    check(value?.protected === true && value.name === branch && isSha(value.commit?.sha), 'unprotected-branch');
    return value.commit.sha;
}

async function rules(api, branch) {
    return api.pages('/rules/branches/' + encodeURIComponent(branch));
}

async function immutableHead(api, branch) {
    const list = await rules(api, branch);
    check(list.some(r => r.type === 'update') && list.some(r => r.type === 'deletion'), 'mutable-pr-branch');
}

async function descends(api, repo, head, ancestor = BASELINE) {
    const failure = ancestor === BASELINE ? 'missing-upstream-ancestry' : 'unverified-pr-base';
    check(isSha(ancestor) && isSha(head) && ancestor !== head, failure);
    let diff;
    try {
        diff = await api.call(repo + '/compare/' + ancestor + '...' + head + '?per_page=1');
    } catch (error) {
        if (error.status === 404) throw new SyncError(failure);
        throw error;
    }
    check(diff?.base_commit?.sha === ancestor && diff.merge_base_commit?.sha === ancestor &&
        diff.status === 'ahead' && diff.behind_by === 0 && isId(diff.ahead_by), failure);
}

async function project(api) {
    const fork = await api.call('');
    const official = r => r?.id === OFFICIAL_ID && r.full_name === OFFICIAL;
    check(fork?.full_name === api.repository && isId(fork.id) && fork.id !== OFFICIAL_ID && fork.fork === true &&
        fork.visibility === 'public' && fork.private === false && fork.archived === false && fork.disabled === false &&
        official(fork.parent) && official(fork.source), 'untrusted-fork');
    const source = await api.call(OFFICIAL);
    check(official(source) && source.private === false && source.archived === false && source.disabled === false &&
        source.fork === false, 'untrusted-upstream');
    const branch = fork.default_branch;
    check(isBranch(branch) && !branch.startsWith('m3/'), 'invalid-default-branch');
    const base = await protectedBranch(api, branch);
    const stateCommit = await protectedBranch(api, STATE);
    for (const name of [ branch, STATE ]) {
        const applied = await rules(api, name);
        check(applied.some(r => r.type === 'non_fast_forward') &&
            applied.some(r => r.type === 'deletion'), 'missing-branch-rules');
        if (name === branch) {
            check(applied.some(r => r.type === 'pull_request' && r.parameters?.require_code_owner_review === true &&
                r.parameters.dismiss_stale_reviews_on_push === true), 'missing-review-rules');
        }
    }
    const owners = await readFile(api, '.github/CODEOWNERS', base);
    const tail = owners.bytes.toString().split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith('#')).slice(-3);
    check([ '/.github/', '/m3/', '/m4/' ].every(path => tail.some(line => {
        const [ pattern, ...users ] = line.split(/\s+/);
        return pattern === path && users.length && users.every(u => /^@[\w-]+(?:\/[\w-]+)?$/.test(u));
    })), 'missing-workflow-owners');
    // This endpoint can return 404 for a SHA or short branch on a public fork.
    // Bind its branch-based diagnostics to the exact CODEOWNERS bytes read above.
    const sameBase = async () => check(await protectedBranch(api, branch) === base, 'default-branch-changed');
    await sameBase();
    const errors = await api.call('/codeowners/errors?ref=' + encodeURIComponent('refs/heads/' + branch));
    await sameBase();
    check(Array.isArray(errors?.errors) && errors.errors.length === 0, 'invalid-codeowners');
    const workflow = await api.call('/actions/workflows/m3-sync.yml');
    check(workflow?.path === WORKFLOW && workflow.state === 'active' && isId(workflow.id), 'inactive-schedule');
    const yaml = await readFile(api, WORKFLOW, base);
    check(createHash('sha256').update(yaml.bytes).digest('hex') === WORKFLOW_DIGEST, 'untrusted-workflow');
    await descends(api, '', base);
    return { repository: api.repository, id: fork.id, base, branch, stateCommit, workflowId: workflow.id };
}

function actionContext(env) {
    const event = env.GITHUB_EVENT_NAME;
    const repository = env.GITHUB_REPOSITORY;
    const branch = env.M3_SYNC_BRANCH;
    check(env.M3_SYNC_ENABLED === 'true' && env.GITHUB_ACTIONS === 'true' &&
        env.GITHUB_SERVER_URL === 'https://github.com' && env.GITHUB_API_URL === 'https://api.github.com' &&
        env.M3_SYNC_REPOSITORY === repository && env.M3_SYNC_REPOSITORY_ID === env.GITHUB_REPOSITORY_ID &&
        isId(Number(env.GITHUB_REPOSITORY_ID)) && isBranch(branch) &&
        env.GITHUB_REF === 'refs/heads/' + branch && env.GITHUB_REF_PROTECTED === 'true' &&
        env.GITHUB_WORKFLOW_REF === repository + '/' + WORKFLOW + '@' + env.GITHUB_REF &&
        isSha(env.GITHUB_SHA) && env.GITHUB_WORKFLOW_SHA === env.GITHUB_SHA &&
        isId(Number(env.GITHUB_RUN_ID)) && isId(Number(env.GITHUB_RUN_ATTEMPT)) &&
        (event === 'workflow_dispatch' || event === 'schedule' && env.M3_SYNC_SCHEDULE === CRON),
    'sync-not-enabled-on-protected-default');
    return { repository, branch, id: Number(env.GITHUB_REPOSITORY_ID), sha: env.GITHUB_SHA,
        run: Number(env.GITHUB_RUN_ID), attempt: Number(env.GITHUB_RUN_ATTEMPT), event };
}

async function verifyRun(api, project, origin, current = false) {
    const run = await api.call('/actions/runs/' + origin.run);
    check(run?.id === origin.run && run.workflow_id === project.workflowId && run.path === WORKFLOW &&
        run.repository?.id === project.id && run.head_repository?.id === project.id &&
        run.head_branch === project.branch && run.head_sha === origin.sha &&
        run.event === origin.event && (run.event === 'schedule' || run.event === 'workflow_dispatch') &&
        (!current || run.status === 'in_progress' && run.run_attempt === origin.attempt &&
            project.id === origin.id && project.branch === origin.branch && project.base === origin.sha),
    'untrusted-workflow-run');
}

module.exports = { github, check, SyncError, isId, isSha, readFile, protectedBranch, immutableHead, descends,
    project, actionContext, verifyRun, OFFICIAL, BASELINE, STATE, WORKFLOW_DIGEST };
