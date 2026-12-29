'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const http = require('node:http');
const { once } = require('node:events');
const path = require('node:path');
const { resolvePull, synchronize } = require('../sync.cjs');
const { github, project } = require('../sync/github.cjs');
const { compare, validTag } = require('../sync/releases.cjs');
const history = require('../sync/history.json');

const official = 'keepassxreboot/keepassxc-browser';
const upstream = { full_name: official, id: 115543662 };
const repository = 'example/fork';
const repo = { full_name: repository, id: 123 };
const branch = 'main';
const stateBranch = 'm3/sync-state';
const baseline = '5edba08b02333664b4282f2230d01b7a5316f23b';
// Complete .github subtree of upstream 1.10.5.1, checked against Git Trees
// 0872623593a82300c35774feabbd6e0c301bb433. Other fixture paths are synthetic.
const baselineGithub = [
    'CONTRIBUTING.md', 'FUNDING.yml', 'ISSUE_TEMPLATE/bug_report.yml',
    'ISSUE_TEMPLATE/feature_request.yml', 'PULL_REQUEST_TEMPLATE.md'
];
const workflow = '.github/workflows/m3-sync.yml';
const yaml = readFileSync(path.join(__dirname, '../..', workflow), 'utf8');
const token = 'fake-test-token';
const hash = s => createHash('sha1').update(s).digest('hex');
const base = hash('trusted');
const head = hash('next release');
const releaseTag = 'v1.10.10';
const ref = 'm3/upstream-1.10.10';
const response = (data, status = 200) => Response.json(data, { status });
const missing = () => response({ message: 'not found' }, 404);
const stable = (tag, id) => ({ tag_name: tag, id, published_at: '2026-12-22T00:00:00Z',
    draft: false, prerelease: false, target_commitish: 'moving-branch' });

function environment(run = 101) {
    return {
        GITHUB_REPOSITORY: repository, GITHUB_REPOSITORY_ID: '123', GITHUB_ACTIONS: 'true',
        GITHUB_SERVER_URL: 'https://github.com', GITHUB_API_URL: 'https://api.github.com',
        GITHUB_REF: 'refs/heads/main', GITHUB_REF_PROTECTED: 'true', GITHUB_SHA: base, GITHUB_WORKFLOW_SHA: base,
        GITHUB_WORKFLOW_REF: repository + '/' + workflow + '@refs/heads/main', GITHUB_EVENT_NAME: 'schedule',
        GITHUB_RUN_ID: String(run), GITHUB_RUN_ATTEMPT: '1', M3_SYNC_ENABLED: 'true', M3_SYNC_REPOSITORY: repository,
        M3_SYNC_REPOSITORY_ID: '123', M3_SYNC_BRANCH: branch, M3_SYNC_SCHEDULE: '17 */6 * * *', GH_TOKEN: token
    };
}

