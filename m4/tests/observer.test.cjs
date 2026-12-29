'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { poll } = require('../observer.cjs');
const { fixture, action, job, digest, iso, repository } = require('../observer/fixture.cjs');

const now = Date.UTC(2026, 10, 10, 12);
const hour = 3600000;
const day = 24 * hour;
const codes = state => state.issues.map(issue => issue.code).sort();
const saved = state => JSON.parse(JSON.stringify(state));

test('AC-034 • age uses the executed discovery step, strict 24h + 1ms, and rechecks the boundary', async () => {
    const source = fixture(now);
    const first = action('sync', now - 25 * hour);
    source.sync = [action('sync', now, { id: 30, event: 'workflow_dispatch' }), first];
    const discovery = job('sync', first);
    discovery.steps[0].started_at = iso(now - day);
    source.jobs.set('12/1', [discovery]);
    const exact = await poll(null, source);
    assert.deepEqual(codes(exact), []);
    assert.equal(exact.scheduledAt, now - day);
    assert.equal(exact.nextAt, now + 1);
    const calls = source.calls.length;
    assert.ok(calls >= 7);
    assert.ok(source.calls.some(call => call.url.includes('/attempts/1/jobs')));
    assert.ok(source.calls.some(call => new URL(call.url).searchParams.get('event') === 'schedule'));
    assert.ok(source.calls.every(call => !call.url.includes('/runs/30/')));
    await poll(saved(exact), source);
    assert.equal(source.calls.length, calls);
    const late = await poll(saved(exact), { ...source, now: now + 1 });
    assert.deepEqual(codes(late), ['stopped']);
    const old = await poll(null, { ...source, now: now + hour });
    assert.deepEqual(codes(old), ['stopped']);
    assert.equal(old.checkedAt, now + hour);
    assert.equal(old.scheduledAt, now - day);
});

test('AC-034 • skipped, manual, incomplete discovery and a manual re-run never refresh a schedule', async () => {
    const source = fixture(now);
    const old = action('sync', now - 25 * hour, { run_attempt: 2 });
    const noStep = action('sync', now - 60000, { id: 16 });
    source.sync = [old, noStep, action('sync', now, { event: 'workflow_dispatch', id: 15 }),
        action('sync', now, { id: 17, conclusion: 'skipped' })];
    source.jobs.set('16/1', [job('sync', noStep, { steps: [{ name: 'checkout', status: 'completed', conclusion: 'success' }] })]);
    const second = job('sync', old, { run_attempt: 2 });
    second.steps[0].started_at = iso(now - 5);
    source.jobs.set('12/2', [second]);
    const state = await poll(null, source);
    assert.equal(state.scheduledAt, now - 25 * hour);
    assert.deepEqual(codes(state), ['stopped']);
    source.sync = [];
    assert.deepEqual(codes(await poll(saved(state), { ...source, now: state.nextAt })), ['stopped']);
    const empty = await poll(null, source);
    assert.equal(empty.scheduledAt, null);
    assert.deepEqual(codes(empty), []);
    assert.deepEqual(codes(await poll(saved(empty), { ...source, now: now + day + 1 })), ['stopped']);
});

test('AC-034 • offline startup, continuous inability at 24h, restart and network recovery use a separate clock', async () => {
    const source = fixture(now);
    source.online = false;
    let state = await poll(null, source);
    assert.equal(state.checkedAt, null);
    for (const delta of [0, day - 1, day, day + 1]) {
        state = await poll(saved(state), { ...source, now: now + delta });
        assert.deepEqual(codes(state), [delta < day ? 'offline' : 'unreachable']);
    }
    assert.equal(source.calls.length, 0);
    const reboot = await poll({ ...saved(state), boot: state.boot - 1000 }, { ...source, now: now + day + 2 });
    assert.deepEqual(codes(reboot), ['offline']);
    source.now += day + 3;
    source.sync = [action('sync', source.now - 5000)];
    source.online = true;
    const recovered = await poll(saved(reboot), source);
    assert.deepEqual(codes(recovered), []);
    assert.equal(recovered.checkedAt, source.now);
    assert.equal(recovered.failedSince, null);
    assert.equal(recovered.failures, 0);
});

