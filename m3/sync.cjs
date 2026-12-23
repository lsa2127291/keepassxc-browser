'use strict';

const { github, check, SyncError, isId, isSha, readFile, protectedBranch, immutableHead, descends,
    project, actionContext, verifyRun, OFFICIAL, STATE } = require('./sync/github.cjs');
const { TagChanged, validTag, version, headRef, compare, inspectReleases, confirm } = require('./sync/releases.cjs');
const history = require('./sync/history.json');

const BOT = 41898282;
const FILE = 'm3-sync.json';
const statuses = [ 'skipped', 'included', 'reserved', 'posting', 'open', 'closed', 'merged' ];

async function load(api, target) {
    const { sha, bytes } = await readFile(api, FILE, target.stateCommit);
    let record;
    try {
        record = JSON.parse(bytes.toString());
    } catch {
        throw new SyncError('invalid-state');
    }
    check(record?.schema === 1 && record.repository === target.repository && record.id === target.id &&
        record.branch === target.branch && Array.isArray(record.entries), 'invalid-state');
    check(record.pause === null, 'sync-paused-inspect-state');
    const tags = new Set(Object.keys(history));
    const numbers = new Set();
    let pending = 0;
    for (const e of record.entries) {
        check(validTag(e?.tag) && e.version === version(e.tag) && !tags.has(e.tag) &&
            isSha(e.commit) && statuses.includes(e.status), 'invalid-entry');
        tags.add(e.tag);
        if (e.status === 'reserved' || e.status === 'posting') pending++;
        if ([ 'open', 'closed', 'merged' ].includes(e.status)) {
            check(isId(e.number) && !numbers.has(e.number), 'invalid-pr-record');
            numbers.add(e.number);
        } else {
            check(e.number === undefined, 'unexpected-pr-record');
        }
        if (e.number || e.status === 'posting') {
            check(isId(e.origin?.run) && isSha(e.origin.sha) &&
                [ 'schedule', 'workflow_dispatch' ].includes(e.origin.event), 'missing-pr-origin');
        }
    }
    check(pending <= 1, 'ambiguous-state');
    return { sha, record };
}

async function unchanged(api, target) {
    check(await protectedBranch(api, target.branch) === target.base, 'default-branch-changed');
    check(await protectedBranch(api, STATE) === target.stateCommit, 'state-changed');
}

// The contents API checks the previous blob SHA atomically. Only a successful
// transition to "posting" grants a worker the right to call POST /pulls.
async function save(api, target, state) {
    await unchanged(api, target);
    const content = Buffer.from(JSON.stringify(state.record, null, 2) + '\n').toString('base64');
    const result = await api.call('/contents/' + FILE, 'PUT', {
        message: state.record.pause ? 'M3 pause for upstream tag review' : 'M3 record upstream discovery',
        branch: STATE, sha: state.sha, content
    });
    check(isSha(result?.content?.sha) && result.content.sha !== state.sha && isSha(result.commit?.sha),
        'state-write-unknown');
    state.sha = result.content.sha;
    target.stateCommit = result.commit.sha;
}

function description(entry) {
    return 'Official ' + OFFICIAL + ' release ' + entry.tag + ' at ' + entry.commit +
        '. M3 discovery run ' + entry.origin.run + '. Requires independent checks. No automatic merge or release.';
}

async function refExists(api, entry) {
    const branch = headRef(entry.tag);
    let ref;
    try {
        ref = await api.call('/git/ref/heads/' + branch);
    } catch (error) {
        if (error.status === 404) return false;
        throw error;
    }
    check(ref?.ref === 'refs/heads/' + branch && ref.object?.type === 'commit' &&
        ref.object.sha === entry.commit, 'tampered-pr-branch');
    return true;
}

async function matchingPulls(api, entry) {
    const owner = api.repository.split('/')[0];
    return api.pages('/pulls?state=all&head=' + encodeURIComponent(owner + ':' + headRef(entry.tag)));
}