// All state is per test. Every path, including GitHub's different git/ref and
// git/refs endpoints, is routed here. There is no fallback to the public API.
class Fixture {
    constructor(newRelease = true) {
        this.calls = [];
        this.base = base;
        this.runBases = new Map();
        this.stateCommit = hash('orphan');
        this.blob = hash('initial');
        this.record = { schema: 1, repository, id: repo.id, branch, entries: [], pause: null };
        this.fork = { ...repo, fork: true, private: false, visibility: 'public', default_branch: branch,
            source: upstream, parent: upstream, archived: false, disabled: false };
        this.source = { ...upstream, fork: false, private: false, archived: false, disabled: false };
        this.workflow = { path: workflow, state: 'active', id: 42 };
        this.yaml = yaml;
        this.owners = readFileSync(path.join(__dirname, '../../.github/CODEOWNERS'), 'utf8');
        this.tags = new Map(Object.entries(history));
        this.tagRefs = new Map();
        this.objects = new Map();
        this.releases = [ stable('1.10.5.1', 1) ];
        this.branches = new Map();
        this.pulls = [];
        this.tree = { truncated: false, tree: [
            { type: 'tree', path: '.github' }, { type: 'tree', path: '.github/ISSUE_TEMPLATE' },
            ...baselineGithub.map(file => ({ type: 'blob', path: '.github/' + file })),
            { type: 'blob', path: 'package.json' }
        ] };
        this.fetch = this.fetch.bind(this);
        if (newRelease) this.add(releaseTag, head);
    }
    add(tag, sha, extra = {}) {
        this.releases.push({ ...stable(tag, this.releases.length + 1), ...extra });
        this.tags.set(tag, sha);
        this.tagRefs.set(tag, { type: 'commit', sha });
    }
    annotate(tag, name) {
        const sha = hash(name);
        this.objects.set(sha, { sha, object: this.tagRefs.get(tag) });
        this.tagRefs.set(tag, { type: 'tag', sha });
    }
    sync(run = 101, patch = {}) {
        if (!this.runBases.has(run)) this.runBases.set(run, this.base);
        const env = { ...environment(run), GITHUB_SHA: this.base, GITHUB_WORKFLOW_SHA: this.base, ...patch };
        return synchronize({ env, fetchImpl: this.fetch });
    }
    resolve(number = 1) {
        return resolvePull({ repository, token, number, fetchImpl: this.fetch });
    }
    writes(path) {
        return this.calls.filter(c => c.method !== 'GET' && (!path || c.path === path));
    }
    async fetch(input, options) {
        const url = new URL(input);
        assert.equal(url.origin, 'https://api.github.com');
        const [, , owner, name, ...parts ] = url.pathname.split('/');
        const scope = owner + '/' + name;
        const req = { method: options.method, path: decodeURIComponent('/' + parts.join('/')),
            scope, search: url.search, query: url.searchParams, body: options.body && JSON.parse(options.body) };
        this.calls.push(req);
        const override = await this.before?.(req);
        if (override) return override;
        const result = this.route(req);
        return await this.after?.(req, result) || result;
    }
    route({ scope, method, path, body, query }) {
        const page = rows => {
            const i = (Number(query.get('page')) - 1) * 100;
            return response(rows.slice(i, i + 100));
        };
        if (scope === official && method === 'GET') {
            if (path === '/') return response(this.source);
            if (path === '/tags') return page([ ...this.tags ].map(([ name, sha ]) => ({ name, commit: { sha } })));
            if (path === '/releases') return page(this.releases);
            if (path.startsWith('/releases/tags/')) {
                const release = this.releases.find(r => r.tag_name === path.slice(15));
                return release ? response(release) : missing();
            }
            if (path.startsWith('/git/ref/tags/')) {
                const tag = path.slice(14);
                const object = this.tagRefs.get(tag) || { type: 'commit', sha: this.tags.get(tag) };
                return object.sha ? response({ ref: 'refs/tags/' + tag, object }) : missing();
            }
            if (path.startsWith('/git/tags/')) return response(this.objects.get(path.slice(10)) || {});
            if (path.startsWith('/git/trees/')) return response(this.tree);
        }
        if (path.startsWith('/compare/' + baseline + '...')) {
            return response({ base_commit: { sha: baseline }, merge_base_commit: { sha: baseline },
                status: 'ahead', ahead_by: 2, behind_by: 0 });
        }
        if (scope !== repository) return missing();
        if (method === 'GET') {
            if (path === '/') return response(this.fork);
            if (path.startsWith('/branches/')) {
                const name = path.slice(10);
                const sha = name === this.fork.default_branch ? this.base : this.stateCommit;
                return response({ name, protected: true, commit: { sha } });
            }
            if (path.startsWith('/rules/branches/')) {
                if (path.includes('m3/upstream-')) return page([ { type: 'deletion' }, { type: 'update' } ]);
                return page([ { type: 'non_fast_forward' }, { type: 'deletion' }, { type: 'pull_request',
                    parameters: { require_code_owner_review: true, dismiss_stale_reviews_on_push: true } } ]);
            }
            if (path.startsWith('/contents/')) {
                const file = path.slice(10);
                const ledger = file === 'm3-sync.json';
                if (query.get('ref') !== (ledger ? this.stateCommit : this.base)) return missing();
                const text = ledger ? JSON.stringify(this.record) : file === workflow ? this.yaml : this.owners;
                return response({ path: file, sha: ledger ? this.blob : hash(text), type: 'file', encoding: 'base64',
                    content: Buffer.from(text).toString('base64') });
            }
            if (path === '/codeowners/errors') {
                const fullRef = 'refs/heads/' + this.fork.default_branch;
                return query.get('ref') === fullRef ? response({ errors: [] }) : missing();
            }
            if (path === '/actions/workflows/m3-sync.yml') return response(this.workflow);
            if (path.startsWith('/actions/runs/')) return response({ id: Number(path.slice(14)), workflow_id: 42,
                path: workflow, status: 'in_progress', run_attempt: 1, head_repository: repo, repository: repo,
                event: this.event || 'schedule', head_sha: this.runBases.get(Number(path.slice(14))) || base,
                head_branch: branch });
            if (path.startsWith('/compare/' + this.base + '...')) return response({ base_commit: { sha: this.base },
                merge_base_commit: { sha: baseline }, status: 'diverged', ahead_by: 1, behind_by: 2 });
            if (path.startsWith('/git/ref/heads/')) {
                const name = path.slice(15);
                const sha = this.branches.get(name);
                return sha ? response({ ref: 'refs/heads/' + name, object: { type: 'commit', sha } }) : missing();
            }
            if (path === '/pulls') {
                assert.equal(query.get('state'), 'all');
                return page(this.pulls.filter(pr => 'example:' + pr.head.ref === query.get('head')));
            }
            if (path.startsWith('/pulls/')) {
                const pull = this.pulls.find(item => item.number === Number(path.slice(7)));
                return pull ? response(pull) : missing();
            }
        }
        if (method === 'PUT' && path === '/contents/m3-sync.json') {
            assert.equal(body.branch, stateBranch);
            if (body.sha !== this.blob) return response({}, 409);
            this.record = JSON.parse(Buffer.from(body.content, 'base64'));
            this.blob = hash(body.content);
            this.stateCommit = hash(this.stateCommit + this.blob);
            return response({ content: { sha: this.blob }, commit: { sha: this.stateCommit } });
        }
        if (method === 'POST' && path === '/git/refs') {
            const name = body.ref.slice(11);
            if (this.branches.has(name)) return response({}, 422);
            this.branches.set(name, body.sha);
            return response(body, 201);
        }
        if (method === 'POST' && path === '/pulls') {
            // Intentionally permit duplicates. The client must ensure at most one.
            const pull = { ...body, number: this.pulls.length + 1, state: 'open', merged: false, auto_merge: null,
                user: { id: 41898282, login: 'github-actions[bot]', type: 'Bot' },
                base: { repo: { ...repo }, ref: body.base, sha: this.base },
                head: { repo: { ...repo }, ref: body.head, sha: this.branches.get(body.head) } };
            this.pulls.push(pull);
            return response(pull, 201);
        }
        return response({}, 418);
    }
}