test('AC-034 • retry-after, reset and exponential backoff survive process handoff without leaking errors', async t => {
    const source = fixture(now);
    const until = now + 240000;
    const marker = crypto.randomUUID();
    source.intercept = () => new Response(marker, { status: 429, headers: {
        'retry-after': '120', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(until / 1000)
    } });
    let state = await poll(null, source);
    assert.equal(state.nextAt, until);
    assert.equal(source.calls.length, 1);
    await cliQuota(t, saved(state), until);
    state = await poll(saved(state), { ...source, online: false, now: now + 2000 });
    state = await poll(saved(state), { ...source, online: true, now: until - 1 });
    assert.equal(source.calls.length, 1);
    source.intercept = () => { throw new Error(marker); };
    state = await poll(saved(state), { ...source, now: until });
    assert.equal(state.nextAt, until + 120000);
    const again = await poll(saved(state), { ...source, now: state.nextAt });
    assert.equal(again.nextAt - state.nextAt, 240000);
    assert.ok(!JSON.stringify(again).includes(marker));
    const stale = await poll(saved(again), { ...source, now: now + day });
    assert.deepEqual(codes(stale), ['unreachable']);
    delete source.intercept;
    source.sync = [action('sync', stale.nextAt)];
    const current = await poll(saved(stale), { ...source, now: stale.nextAt });
    assert.deepEqual(codes(current), []);
    assert.equal(current.failures, 0);
});

const project = { id: 123, full_name: repository, private: false, visibility: 'public' };
const apiHeaders = { 'content-type': 'application/json', 'x-ratelimit-limit': '5000' };