async function inspectPull(api, target, entry, number) {
    check(isId(number), 'invalid-pr-number');
    const pr = await api.call('/pulls/' + number);
    const local = r => r?.id === target.id && r.full_name === target.repository;
    check(pr?.number === number && pr.user?.id === BOT && pr.user.login === 'github-actions[bot]' &&
        pr.user.type === 'Bot' && local(pr.base?.repo) && local(pr.head?.repo) &&
        pr.head.ref === headRef(entry.tag) && pr.head.sha === entry.commit && pr.base.ref === target.branch &&
        pr.body === description(entry) && pr.draft === false && pr.auto_merge === null, 'untrusted-pr');
    if (pr.state === 'closed') {
        check(typeof pr.merged === 'boolean', 'invalid-closed-pr');
        return pr.merged ? 'merged' : 'closed';
    }
    const snapshot = pr.base.sha;
    check(pr.state === 'open' && pr.merged === false && isSha(snapshot) && snapshot !== entry.commit, 'stale-pr');
    // GitHub may still report an older base in the PR. Prove it lies between
    // the recorded creation run and the live protected tip. Never test against it.
    if (snapshot !== target.base) {
        if (snapshot !== entry.origin.sha) await descends(api, '', snapshot, entry.origin.sha);
        await descends(api, '', target.base, snapshot);
    }
    await immutableHead(api, pr.head.ref);
    check(await refExists(api, entry), 'missing-pr-branch');
    return 'open';
}

async function reviewExisting(api, target, entry) {
    const found = await matchingPulls(api, entry);
    if (entry.status === 'posting') {
        check(found.length === 1, 'unknown-pr-outcome-inspect-state');
        await verifyRun(api, target, entry.origin);
    }
    check(found.length === 1 && (entry.status === 'posting' || found[0].number === entry.number), 'ambiguous-pr');
    const number = found[0].number;
    const status = await inspectPull(api, target, entry, number);
    if (status === 'open') await confirm(api, entry);
    if (entry.status === status) return false;
    Object.assign(entry, { number, status });
    return true;
}

async function alreadyIncluded(api, target, entry) {
    const diff = await api.call('/compare/' + target.base + '...' + entry.commit + '?per_page=1');
    check(diff?.base_commit?.sha === target.base && isSha(diff.merge_base_commit?.sha), 'unrelated-history');
    if ([ 'identical', 'behind' ].includes(diff.status) && diff.ahead_by === 0) return true;
    check([ 'ahead', 'diverged' ].includes(diff.status) && isId(diff.ahead_by), 'invalid-comparison');
    return false;
}

// This function never requests a write-capable client. The caller supplies the
// trusted base repository, never a repository or ref copied from the PR head.
async function resolvePull({ repository, number, token, fetchImpl = globalThis.fetch }) {
    if (typeof number === 'string' && /^[1-9]\d*$/.test(number)) number = Number(number);
    check(isId(number), 'invalid-pr-number');
    const api = github(repository, token, fetchImpl);
    const target = await project(api);
    const state = await load(api, target);
    const entries = state.record.entries;
    const entry = entries.find(e => e.number === number);
    check(entry?.status === 'open', 'not-an-open-sync-pr');
    const { highest } = await inspectReleases(api, entries);
    check(compare(highest, entry.tag) === 0 && compare(entry.tag, '1.10.5.1') > 0, 'superseded-pr');
    await verifyRun(api, target, entry.origin);
    await descends(api, OFFICIAL, entry.commit);
    check(target.base !== entry.commit && !await alreadyIncluded(api, target, entry), 'already-included-pr');
    check(!await reviewExisting(api, target, entry), 'closed-pr');
    await unchanged(api, target);
    check(await refExists(api, entry), 'missing-pr-branch');
    return { repository, number, branch: target.branch, base: target.base, head: entry.commit,
        version: version(entry.tag), tag: entry.tag, upstream: entry.commit, botId: BOT, headRef: headRef(entry.tag) };
}

