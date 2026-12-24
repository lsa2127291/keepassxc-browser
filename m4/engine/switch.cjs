'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { check } = require('../../m3/release/archive.cjs');
const { canonical } = require('../../m3/release/worker.cjs');
const activity = require('./activity.cjs');
const health = require('./health.cjs');
const releases = require('./releases.cjs');
const { directory, exists, syncDir } = require('./store.cjs');

const stable = state => path.join(state.root, 'stable');
const folder = (state, category, id) => path.join(state.root, category + '-' + id);
const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const scratch = new RegExp('^(?:next|retired|receiving)-(' + uuid + ')$');

// Called only under the writer lock. Files held by committed state survive
// cleanup. An interrupted stage or an already committed swap has no live
// reference to its temporary directory. Never follow links during cleanup.
function collect(state) {
    const keep = new Set([state.current, state.pending?.item, ...state.verified].filter(Boolean).map(i => i.serial));
    for (const name of fs.readdirSync(state.root)) {
        const tmp = scratch.exec(name), object = /^(release|anchor)-([1-9]\d*)(\.json)?$/.exec(name);
        const file = path.join(state.root, name);
        if (tmp && state.intent?.id !== tmp[1] || object && !keep.has(+object[2]) &&
            (object[1] === 'release' && !object[3] || object[1] === 'anchor' && object[3] && +object[2] <= state.floor)) {
            if (object?.[1] === 'anchor') delete state.pins[object[2]];
            fs.rmSync(file, { recursive: true, force: true });
        }
    }
}

function reject(state) {
    state.installError = true;
    state.intent = null;
    if (state.rollback) {
        // An unavailable backup is never used. Try the second independently
        // verified backup on the next tick if one exists.
        state.verified = state.verified.filter(item => item.serial !== state.rollback.serial);
        state.rollback = state.verified[0] || null;
    } else {
        state.pending = state.approval = null;
    }
}

function prepare(state, snapshot) {
    if (state.intent) return true;
    collect(state);
    health.observe(state, snapshot);
    health.instructions(state);
    if (snapshot.busy || !state.rollback && (!state.pending || state.pending.reviewKey !== state.approval ||
        state.current && !state.confirmed && !state.quarantined.some(q => q.serial === state.current.serial))) {
        return false;
    }
    let next;
    try {
        next = releases.candidate(state);
    } catch {
        reject(state);
        health.instructions(state);
        return false;
    }
    const id = randomUUID();
    releases.expand(folder(state, 'next', id), next.files);
    // Even after rollback and eviction of both older backups this pathname
    // cannot become the identity of different cached JavaScript.
    if (next.item.worker === canonical) state.canonicalDigest = next.item.scripts;
    state.intent = { id, rollback: !!state.rollback, serial: next.item.serial };
    return true;
}

function finalize(state, target) {
    const restoring = state.intent.rollback;
    state.current = target;
    state.floor = Math.max(target.serial, state.floor);
    if (!restoring) state.highest = target.version;
    state.generation = state.intent.id;
    state.intent = state.pending = state.approval = state.rollback = state.ticket = null;
    state.confirmed = state.repair = state.installError = false;
    state.recovery = restoring;
    state.installedAt = Date.now();
    state.verifiedAt = null;
    state.runs = [];
    state.switches++;
    if (restoring) state.rollbacks++;
    health.instructions(state);
}

function undoUncommitted(state, retired, target, next) {
    // If either the cached release or staging bytes changed, preserve a
    // previously working directory. Do not displace a live Chrome session.
    if (exists(retired)) {
        if (activity.scan(state).busy) return;
        check(state.current && directory(retired) === retired, 'interrupted');
        releases.checkTree(retired, releases.existing(state, state.current).files);
        if (exists(target)) {
            check(!exists(next), 'ambiguous');
            fs.renameSync(target, next);
        }
        fs.renameSync(retired, target);
        syncDir(state.root);
    } else if (!state.current && exists(target)) {
        if (activity.scan(state).busy) return;
        check(!exists(next), 'ambiguous');
        fs.renameSync(target, next);
        syncDir(state.root);
    }
    reject(state);
    health.instructions(state);
}

// On recovery, the two names and the durable intent distinguish each crash
// boundary. The signed release and actual directory must agree on every file.
function apply(state) {
    const intent = state.intent;
    if (!intent) return;
    check(new RegExp('^' + uuid + '$').test(intent.id), 'intent');
    const next = folder(state, 'next', intent.id);
    const retired = folder(state, 'retired', intent.id);
    const target = stable(state);
    const moved = exists(retired);
    const installed = !exists(next) && exists(target) && (!state.current || moved);
    let release;
    try {
        check(intent.rollback === !!state.rollback && (state.rollback || state.pending.reviewKey === state.approval),
            'authorization');
        release = releases.candidate(state);
        check(intent.serial === release.item.serial, 'intent-changed');
        releases.checkTree(installed ? target : next, release.files);
        if (state.current && !intent.rollback) {
            releases.checkTree(moved ? retired : target, releases.existing(state, state.current).files);
        }
    } catch {
        undoUncommitted(state, retired, target, next);
        return;
    }
    if (!installed) {
        check(exists(target) === (!!state.current && !moved), 'ambiguous');
        // Fresh OS observation AFTER verification and immediately before
        // renaming. Never consume an earlier permission, timer or user flag.
        const snapshot = activity.scan(state);
        if (snapshot.busy) {
            if (!moved) {
                state.intent = null;
                health.observe(state, snapshot);
            }
            return;
        }
        if (state.current && !moved) {
            fs.renameSync(target, retired);
            syncDir(state.root);
        }
        fs.renameSync(next, target);
        syncDir(state.root);
    }
    finalize(state, release.item);
}

module.exports = { prepare, apply, stable, collect };