async function cliQuota(t, paused, until) {
    const source = fixture(now);
    const sent = [], marker = crypto.randomUUID();
    const cli = { ...source, cliId: project.id, now: now + 1 };
    let answer;
    // Drive the real argv, bounded response parser and scheduler. Never
    // execute a user's installed CLI during offline regression tests.
    t.mock.method(require('node:child_process'), 'execFile', (bin, args, options, done) => {
        sent.push({ bin, args, options });
        const endpoint = args.at(-1).slice('repositories/123'.length);
        if (answer) return answer(done);
        const data = endpoint ? source.fetch('https://api.github.com/repos/' + repository + endpoint,
            { method: 'GET', redirect: 'error', credentials: 'omit' }) : Promise.resolve(Response.json(project));
        data.then(r => r.text()).then(body => done(null, Buffer.from(
            'HTTP/2.0 200 OK\r\nContent-Type: application/json\r\nX-RateLimit-Limit: 5000\r\n\r\n' + body)));
    });
    // A legacy anonymous pause must not block an explicitly enabled login.
    delete paused.anonymousPause;
    const active = await poll(paused, cli);
    assert.equal(active.checkedAt, cli.now);
    assert.equal(active.via, 'github-cli');
    assert.equal(active.anonymousPause, until);
    assert.ok(sent.length > 5 && sent.length === source.calls.length + 1);
    for (const { bin, args, options } of sent) {
        assert.ok(require('node:path').isAbsolute(bin));
        assert.deepEqual(args.slice(0, 6), ['api', '--hostname', 'github.com', '--method', 'GET', '--include']);
        assert.match(args.at(-1), /^repositories\/123(?:\/|$)/);
        assert.equal(options.shell, false);
        assert.ok(options.maxBuffer < 9 * 1024 * 1024 && options.signal);
        assert.equal(options.env.GH_PROMPT_DISABLED, '1');
        for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_HOST', 'GH_CONFIG_DIR', 'GH_DEBUG', 'PATH']) {
            assert.ok(!(name in options.env));
        }
    }
    const before = source.calls.length;
    await poll(saved(active), { ...source, now: now + 2 });
    assert.equal(source.calls.length, before);
    for (const body of [
        'HTTP/2.0 302 Found\r\nLocation: https://example.invalid/\r\n\r\n',
        'HTTP/2.0 200 OK\r\nContent-Type: application/json\r\nX-RateLimit-Limit: 5000\r\n\r\n{',
        'HTTP/2.0 200 OK\r\nContent-Type: application/json\r\nX-RateLimit-Limit: 5000\r\n\r\n'.padEnd(9 * 1024 * 1024)
    ]) {
        answer = done => done(null, Buffer.from(body));
        const bad = await poll(null, cli);
        assert.equal(bad.checkedAt, null);
        assert.deepEqual(codes(bad), ['offline']);
        assert.equal(source.calls.length, before);
    }
    // No transport switch in response to a quota error. An unavailable
    // login can fall back only if the public clock also permits a request.
    for (const code of [403, 429]) {
        answer = done => done({ code: 1 }, Buffer.from('HTTP/2.0 ' + code +
            ' Error\r\nRetry-After: 600\r\nX-RateLimit-Remaining: 0\r\n\r\n' + marker));
        const calls = sent.length;
        const held = await poll(paused, cli);
        assert.equal(held.cliPause, cli.now + 600000);
        assert.equal(held.checkedAt, null);
        assert.equal(sent.length, calls + 1);
        const switched = await poll(saved(held), { ...source, now: now + 2 });
        await poll(saved(switched), { ...cli, now: now + 3 });
        assert.equal(sent.length, calls + 1);
        assert.equal(source.calls.length, before);
        assert.ok(!JSON.stringify(held).includes(marker));
    }
    let probes = 0;
    cli.fetch = (url, options) => {
        if (!url.endsWith('/repos/' + repository)) return source.fetch(url, options);
        probes++;
        assert.equal(options.credentials, 'omit');
        assert.equal(options.redirect, 'error');
        assert.ok(!new Headers(options.headers).has('authorization'));
        return Response.json(project);
    };
    for (const [code, output] of [['ENOENT', ''], [4, ''], [1, 'HTTP/2.0 401 Unauthorized\r\n\r\n']]) {
        answer = done => done({ code, message: marker }, Buffer.from(output));
        const count = source.calls.length;
        const initial = probes;
        const held = await poll(paused, cli);
        assert.equal(held.nextAt, until);
        assert.equal(probes, initial);
        assert.equal(source.calls.length, count);
        const fallback = await poll(saved(held), { ...cli, now: until });
        assert.equal(fallback.via, 'anonymous');
        assert.equal(fallback.checkedAt, until);
        assert.equal(probes, initial + 1);
        assert.ok(source.calls.length > count);
        assert.ok(!JSON.stringify(fallback).includes(marker));
    }
}

test('AC-034 • unrelated repositories, jobs, commits or malformed replies cannot establish a fresh check', async t => {
    for (const tamper of [
        source => { source.sync[0].repository = { full_name: 'someone/else', private: false }; },
        source => { source.sync[0].path = '.github/workflows/m3-gate.yml'; },
        source => { source.sync[0].head_branch = 'another'; },
        source => { source.sync[0].created_at = iso(now + 1000); },
        source => { source.jobs.set('12/1', [job('sync', source.sync[0], { head_sha: 'c'.repeat(40) })]); },
        source => { source.jobs.set('12/1', [job('sync', source.sync[0], { run_attempt: 2 })]); },
        source => { source.intercept = () => Response.json({}); },
        source => { source.intercept = () => Response.redirect('https://example.invalid/'); }
    ]) {
        const source = fixture(now);
        tamper(source);
        const state = await poll(null, source);
        assert.equal(state.checkedAt, null);
        assert.equal(state.scheduledAt, null);
        assert.deepEqual(codes(state), ['offline']);
    }
    const source = fixture(now);
    for (const repository of ['one/..', 'one/two/three', 'x/y?auth', 'someone@github.com/other']) {
        await assert.rejects(() => poll(null, { ...source, repository }));
    }
    assert.equal(source.calls.length, 0);
    let reply, calls = 0;
    t.mock.method(require('../observer/cli.cjs'), 'get', async () => {
        calls++;
        return reply;
    });
    for (const cliId of [0, -1, 1.1, '123', 'https://example.invalid']) {
        await assert.rejects(poll(null, { ...source, cliId }));
    }
    assert.equal(calls, 0);
    for (const info of [{ ...project, id: 124 }, { ...project, private: true },
        { ...project, full_name: 'another/project' }, { ...project, visibility: 'internal' }]) {
        const before = calls;
        reply = Response.json(info, { headers: apiHeaders });
        const held = await poll(null, { ...source, cliId: project.id });
        assert.equal(held.checkedAt, null);
        assert.equal(calls, before + 1);
        assert.equal(source.calls.length, 0);
    }
});