async function prepare(api, target, entry) {
    await confirm(api, entry);
    await descends(api, OFFICIAL, entry.commit);
    if (await alreadyIncluded(api, target, entry)) return 'included';
    // An upstream workflow on a same-repository branch could itself get a token.
    // Never import one automatically, even when workflow creation is permitted.
    const tree = await api.call(OFFICIAL + '/git/trees/' + entry.commit + '?recursive=1');
    check(tree?.truncated === false && Array.isArray(tree.tree) && tree.tree.length > 0 &&
        tree.tree.every(e => typeof e.path === 'string' && !/^\.github\/workflows(?:\/|$)/.test(e.path)),
    'upstream-workflow-requires-review');
    await immutableHead(api, headRef(entry.tag));
    check((await matchingPulls(api, entry)).length === 0, 'unrecorded-pr');
    if (entry.status === 'candidate') check(!await refExists(api, entry), 'unrecorded-pr-branch');
    return 'reserved';
}

async function propose(api, target, state, entry, context) {
    const head = headRef(entry.tag);
    if (!await refExists(api, entry)) {
        await unchanged(api, target);
        await api.call('/git/refs', 'POST', { ref: 'refs/heads/' + head, sha: entry.commit });
    }
    check(await refExists(api, entry), 'missing-pr-branch');
    await immutableHead(api, head);
    check((await matchingPulls(api, entry)).length === 0, 'unrecorded-pr');
    entry.status = 'posting';
    entry.origin = { run: context.run, sha: context.sha, event: context.event };
    await save(api, target, state);
    let pull;
    let attempted = false;
    try {
        await confirm(api, entry);
        await unchanged(api, target);
        check(await refExists(api, entry), 'missing-pr-branch');
        attempted = true;
        pull = await api.call('/pulls', 'POST', {
            head, base: target.branch, title: 'Sync KeePassXC-Browser ' + version(entry.tag),
            body: description(entry), draft: false
        });
    } catch (error) {
        // A definite refusal is retryable. A lost response is not evidence of
        // refusal: leave "posting" for reconciliation, including closed PRs.
        if (!attempted || [ 400, 401, 403, 404, 422 ].includes(error.status)) {
            entry.status = 'reserved';
            delete entry.origin;
            if (!(error instanceof TagChanged)) await save(api, target, state);
        }
        throw error;
    }
    const status = await inspectPull(api, target, entry, pull?.number);
    await confirm(api, entry);
    Object.assign(entry, { status, number: pull.number });
    await save(api, target, state);
    return { status, number: entry.number, tag: entry.tag, commit: entry.commit };
}

async function synchronize({ env = process.env, fetchImpl = globalThis.fetch } = {}) {
    const context = actionContext(env);
    const api = github(context.repository, env.GH_TOKEN, fetchImpl, true);
    const target = await project(api);
    await verifyRun(api, target, context, true);
    const state = await load(api, target);
    const entries = state.record.entries;
    try {
        const { highest, additions } = await inspectReleases(api, entries);
        let dirty = false;
        for (const entry of entries) {
            if (entry.status === 'open' || entry.status === 'posting') {
                if (await reviewExisting(api, target, entry)) dirty = true;
            } else if (entry.status === 'reserved' && compare(entry.tag, highest) < 0) {
                check((await matchingPulls(api, entry)).length === 0, 'unrecorded-pr');
                entry.status = 'skipped';
                dirty = true;
            }
        }
        const candidate = additions.find(e => e.status === 'candidate') || entries.find(e => e.status === 'reserved');
        if (candidate) {
            candidate.status = await prepare(api, target, candidate);
            if (candidate.status === 'included') dirty = true;
        }
        entries.push(...additions);
        if (dirty || additions.length) await save(api, target, state);
        else await unchanged(api, target);
        if (candidate?.status === 'reserved') return await propose(api, target, state, candidate, context);
        return { status: 'checked', tag: highest, event: context.event };
    } catch (error) {
        if (error instanceof TagChanged) {
            state.record.pause = { ...error.evidence, run: context.run };
            await save(api, target, state);
        }
        throw error;
    }
}

module.exports = { resolvePull, synchronize };

if (require.main === module) {
    synchronize().then(result => console.log(JSON.stringify(result))).catch(error => {
        const reason = error instanceof SyncError ? error.message : 'unexpected-error';
        const status = Number.isInteger(error.status) ? ' HTTP ' + error.status : '';
        console.error('M3 discovery stopped: ' + reason + status);
        process.exitCode = 1;
    });
}
