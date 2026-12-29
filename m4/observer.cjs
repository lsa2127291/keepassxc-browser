'use strict';

// T-018 • await poll(previous, {repository, branch, now, online, fetch})
// repository is the public owner/name, branch is the protected short name.
// now is Unix ms, online is boolean, fetch defaults to Node's global fetch.
// Pass null initially, then persist the entire returned JSON object in local
// updater state and serialize calls per root. Only {checkedAt, issues} is
// public (C-008). checkedAt is the last successful verification time or null,
// nextAt is the next network deadline. Calling early is safe and advances
// the two independent 24h clocks. Poll on startup, reconnect and regular ticks.
// Offline and rate-limited checks retain confirmed problems. A release listing
// is public metadata, never authority to install. Only the independent C-007
// verifier and updater may set installable, install, recovery or repair.

const os = require('node:os');
const { github, day } = require('./observer/github.cjs');

const hour = 3600000;
const validTime = n => Number.isSafeInteger(n) && n >= 0 && n <= 8640000000000000;
const stamp = value => validTime(value) ? value : null;
const token = value => typeof value === 'string' && /^[\w.-]+$/.test(value) && !['.', '..'].includes(value);

// Reconstruct from a narrow schema even when reusing a disk snapshot. Never
// spread a server object or an exception into state, even on an early return.
function restore(old, repository, branch) {
    if (old?.repository !== repository || old?.branch !== branch) old = {};
    const base = 'https://github.com/' + repository + '/';
    const issues = group => (Array.isArray(old[group]) ? old[group] : []).flatMap(item => {
        if (typeof item?.url !== 'string' || !item.url.startsWith(base)) return [];
        const path = item.url.slice(base.length);
        if (!(group === 'pulls' ? /^pull\/[1-9]\d{0,15}$/ : /^actions\/runs\/[1-9]\d{0,15}$/).test(path)) return [];
        if (!['conflict', 'checks', 'sync', 'approval'].includes(item.code)) return [];
        return [{ code: item.code, url: item.url }];
    });
    const release = old.release;
    return {
        repository, branch, checkedAt: stamp(old.checkedAt), nextAt: stamp(old.nextAt) ?? 0,
        scheduledAt: stamp(old.scheduledAt), absentSince: stamp(old.absentSince),
        stopped: old.stopped === true, online: old.online === true,
        failedSince: stamp(old.failedSince), pause: stamp(old.pause) ?? 0,
        preferCli: old.preferCli === true, via: old.via === 'github-cli' ? 'github-cli' : 'anonymous',
        // Devices predating CLI support only have the anonymous pause field.
        anonymousPause: stamp(old.anonymousPause) ?? stamp(old.pause) ?? 0,
        cliPause: stamp(old.cliPause) ?? 0,
        failures: Number.isSafeInteger(old.failures) && old.failures > 0 ? Math.min(old.failures, 8) : 0,
        sync: issues('sync'), gate: issues('gate'), publish: issues('publish'), pulls: issues('pulls'),
        release: Number.isSafeInteger(release?.id) && release.id > 0 && validTime(release.publishedAt) ?
            { id: release.id, publishedAt: release.publishedAt } : null
    };
}

function finish(state, now) {
    const issues = [...state.pulls, ...state.sync, ...state.gate, ...state.publish];
    if (state.stopped) issues.push({ code: 'stopped' });
    if (state.failedSince !== null) {
        issues.push({ code: now - state.failedSince >= day ? 'unreachable' : 'offline' });
    }
    state.issues = issues;
    return state;
}

async function poll(previous, { repository, branch, now = Date.now(), online = true,
    fetch = globalThis.fetch, cliId = null }) {
    if (typeof repository !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[\w.-]{1,100}$/.test(repository) ||
        !repository.split('/').every(token) || typeof branch !== 'string' || branch.length > 255 ||
        !branch.split('/').every(token) || branch.includes('..') || !validTime(now) || typeof online !== 'boolean' ||
        (cliId !== null && (!Number.isSafeInteger(cliId) || cliId < 1))) {
        throw new Error('Invalid observation settings');
    }
    const state = restore(previous, repository, branch);
    // Switching to a newly authorized quota may trigger a check immediately.
    // Neither switching back nor restarting clears a quota's own deadline.
    if (state.preferCli !== (cliId !== null)) {
        state.preferCli = cliId !== null;
        state.nextAt = state.pause = state.preferCli ? state.cliPause : state.anonymousPause;
    }
    // A new OS boot starts a new continuous-offline window. This opaque
    // comparison is local only. It cannot clear a confirmed red condition.
    state.boot = Math.floor((Date.now() - os.uptime() * 1000) / 1000);
    const restarted = !(Number.isSafeInteger(previous?.boot) && Math.abs(state.boot - previous.boot) <= 5);
    const reconnect = !state.online || restarted;
    if (restarted || state.failedSince > now) {
        state.failedSince = null;
        state.failures = 0;
    }
    state.online = online;
    if (!online) {
        state.failedSince ??= now;
        state.nextAt = Math.max(state.pause, state.failedSince + day);
        return finish(state, now);
    }
    if (reconnect) state.nextAt = state.pause;
    if (now < state.pause || now < state.nextAt) {
        return finish(state, now);
    }

    const api = github({ repository, branch, now, fetch, cliId, anonymousPause: state.anonymousPause });
    const verified = await checkSources(api, state, now);
    if (verified) {
        const reference = state.scheduledAt ?? state.absentSince;
        state.checkedAt = now;
        state.failures = 0;
        state.failedSince = null;
        state.nextAt = Math.min(now + hour, state.stopped ? Infinity : reference + day + 1);
    } else {
        state.failedSince ??= now;
        state.failures = Math.min(8, state.failures + 1);
        state.nextAt = now + Math.min(hour, 60000 * 2 ** (state.failures - 1));
    }
    state.via = api.via;
    if (api.via === 'github-cli') state.cliPause = api.pause;
    else state.anonymousPause = api.pause;
    state.pause = api.pause;
    state.nextAt = Math.max(state.nextAt, state.pause);
    return finish(state, now);
}

async function checkSources(api, state, now) {
    try {
        await api.start();
    } catch {
        return false;
    }
    let verified = true;
    try {
        const sync = await api.workflow('sync', state.sync);
        state.sync = sync.issues;
        if (sync.scheduledAt !== null) {
            state.scheduledAt = sync.scheduledAt;
            state.absentSince = null;
        } else if (state.scheduledAt === null) {
            // A newly enabled fork with no history does not establish 24h
            // of inactivity until absence has actually been observed.
            state.absentSince ??= now;
        }
        const reference = state.scheduledAt ?? state.absentSince;
        state.stopped = now - reference > day;
    } catch {
        verified = false;
    }
    // A missing workflow need not hide a new conflict, or a release failure
    // clear a previously observed one. Each source owns only its own issues.
    // The client stops all requests immediately on a network or quota error.
    for (const [key, read] of [
        ['release', () => api.releases()],
        ['gate', async () => (await api.workflow('gate', state.gate)).issues],
        ['publish', async () => (await api.workflow('release', state.publish)).issues],
        ['pulls', () => api.pulls(state.pulls)]
    ]) {
        try {
            state[key] = await read();
        } catch {
            verified = false;
        }
    }
    return verified;
}

module.exports = { poll };