test('AC-035 • coexisting public failures survive offline and clear independently only with new evidence', async () => {
    const source = fixture(now).faults();
    let state = await poll(null, source);
    assert.deepEqual(codes(state), ['approval', 'checks', 'conflict', 'stopped']);
    assert.deepEqual(state.issues.find(i => i.code === 'conflict'), {
        code: 'conflict', url: 'https://github.com/' + repository + '/pull/9'
    });
    state = await poll(saved(state), { ...source, now: now + hour, online: false });
    assert.deepEqual(codes(state), ['approval', 'checks', 'conflict', 'offline', 'stopped']);
    assert.equal(state.checkedAt, now);
    source.pull.mergeable = null;
    source.pull.mergeable_state = 'unknown';
    source.gate = [action('gate', now, { status: 'in_progress', run_attempt: 2, conclusion: null }),
        action('gate', now - hour, { id: 20 })]; // earlier green cannot clear a failing re-run
    state = await poll(saved(state), { ...source, now: now + hour + 100 });
    assert.deepEqual(codes(state), ['approval', 'checks', 'conflict', 'stopped']);
    source.pull.mergeable = true;
    source.pull.mergeable_state = 'clean';
    state = await poll(saved(state), { ...source, now: state.nextAt });
    assert.deepEqual(codes(state), ['approval', 'checks', 'stopped']);
    source.gate = [action('gate', now)];
    state = await poll(saved(state), { ...source, now: state.nextAt });
    assert.deepEqual(codes(state), ['approval', 'stopped']);
    source.sync = [action('sync', state.nextAt)];
    state = await poll(saved(state), { ...source, now: state.nextAt });
    assert.deepEqual(codes(state), ['approval']);
    source.release = [action('release', now)];
    state = await poll(saved(state), { ...source, now: state.nextAt });
    assert.deepEqual(codes(state), []);
});

test('AC-035 • only synchronizer PRs and checks on their exact head contribute, without retaining authors or text', async () => {
    const source = fixture(now);
    const marker = crypto.randomUUID();
    Object.assign(source.pull, { body: marker, title: marker, requested_reviewers: [{ login: marker }] });
    source.pulls = [source.pull, { ...source.pull, number: 8, user: { id: 999 } },
        { ...source.pull, number: 7, head: { ...source.pull.head, repo: { full_name: 'outsider/fork' } } }];
    source.checks = [{ head_sha: digest, status: 'completed', conclusion: 'failure', output: marker }];
    const state = await poll(null, source);
    assert.deepEqual(codes(state), ['approval', 'checks']);
    assert.ok(!JSON.stringify(state).includes(marker));
    assert.ok(!source.calls.some(call => /\/pulls\/[78]/.test(call.url)));
    source.checks = [{ head_sha: 'c'.repeat(40), status: 'completed', conclusion: 'failure' }];
    source.pull.requested_reviewers = [];
    assert.deepEqual(codes(await poll(null, source)), []);
    assert.deepEqual(codes(await poll(saved(state), { ...source, now: state.nextAt })), ['checks']);
    source.checks = [{ head_sha: digest, status: 'completed', conclusion: 'success' }];
    assert.deepEqual(codes(await poll(saved(state), { ...source, now: state.nextAt })), []);
});