test('AC-031 • pinned history, numeric versions and an unordered, paginated release catalogue', async () => {
    assert.equal(Object.keys(history).length, 100);
    assert.equal(history['1.10.5.1'], baseline);
    assert.equal(require('../../m1/identity.json').upstream, baseline);
    assert.ok(compare('1.10.5.1', '1.10.5') > 0);
    assert.ok(compare('1.10.10', '1.10.9.6') > 0);
    assert.equal(compare('1.10.6.0', 'v1.10.6'), 0);
    for (const tag of [ '01.02', '1.2.3.4.5', 'v1.10.9-beta', 'v1.10.9/other', 'v1..2', 'bad', 4 ]) {
        assert.ok(!validTag(tag));
    }
    const f = new Fixture(false);
    for (let i = 0; i < 100; i++) f.add('2.0.' + i, hash('draft' + i), { draft: true });
    f.add('1.10.9.6', hash('patch'));
    f.add('1.9.20', hash('old'));
    f.add('1.10.5.2', hash('newer patch'));
    f.add(releaseTag, head);
    f.add(releaseTag, head);
    f.add('1.11.0', hash('beta'), { prerelease: true });
    f.add('1.11.1', hash('unpublished'), { published_at: null });
    f.add('1.11.2-rc1', hash('rc'));
    f.annotate(releaseTag, 'inner');
    f.annotate(releaseTag, 'outer');
    const result = await f.sync();
    assert.deepEqual(result, { status: 'open', tag: releaseTag, commit: head, number: 1 });
    assert.deepEqual(f.writes('/git/refs').map(c => c.body), [ { ref: 'refs/heads/' + ref, sha: head } ]);
    assert.equal(f.record.entries.filter(e => e.status === 'skipped').length, 3);
    assert.equal(f.record.entries.length, 4);
    assert.equal(f.writes('/pulls').length, 1);
    assert.equal(f.pulls[0].head.sha, head);
    assert.equal(f.pulls[0].base.ref, branch);
    assert.ok(f.calls.some(c => c.path === '/git/tags/' + hash('inner')));
    assert.ok(f.calls.some(c => c.path === '/releases' && c.query.get('page') === '2'));
    assert.ok(f.calls.every(c => c.method === 'GET' || c.scope === repository));
    assert.ok(!JSON.stringify(f.writes()).includes(token));
    f.calls = [];
    assert.deepEqual(await f.resolve('1'), { repository, number: 1, branch, base, head, version: '1.10.10',
        tag: releaseTag, upstream: head, botId: 41898282, headRef: ref });
    assert.equal(f.writes().length, 0);
    assert.equal((await f.sync(102)).status, 'checked');
    assert.equal(f.writes().length, 0);
});