test('AC-034/035 • the public release listing is independently read, filtered and never authorizes installation', async () => {
    const source = fixture(now);
    const marker = crypto.randomUUID();
    const release = { id: 8, published_at: iso(now - 1000), draft: false, prerelease: false,
        author: { login: marker }, name: marker, tag_name: marker, assets: [{ browser_download_url: marker }] };
    source.releases = [{ ...release, id: 11, published_at: iso(now), prerelease: true },
        { ...release, id: 12, draft: true }, { ...release, id: 9, published_at: iso(now - 20) }, release];
    const state = await poll(null, source);
    assert.deepEqual(state.release, { id: 9, publishedAt: now - 20 });
    assert.deepEqual(codes(state), []);
    const clean = await poll({ ...saved(state), note: marker, sync: [{ code: 'sync', url: marker }] }, source);
    assert.ok(!JSON.stringify(clean).includes(marker));
    const calls = source.calls.length;
    assert.ok(calls > 0 && source.calls.every(call => !call.url.includes(marker)));
    source.intercept = path => path === '/releases' ? new Response('', { status: 503 }) : null;
    const failed = await poll(saved(state), { ...source, now: state.nextAt });
    assert.equal(failed.checkedAt, state.checkedAt);
    assert.deepEqual(failed.release, state.release);
    assert.deepEqual(codes(failed), ['offline']);
    assert.ok(source.calls.length > calls);
});

test('AC-034 • a failed discovery that actually ran shows sync failure without a false stopped warning', async () => {
    const source = fixture(now);
    source.sync[0].conclusion = 'failure';
    const state = await poll(null, source);
    assert.equal(state.scheduledAt, now);
    assert.deepEqual(codes(state), ['sync']);
    source.sync[0].conclusion = 'skipped';
    const skipped = await poll(saved(state), { ...source, now: state.nextAt });
    assert.deepEqual(codes(skipped), ['sync']);
    source.sync[0].conclusion = 'success';
    assert.deepEqual(codes(await poll(saved(skipped), { ...source, now: skipped.nextAt })), []);
});

test('AC-034 • a missing schedule does not obscure independent release, gate, or pull evidence', async () => {
    const source = fixture(now).faults();
    source.intercept = route => route.includes('m3-sync.yml') ? new Response(null, { status: 404 }) : null;
    source.releases = [{ id: 5, published_at: iso(now - 1), draft: false, prerelease: false }];
    const partial = await poll(null, source);
    assert.equal(partial.checkedAt, null);
    assert.equal(partial.scheduledAt, null);
    assert.equal(partial.release.id, 5);
    assert.deepEqual(codes(partial), ['approval', 'checks', 'conflict', 'offline']);
    const later = await poll(saved(partial), { ...source, now: now + day });
    assert.deepEqual(codes(later), ['approval', 'checks', 'conflict', 'unreachable']);
    assert.equal(later.scheduledAt, null);
    delete source.intercept;
    const restored = await poll(saved(later), { ...source, now: later.nextAt });
    assert.deepEqual(codes(restored), ['approval', 'checks', 'conflict', 'stopped']);
});

test('AC-034 • attempt-specific job records accept a UTC offset and missing optional attempt, checking every release page', async () => {
    const source = fixture(now);
    const record = job('sync', source.sync[0]);
    delete record.run_attempt;
    record.steps[0].started_at = '2026-11-10T04:00:00.000-08:00';
    source.jobs.set('12/1', [record]);
    const release = { id: 77, published_at: iso(now), draft: false, prerelease: false };
    source.intercept = (route, request) => {
        if (route !== '/releases') return null;
        return Response.json(request.searchParams.get('page') === '1' ?
            Array.from({ length: 100 }, () => ({ ...release, prerelease: true })) : [release]);
    };
    const state = await poll(null, source);
    assert.equal(state.scheduledAt, now);
    assert.deepEqual(state.release, { id: 77, publishedAt: now });
    assert.deepEqual(codes(state), []);
});