async function raceDiscovery(t, f) {
    const initial = f.blob;
    const barrier = Promise.withResolvers();
    let arrivals = 0;
    const timer = setTimeout(() => barrier.resolve(), 5000);
    f.before = async c => {
        if (c.method === 'PUT' && c.body.sha === initial) {
            if (++arrivals === 2) barrier.resolve();
            await barrier.promise;
        }
    };
    const server = http.createServer(async (req, res) => {
        try {
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const result = await f.fetch('https://api.github.com' + req.url, {
                method: req.method, body: Buffer.concat(chunks).toString()
            });
            res.writeHead(result.status, { 'content-type': 'application/json' });
            res.end(await result.text());
        } catch {
            res.writeHead(500).end();
        }
    });
    t.after(() => {
        clearTimeout(timer);
        server.closeAllConnections();
        server.close();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const local = 'http://127.0.0.1:' + server.address().port;
    const fetchImpl = (url, options) => {
        assert.ok(url.startsWith('https://api.github.com/repos/'));
        return fetch(local + url.slice('https://api.github.com'.length), options);
    };
    const runs = await Promise.allSettled([ 101, 102 ].map(run => synchronize({ env: environment(run), fetchImpl })));
    assert.equal(arrivals, 2);
    assert.deepEqual(runs.map(r => r.value?.status || r.reason.status).sort(), [ 409, 'open' ]);
}

test('AC-031 • simultaneous clients race the same blob through a real loopback HTTP server', async t => {
    const f = new Fixture();
    await raceDiscovery(t, f);
    assert.equal(f.writes('/git/refs').length, 1);
    assert.equal(f.writes('/pulls').length, 1);
    assert.equal(f.pulls.length, 1);
    assert.equal(f.record.entries[0].number, 1);
    assert.equal((await f.resolve()).head, head);
});

test('AC-031 • old and already-integrated commits, version aliases and a hidden newer release never backfill', async () => {
    const f = new Fixture(false);
    await f.sync();
    assert.equal(f.writes().length, 0);
    f.add('1.10.5', history['1.10.5']);
    f.add('v1.10.5.1', baseline);
    f.add('1.9.15.3', hash('old'));
    f.add('1.10.6', baseline);
    await f.sync();
    assert.ok(f.record.entries.every(e => e.status === 'skipped'));
    f.add('1.10.7', hash('already integrated'));
    f.before = c => {
        if (c.path.startsWith('/compare/' + base + '...')) {
            return response({ base_commit: { sha: base }, status: 'behind', ahead_by: 0,
                merge_base_commit: { sha: hash('already integrated') } });
        }
    };
    await f.sync();
    assert.equal(f.record.entries.at(-1).status, 'included');
    f.before = null;
    f.releases.pop();
    f.add('1.10.6.1', hash('below floor'));
    await f.sync();
    assert.equal(f.writes('/pulls').length, 0);
    assert.equal(f.writes('/git/refs').length, 0);
    f.add('v1.10.10', head);
    f.add('1.10.10', head);
    await f.sync();
    assert.equal(f.writes('/pulls').length, 1);
    assert.equal(f.record.entries.filter(e => e.status === 'open').length, 1);
});

test('AC-031 • all pinned, skipped, previously processed and closed tags are audited before filtering', async () => {
    for (const tag of [ '1.1.0', '1.10.5.1', '1.10.7', releaseTag ]) {
        const f = new Fixture();
        f.add('1.10.7', hash('skipped'));
        await f.sync();
        f.pulls[0].state = 'closed';
        await f.sync(102);
        assert.equal(f.record.entries.find(e => e.number === 1).status, 'closed');
        f.add('1.10.11', hash('would be next'));
        f.releases = f.releases.filter(r => r.tag_name !== tag);
        const expected = f.tags.get(tag);
        f.tags.set(tag, hash('replacement'));
        f.calls = [];
        await assert.rejects(f.sync(103), /upstream-tag-changed/);
        assert.deepEqual(f.record.pause, { tag, expected, observed: hash('replacement'), run: 103 });
        assert.deepEqual(f.writes().map(c => c.path), [ '/contents/m3-sync.json' ]);
        f.tags.set(tag, expected);
        await assert.rejects(f.sync(104), /sync-paused/);
        await assert.rejects(f.resolve(), /sync-paused/);
        assert.equal(f.pulls.length, 1);
    }
    const f = new Fixture();
    f.tags.delete('1.10.5.1');
    await assert.rejects(f.sync(), /upstream-tag-changed/);
    assert.deepEqual(f.record.pause, { tag: '1.10.5.1', expected: baseline, observed: null, run: 101 });
    assert.equal(f.pulls.length, 0);
});

test('AC-031 • same numeric version with conflicting commits or a moving annotated tag pauses discovery', async () => {
    const f = new Fixture();
    f.add('1.10.10.0', hash('other'));
    await assert.rejects(f.sync(), /upstream-tag-changed/);
    assert.ok(f.record.pause);
    assert.equal(f.pulls.length, 0);
    const g = new Fixture();
    g.annotate(releaseTag, 'tag');
    g.after = c => {
        if (c.path === '/git/refs' && c.method === 'POST') {
            g.tagRefs.set(releaseTag, { type: 'commit', sha: hash('moved') });
        }
    };
    await assert.rejects(g.sync(), /upstream-tag-changed/);
    assert.deepEqual(g.record.pause, { tag: releaseTag, expected: head, observed: hash('moved'), run: 101 });
    assert.equal(g.pulls.length, 0);
});

test('AC-031 • closed or merged PRs remain processed, including after a branch disappears', async () => {
    for (const merged of [ false, true ]) {
        const f = new Fixture();
        await f.sync();
        Object.assign(f.pulls[0], { state: 'closed', merged });
        f.branches.clear();
        await assert.rejects(f.resolve(), /closed-pr/);
        await f.sync(102);
        assert.equal(f.record.entries[0].status, merged ? 'merged' : 'closed');
        f.calls = [];
        await f.sync(103);
        await assert.rejects(f.resolve(), /not-an-open-sync-pr/);
        assert.equal(f.writes().length, 0);
        assert.equal(f.pulls.length, 1);
        f.pulls[0].state = 'open';
        await assert.rejects(f.resolve(), /not-an-open-sync-pr/);
    }
});

test('AC-031 • interruption after branch creation, explicit PR refusal and lost PR responses are idempotent', async () => {
    for (const stage of [ 'branch-created', 'forbidden', 'pr-created', 'pr-closed', 'ledger-commit' ]) {
        const f = new Fixture();
        if (stage === 'forbidden') {
            f.before = c => c.path === '/pulls' && c.method === 'POST' ? response({}, 403) : undefined;
        }
        f.after = c => {
            const created = c.method === 'POST' && c.path === '/pulls';
            if (created && stage === 'pr-closed') f.pulls[0].state = 'closed';
            if (created && [ 'pr-created', 'pr-closed' ].includes(stage) ||
                stage === 'branch-created' && c.path === '/git/refs' ||
                stage === 'ledger-commit' && c.method === 'PUT' && f.record.entries[0]?.number) {
                throw Error('simulated network loss ' + token);
            }
        };
        await assert.rejects(f.sync(), error => !error.message.includes(token));
        f.before = f.after = null;
        await f.sync(102);
        await f.sync(103);
        assert.equal(f.pulls.length, 1, stage);
        assert.equal(f.writes('/git/refs').length, 1, stage);
        assert.equal(f.record.entries[0].number, 1, stage);
        assert.equal(f.record.entries[0].status, stage === 'pr-closed' ? 'closed' : 'open', stage);
    }
});

test('AC-031 • a POST with unknown outcome and no verifiable PR is never replayed', async () => {
    const f = new Fixture();
    f.before = c => {
        if (c.method === 'POST' && c.path === '/pulls') throw Error(token);
    };
    await assert.rejects(f.sync(), /github-response-unknown/);
    f.before = null;
    assert.equal(f.record.entries[0].status, 'posting');
    await assert.rejects(f.sync(102), /unknown-pr-outcome/);
    assert.equal(f.writes('/pulls').length, 1);
    assert.equal(f.pulls.length, 0);
});

test('AC-031 • a misleading title, a different author and a forged recovery cannot acquire a PR record', async () => {
    for (const kind of [ 'open', 'closed', 'bot', 'forged-recovery' ]) {
        const f = new Fixture();
        if (kind === 'forged-recovery') {
            f.after = c => {
                if (c.path === '/pulls' && c.method === 'POST') throw Error('unknown');
            };
            await assert.rejects(f.sync());
            f.after = null;
            f.pulls[0].body = 'Claimed by an unrelated workflow';
        } else {
            f.pulls.push({ number: 24, state: kind === 'closed' ? 'closed' : 'open',
                title: 'Sync KeePassXC-Browser 1.10.10', head: { ref, sha: head },
                user: { login: 'github-actions[bot]', id: kind === 'bot' ? 41898282 : 12345 } });
        }
        f.calls = [];
        await assert.rejects(f.sync(102), /unrecorded-pr|untrusted-pr/);
        assert.equal(f.writes().length, 0);
        await assert.rejects(f.resolve(f.pulls[0].number), /not-an-open-sync-pr/);
    }
});

test('AC-032 • explicit opt-in binds GitHub.com, workflow, protected default, repository, run and event', async () => {
    for (const patch of [
        { M3_SYNC_ENABLED: '' }, { M3_SYNC_ENABLED: 'TRUE' }, { GITHUB_ACTIONS: 'false' },
        { M3_SYNC_REPOSITORY: official }, { M3_SYNC_REPOSITORY_ID: '124' }, { M3_SYNC_BRANCH: 'other' },
        { GITHUB_REF: 'refs/heads/pr' }, { GITHUB_REF_PROTECTED: 'false' }, { GITHUB_WORKFLOW_SHA: head },
        { GITHUB_WORKFLOW_REF: 'untrusted' }, { GITHUB_EVENT_NAME: 'pull_request_target' },
        { GITHUB_EVENT_NAME: 'push' }, { M3_SYNC_SCHEDULE: '* * * * *' }, { GITHUB_RUN_ID: '' },
        { GITHUB_API_URL: 'https://example.invalid' }, { GITHUB_SERVER_URL: 'https://example.invalid' },
        { GH_TOKEN: '' }
    ]) {
        const f = new Fixture();
        await assert.rejects(f.sync(101, patch));
        assert.equal(f.calls.length, 0);
    }
    const f = new Fixture();
    await assert.rejects(f.sync(101, { M3_SYNC_REPOSITORY_ID: '124', GITHUB_REPOSITORY_ID: '124' }), /untrusted/);
    await assert.rejects(f.sync(101, { GITHUB_EVENT_NAME: 'workflow_dispatch' }), /untrusted-workflow-run/);
    assert.equal(f.writes().length, 0);
    f.event = 'workflow_dispatch';
    await f.sync(101, { GITHUB_EVENT_NAME: 'workflow_dispatch', M3_SYNC_SCHEDULE: '' });
    assert.equal(f.record.entries[0].origin.event, 'workflow_dispatch');
});

test('AC-032 • public fork identity, active schedule, CODEOWNERS, rules and shared ancestry are mandatory', async () => {
    const mutations = [
        f => { f.fork.private = true; }, f => { f.fork.visibility = 'internal'; },
        f => { f.fork.archived = true; }, f => { f.fork.disabled = true; }, f => { f.fork.fork = false; },
        f => { f.fork.parent = { ...upstream, id: 12 }; }, f => { f.fork.source = { ...upstream, full_name: 'x/y' }; },
        f => { f.fork.default_branch = stateBranch; }, f => { f.source.id++; },
        f => { f.workflow.state = 'disabled_inactivity'; }, f => { f.workflow.path = '.github/workflows/other.yml'; },
        f => { f.yaml = f.yaml.replace('17 */6', '17 */8'); }, f => { f.owners += '/m3/sync.cjs @someone'; },
        f => { f.owners = f.owners.replace(/^\/m4\/.*$/m, ''); }, f => { f.owners += '/m4/tests/ @someone'; },
        f => { f.record.id++; }, f => { f.record.branch = 'other'; }, f => { f.record.pause = {}; },
        f => { f.record.entries = [ { tag: '1.10.5.1', commit: head, status: 'skipped' } ]; },
        f => { f.record.entries = [ { tag: releaseTag, commit: head, status: 'open', number: 1 } ]; }
    ];
    for (const mutate of mutations) {
        const f = new Fixture();
        mutate(f);
        await assert.rejects(f.sync());
        assert.equal(f.writes().length, 0);
    }
    for (const [ endpoint, value ] of [
        [ '/branches/main', { name: branch, protected: false, commit: { sha: base } } ],
        [ '/branches/m3/sync-state', { name: stateBranch, protected: false, commit: { sha: base } } ],
        [ '/rules/branches/main', [ { type: 'non_fast_forward' }, { type: 'deletion' } ] ],
        [ '/rules/branches/m3/sync-state', [] ], [ '/rules/branches/' + ref, [ { type: 'deletion' } ] ],
        [ '/codeowners/errors', { errors: [ { kind: 'invalid' } ] } ],
        [ '/actions/runs/101', { id: 101, event: 'push', workflow_id: 42 } ],
        [ '/compare/' + baseline + '...' + base, { status: 'diverged', merge_base_commit: { sha: head } } ],
        [ '/compare/' + baseline + '...' + head, { status: 'diverged' } ],
        [ '/compare/' + base + '...' + head, { status: 'unknown' } ]
    ]) {
        const f = new Fixture();
        f.before = c => c.path === endpoint ? response(value) : undefined;
        await assert.rejects(f.sync(), Error, endpoint);
        assert.equal(f.writes().length, 0, endpoint);
    }
    const imported = new Fixture();
    imported.before = c => c.path === '/compare/' + baseline + '...' + base ? missing() : undefined;
    await assert.rejects(imported.sync(), /missing-upstream-ancestry/);
    assert.equal(imported.writes().length, 0);
});

test('AC-032 • reject untrusted refs, unsafe workflow imports and malformed or cyclic tag chains before a PR', async () => {
    for (const kind of [ 'pre-existing', 'wrong-sha', 'branch-changed', 'workflow', 'truncated', 'cycle',
        'tree', 'bad-sha', 'unexpected-tag', 'redirect', 'access-denied' ]) {
        const f = new Fixture();
        if (kind === 'pre-existing') f.branches.set(ref, head);
        if (kind === 'wrong-sha') f.branches.set(ref, hash('unrelated'));
        if (kind === 'branch-changed') f.after = c => {
            if (c.path === '/git/refs') f.branches.set(ref, hash('replacement'));
        };
        if (kind === 'workflow') f.tree.tree.push({ path: '.github/workflows/push.yml' });
        if (kind === 'truncated') f.tree.truncated = true;
        if (kind === 'cycle') {
            f.annotate(releaseTag, 'loop');
            f.objects.get(hash('loop')).object = { type: 'tag', sha: hash('loop') };
        }
        if (kind === 'tree') f.tagRefs.get(releaseTag).type = 'tree';
        if (kind === 'bad-sha') f.tagRefs.get(releaseTag).sha = 'short';
        if (kind === 'unexpected-tag') f.before = c => c.path.startsWith('/git/ref/tags/') ?
            response({ ref: 'refs/tags/other', object: { type: 'commit', sha: head } }) : undefined;
        if (kind === 'redirect') f.before = c => c.path === '/releases' ?
            Response.redirect('https://example.invalid') : undefined;
        if (kind === 'access-denied') f.before = c => c.path.startsWith('/git/ref/heads/') ?
            response({ message: token }, 403) : undefined;
        await assert.rejects(f.sync(), error => !error.message.includes(token), kind);
        assert.equal(f.writes('/pulls').length, 0, kind);
        assert.equal(f.writes('/git/refs').length, kind === 'branch-changed' ? 1 : 0, kind);
    }
});

test('AC-032 • resolvePull re-reads current identity, branch, protection, history and release using only GET', async () => {
    const attacks = [
        (f, p) => { p.user.id++; }, (f, p) => { p.user.type = 'User'; },
        (f, p) => { p.user.login = 'unrelated[bot]'; }, (f, p) => { p.head.repo.id++; },
        (f, p) => { p.head.repo.full_name = 'external/fork'; }, (f, p) => { p.base.repo.id++; },
        (f, p) => { p.base.ref = 'other'; }, (f, p) => { p.base.sha = head; },
        (f, p) => { p.head.ref = 'feature'; }, (f, p) => { p.head.sha = hash('amended'); },
        (f, p) => { p.auto_merge = {}; }, (f, p) => { p.draft = true; }, (f, p) => { p.state = 'closed'; },
        (f, p) => { p.merged = true; }, (f, p) => { p.body = 'wrong origin'; },
        (f, p) => { f.pulls.push({ ...p, number: 2 }); }, f => { f.branches.delete(ref); },
        f => { f.branches.set(ref, hash('amended')); }, f => { f.workflow.state = 'disabled_manually'; },
        f => { f.releases[1].prerelease = true; }, f => { f.releases[1].draft = true; },
        f => { f.tagRefs.get(releaseTag).sha = hash('moved'); }, f => { f.tags.set('1.1.0', hash('old moved')); },
        f => { f.record.pause = {}; }, f => { f.record.entries[0].origin.sha = hash('impersonator'); },
        f => { f.add('1.10.11', hash('superseding')); }, f => { f.base = hash('new base'); }
    ];
    for (const attack of attacks) {
        const f = new Fixture();
        await f.sync();
        attack(f, f.pulls[0]);
        f.calls = [];
        await assert.rejects(f.resolve());
        assert.equal(f.writes().length, 0);
    }
    const f = new Fixture();
    await f.sync();
    f.calls = [];
    for (const number of [ 0, -1, '1?state=all', '1.1', null, 1.5, 2 ]) await assert.rejects(f.resolve(number));
    assert.equal(f.writes().length, 0);
    // A genuine new base is returned to the caller for a fresh independent trial.
    f.base = f.pulls[0].base.sha = hash('reviewed-base-change');
    assert.equal((await f.resolve()).base, f.base);
});

test('AC-032 • a new base or a changed state snapshot during resolution invalidates the result', async () => {
    for (const change of [ 'base', 'stateCommit' ]) {
        const f = new Fixture();
        await f.sync();
        f.calls = [];
        f.after = c => { if (c.path === '/pulls/1') f[change] = hash('changed'); };
        await assert.rejects(f.resolve(), /changed/);
        assert.equal(f.writes().length, 0);
    }
});

test('AC-031 • a superseded reservation cannot propose the older stable release after an interruption', async () => {
    const f = new Fixture();
    f.before = c => c.path === '/git/refs' ? response({}, 503) : undefined;
    await assert.rejects(f.sync(), /github-post-failed/);
    assert.equal(f.record.entries[0].status, 'reserved');
    assert.equal(f.pulls.length, 0);
    f.before = null;
    f.add('1.10.11', hash('newest'));
    await f.sync(102);
    assert.deepEqual(f.record.entries.map(e => [ e.version, e.status ]), [
        [ '1.10.10', 'skipped' ], [ '1.10.11', 'open' ]
    ]);
    assert.equal(f.pulls.length, 1);
    assert.equal(f.pulls[0].head.sha, hash('newest'));
    f.tags.set(releaseTag, hash('changed-old'));
    await assert.rejects(f.sync(103), /upstream-tag-changed/);
    assert.equal(f.record.pause.tag, releaseTag);
});

test('AC-031 • transient failure before POST stays retryable, ambiguous acceptance never duplicates a PR', async () => {
    const f = new Fixture();
    f.before = c => c.path.startsWith('/releases/tags/') && f.record.entries[0]?.status === 'posting' ?
        response({}, 503) : undefined;
    await assert.rejects(f.sync(), /github-get-failed/);
    assert.equal(f.writes('/pulls').length, 0);
    assert.equal(f.record.entries[0].status, 'reserved');
    f.before = null;
    f.after = c => c.method === 'POST' && c.path === '/pulls' ? response({}, 502) : undefined;
    await assert.rejects(f.sync(102), /github-post-failed/);
    assert.equal(f.record.entries[0].status, 'posting');
    f.after = null;
    await f.sync(103);
    assert.equal(f.writes('/pulls').length, 1);
    assert.equal(f.record.entries[0].number, 1);
    assert.equal(f.record.entries[0].origin.run, 102);
});

test('AC-032 • malformed state, throttling and endless untrusted pagination fail closed', async () => {
    const corrupt = new Fixture();
    corrupt.before = c => c.path === '/contents/m3-sync.json' ? response({
        type: 'file', path: 'm3-sync.json', sha: corrupt.blob, encoding: 'base64',
        content: Buffer.from('{"schema":' + token).toString('base64')
    }) : undefined;
    await assert.rejects(corrupt.sync(), /invalid-state/);
    assert.equal(corrupt.writes().length, 0);
    const limited = new Fixture();
    limited.before = c => c.path.startsWith('/compare/') ? response({ message: token }, 429) : undefined;
    await assert.rejects(limited.sync(), error => error.status === 429 && !error.message.includes(token));
    assert.equal(limited.writes().length, 0);
    const endless = new Fixture();
    endless.before = c => c.path === '/releases' ? Response.json([], {
        headers: { link: '<https://example.invalid/steal>; rel="next"' }
    }) : undefined;
    await assert.rejects(endless.sync(), /pagination-limit/);
    assert.equal(endless.writes().length, 0);
    assert.ok(endless.calls.filter(c => c.path === '/releases').every(c => c.scope === official));
});

test('AC-032 • an already integrated head or one moved during final tag confirmation cannot enter trial', async () => {
    const included = new Fixture();
    await included.sync();
    included.calls = [];
    included.before = c => c.path === '/compare/' + base + '...' + head ? response({
        base_commit: { sha: base }, merge_base_commit: { sha: head }, status: 'behind', ahead_by: 0
    }) : undefined;
    await assert.rejects(included.resolve(), /already-included-pr/);
    assert.equal(included.writes().length, 0);
    const drift = new Fixture();
    await drift.sync();
    drift.calls = [];
    drift.after = c => {
        if (c.path === '/git/ref/tags/' + releaseTag) drift.branches.set(ref, hash('moved while checking'));
    };
    await assert.rejects(drift.resolve(), /tampered-pr-branch/);
    assert.equal(drift.writes().length, 0);
});

test('AC-032 • an ancestral PR snapshot binds a new trial to the live protected base', async () => {
    const f = new Fixture();
    await f.sync();
    const before = await f.resolve();
    const record = structuredClone(f.record);
    f.calls = [];
    f.base = hash('protected advance');
    const proof = '/compare/' + base + '...' + f.base;
    f.before = c => c.scope === repository && c.path === proof ? response({
        base_commit: { sha: base }, merge_base_commit: { sha: base }, status: 'ahead', ahead_by: 2, behind_by: 0
    }) : undefined;
    assert.deepEqual(await f.resolve(), { ...before, base: f.base });
    assert.equal(f.pulls[0].base.sha, base);
    assert.deepEqual(f.record, record);
    assert.ok(f.calls.some(c => c.path === proof));
    assert.ok(f.calls.some(c => c.path === '/compare/' + f.base + '...' + head));
    assert.equal(f.writes().length, 0);
    const verify = f.before;
    f.before = c => {
        const result = verify(c);
        if (result) f.base = hash('second advance');
        return result;
    };
    await assert.rejects(f.resolve(), /default-branch-changed/);
});

test('AC-032 • an older PR snapshot does not block proposing the next stable release', async () => {
    const f = new Fixture();
    await f.sync();
    const old = structuredClone(f.record.entries[0]);
    f.base = hash('advanced before next release');
    f.before = c => c.scope === repository && c.path === '/compare/' + base + '...' + f.base ? response({
        base_commit: { sha: base }, merge_base_commit: { sha: base }, status: 'ahead', ahead_by: 1, behind_by: 0
    }) : undefined;
    f.add('1.10.11', hash('new commit'));
    await f.sync(102);
    await f.sync(103);
    assert.equal(f.pulls.length, 2);
    assert.deepEqual(f.record.entries[0], old);
    assert.equal(f.pulls[0].base.sha, base);
    assert.equal(f.pulls[1].base.sha, f.base);
    assert.equal(f.pulls[1].head.ref, 'm3/upstream-1.10.11');
    await assert.rejects(f.resolve(1), /superseded-pr/);
    assert.equal((await f.resolve(2)).base, f.base);
});

test('AC-031 • a reserved commit relabelled with a higher version still produces one PR', async () => {
    const f = new Fixture();
    f.before = c => c.path === '/git/refs' ? response({}, 503) : undefined;
    await assert.rejects(f.sync(100), /github-post-failed/);
    assert.equal(f.record.entries[0].status, 'reserved');
    f.before = null;
    f.add('1.10.11', head);
    await f.sync(101);
    assert.deepEqual(f.record.entries.map(e => [ e.version, e.status ]), [
        [ '1.10.10', 'skipped' ], [ '1.10.11', 'open' ]
    ]);
    assert.equal(f.pulls[0].head.sha, head);
    assert.equal(f.pulls[0].head.ref, 'm3/upstream-1.10.11');
    await f.sync(102);
    f.add('1.10.12', head);
    await f.sync(103);
    f.pulls[0].state = 'closed';
    f.add('1.10.13', head);
    await f.sync(104);
    await f.sync(105);
    assert.equal(f.record.entries[1].status, 'closed');
    assert.equal(f.writes('/pulls').length, 1);
});

test('AC-031 • concurrent takeover of a reserved commit cannot post twice even with a skipped alias', async t => {
    const f = new Fixture();
    f.add('1.10.9', head);
    f.after = c => { if (c.path === '/git/refs') throw Error('lost response after branch creation'); };
    await assert.rejects(f.sync(100), /github-response-unknown/);
    assert.equal(f.record.entries[0].status, 'reserved');
    assert.equal(f.record.entries[1].status, 'skipped');
    f.after = null;
    f.add('1.10.11', head);
    await raceDiscovery(t, f);
    await f.sync(103);
    assert.equal(f.writes('/pulls').length, 1);
    assert.equal(f.pulls[0].head.ref, 'm3/upstream-1.10.11');
    assert.equal(f.pulls[0].head.sha, head);
    assert.equal(f.branches.get(ref), head);
    assert.equal((await f.resolve()).version, '1.10.11');
});

test('AC-032 • the official .github layout passes, an executable workflow or truncated tree does not', async () => {
    const f = new Fixture();
    await f.sync();
    assert.equal(f.pulls.length, 1);
    assert.ok(f.calls.some(c => c.scope === official && c.path === '/git/trees/' + head &&
        c.query.get('recursive') === '1'));
    for (const path of [ '.github/workflows', '.github/workflows/new.yml', null ]) {
        const blocked = new Fixture();
        if (path) blocked.tree.tree.push({ type: path.endsWith('.yml') ? 'blob' : 'tree', path });
        else blocked.tree.truncated = true;
        await assert.rejects(blocked.sync(), /upstream-workflow-requires-review/);
        assert.equal(blocked.writes().length, 0);
    }
});

test('AC-032 • intermediate PR snapshots need both ancestry proofs, never an arbitrary or malformed SHA', async () => {
    const f = new Fixture();
    await f.sync();
    const middle = hash('intermediate protected tip');
    const tip = hash('latest protected tip');
    f.base = tip;
    f.pulls[0].base.sha = middle;
    const first = '/compare/' + base + '...' + middle;
    const second = '/compare/' + middle + '...' + tip;
    const evidence = sha => ({
        base_commit: { sha }, merge_base_commit: { sha }, status: 'ahead', ahead_by: 1, behind_by: 0
    });
    let invalidPath;
    let invalidEvidence;
    f.before = c => {
        if (c.scope !== repository || (c.path !== first && c.path !== second)) return;
        if (c.path === invalidPath) return invalidEvidence ? response(invalidEvidence) : missing();
        return response(evidence(c.path === first ? base : middle));
    };
    f.calls = [];
    assert.equal((await f.resolve()).base, tip);
    assert.deepEqual(f.calls.filter(c => c.path === first || c.path === second).map(c => c.path), [ first, second ]);
    for (const path of [ first, second ]) {
        invalidPath = path;
        const valid = evidence(path === first ? base : middle);
        for (const patch of [ null, { status: 'diverged' }, { behind_by: 1 }, { ahead_by: 0 }, { ahead_by: '1' },
            { base_commit: { sha: head } }, { merge_base_commit: { sha: baseline } } ]) {
            invalidEvidence = patch && { ...valid, ...patch };
            await assert.rejects(f.resolve(), /unverified-pr-base/);
        }
    }
    await assert.rejects(f.sync(102), /unverified-pr-base/);
    for (const sha of [ null, undefined, 'abcd', '0'.repeat(40), head, '../other' ]) {
        f.pulls[0].base.sha = sha;
        await assert.rejects(f.resolve(), /stale-pr/);
    }
    assert.equal(f.writes().length, 0);
});

test('AC-031 • a same-commit reissue cannot bypass an earlier uncertain or unrecorded PR', async () => {
    for (const kind of [ 'accepted', 'unconfirmed', 'unrecorded' ]) {
        const f = new Fixture();
        if (kind === 'unrecorded') {
            f.before = c => c.path === '/git/refs' ? response({}, 503) : undefined;
        } else {
            f[kind === 'accepted' ? 'after' : 'before'] = c => {
                if (c.path === '/pulls' && c.method === 'POST') throw Error('interruption');
            };
        }
        await assert.rejects(f.sync());
        f.before = f.after = null;
        f.add('1.10.11', head);
        if (kind === 'unrecorded') f.pulls.push({ number: 9, head: { ref }, state: 'closed' });
        f.calls = [];
        if (kind === 'accepted') {
            await f.sync(102);
            assert.equal(f.record.entries[0].number, 1);
            assert.equal(f.record.entries[1].status, 'skipped');
        } else {
            await assert.rejects(f.sync(102), /unknown-pr-outcome|unrecorded-pr/);
        }
        assert.equal(f.writes('/pulls').length, 0);
        assert.equal(f.writes('/git/refs').length, 0);
    }
});

test('AC-032 • CODEOWNERS uses a pinned file but the full encoded branch ref for GitHub diagnostics', async () => {
    for (const [ name, encoded ] of [ [ 'master', 'refs%2Fheads%2Fmaster' ],
        [ 'release/stable', 'refs%2Fheads%2Frelease%2Fstable' ] ]) {
        const f = new Fixture();
        f.fork.default_branch = name;
        const api = github(repository, token, f.fetch);
        for (const old of [ '', '?ref=' + base, '?ref=' + name ]) {
            await assert.rejects(api.call('/codeowners/errors' + old), error => error.status === 404);
        }
        f.calls = [];
        const target = await project(api);
        assert.equal(target.base, base);
        assert.equal(target.branch, name);
        const owners = f.calls.filter(c => c.path === '/contents/.github/CODEOWNERS');
        assert.deepEqual(owners.map(c => c.search), [ '?ref=' + base ]);
        const index = f.calls.findIndex(c => c.path === '/codeowners/errors');
        assert.deepEqual(f.calls.slice(index - 1, index + 2).map(c => c.path + c.search), [
            '/branches/' + name, '/codeowners/errors?ref=' + encoded, '/branches/' + name
        ]);
        assert.equal(f.writes().length, 0);
    }
});

test('AC-032 • CODEOWNERS diagnostics never fall back on 404, errors or an invalid response', async () => {
    for (const value of [ null, {}, { errors: 'none' }, { errors: [ { kind: 'Invalid owner' } ] } ]) {
        const f = new Fixture();
        f.before = c => c.path === '/codeowners/errors' ? (value ? response(value) : missing()) : undefined;
        await assert.rejects(project(github(repository, token, f.fetch)), error => value ?
            error.message === 'invalid-codeowners' : error.status === 404 && error.message === 'github-codeowners-failed');
        assert.equal(f.calls.filter(c => c.path === '/codeowners/errors').length, 1);
        assert.equal(f.calls.some(c => c.path.startsWith('/actions/')), false);
        assert.equal(f.writes().length, 0);
    }
});

test('AC-032 • CODEOWNERS stops on protected tip drift before or during the branch-based query', async () => {
    for (const during of [ false, true ]) {
        for (const revoke of [ false, true ]) {
            const f = new Fixture();
            const trigger = during ? '/codeowners/errors' : '/contents/.github/CODEOWNERS';
            f.after = c => {
                if (c.path !== trigger) return;
                if (revoke) {
                    f.before = req => req.path === '/branches/main' ?
                        response({ name: branch, protected: false, commit: { sha: base } }) : undefined;
                } else {
                    f.base = hash('moved during diagnostics');
                }
            };
            await assert.rejects(project(github(repository, token, f.fetch)),
                revoke ? /unprotected-branch/ : /default-branch-changed/);
            assert.equal(f.calls.some(c => c.path === '/codeowners/errors'), during);
            assert.equal(f.calls.some(c => c.path.startsWith('/actions/')), false);
            assert.equal(f.writes().length, 0);
        }
    }
});
