'use strict';

// C-007/C-008 • Local M4 rehearsal, all public operations return Promises.
// const u = require('./m4/updater.cjs');
// const { stable, manifest } = await u.init(root, { profiles: [userDataDir],
//     repository: 'owner/fork', branch: 'master' });
// await u.trust(root, anchorPath, pinnedSha256);       // independent admin step
// await u.stage(root, bundleDirectory);                // immutable local receipt
// await u.tick(root);                                  // first install / exit / recovery
// const status = await u.status(root);                 // see README for fields
// await u.exchange(root, report);                      // Native Messaging only
// await u.verifyLoaded(root, context, page, equal);           // isolated Playwright fill check
// await u.watch(root, {signal});                       // or node m4/updater.cjs watch ROOT
// stable = ROOT/stable (directory), manifest = generated absolute file path.
// Copy manifest to userDataDir/NativeMessagingHosts/<name>.json in the isolated
// Chrome fixture. Use the SAME userDataDir (not Default/) and --load-extension=stable.
// Profile directories exist before init, are outside ROOT and stay fixed.
// No flags to fake safe exit, current version, browser readiness or desktop health.

const fs = require('node:fs');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const { check } = require('../m3/release/archive.cjs');
const { contains } = require('../m3/release/contract.cjs');
const { identity, directory, device, create, read, transaction } = require('./engine/store.cjs');
const { generate } = require('./engine/launcher.cjs');
const activity = require('./engine/activity.cjs');
const releases = require('./engine/releases.cjs');
const transition = require('./engine/switch.cjs');
const feed = require('./engine/download.cjs');
const health = require('./engine/health.cjs');
const { report: normalize } = require('./host.cjs');

async function init(location, { profiles, repository = null, branch = 'master', repositoryId = null,
    witnessKey = null, source = null } = {}) {
    check(Array.isArray(profiles) && profiles.length && profiles.length <= 64 &&
        (repository === null || typeof repository === 'string' &&
            /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/(?!\.{1,2}$)[\w.-]{1,100}$/.test(repository)) &&
        (repositoryId === null || repository && /^[1-9]\d*$/.test(repositoryId) &&
            Number.isSafeInteger(Number(repositoryId))) &&
        typeof branch === 'string' && branch.length <= 255 && !branch.includes('..') &&
        branch.split('/').every(value => /^[\w.-]+$/.test(value) && value !== '.'), 'settings');
    feed.source(source);
    if (witnessKey !== null) require('./engine/witness.cjs').publicKey(witnessKey);
    const enrolled = profiles.map(file => {
        const path = directory(file);
        return { path, identity: identity(fs.statSync(path)) };
    });
    const root = device(location, true);
    check(enrolled.every(p => !contains(root, p.path) && !contains(p.path, root)) &&
        new Set(enrolled.map(p => p.identity)).size === enrolled.length, 'profiles');
    const manifest = generate(root);
    const state = {
        schema: 1, root, identity: identity(fs.statSync(root)), profiles: enrolled, repository, branch,
        repositoryId: repositoryId === null ? null : String(repositoryId), witnessKey, source,
        pins: {}, canonicalDigest: null, floor: 0, highest: null, current: null, pending: null, approval: null,
        verified: [], quarantined: [], rollback: null, intent: null, generation: null, ticket: null,
        confirmed: false, recovery: false, repair: false, unknown: false, installError: false,
        runs: [], guests: [], rollbacks: 0, switches: 0, installedAt: null, verifiedAt: null, lastFailure: null,
        observer: null, polling: null
    };
    create(root, state);
    return { stable: transition.stable(state), manifest };
}

async function status(root) {
    return transaction(root, health.summary, true);
}

async function trust(root, anchor, digest) {
    return transaction(root, state => releases.trust(state, anchor, digest));
}

async function stage(root, directory) {
    const result = transaction(root, state => {
        try {
            transition.collect(state);
            releases.receive(state, directory);
        } catch {
            state.installError = true;
            health.instructions(state);
            return null;
        }
        health.instructions(state);
        return health.summary(state);
    });
    check(result, 'release-rejected');
    return result;
}

async function download(root, serial) {
    try {
        const base = transaction(root, state => {
            check(state.pins[serial] && serial > state.floor && !state.pending && !state.intent && !state.rollback,
                'untrusted');
            return state.source;
        }, true);
        return await feed.fetchBundle(base, serial, dir => stage(root, dir));
    } catch {
        transaction(root, state => {
            state.installError = true;
            health.instructions(state);
        });
        throw Error('download-rejected');
    }
}

async function approve(root, key) {
    return transaction(root, state => {
        releases.approve(state, key);
        return health.summary(state);
    });
}

// Keep a slow process enumeration (especially Windows CIM) out of the
// SQLite write lock. Never apply it to a different generation or supersede a
// more recent health observation. The actual rename does a fresh locked scan.
function inspect(root, action) {
    const previous = transaction(root, state => state, true);
    const snapshot = activity.scan(previous);
    return transaction(root, state => {
        if (state.generation !== previous.generation || state.intent?.id !== previous.intent?.id ||
            JSON.stringify(state.runs) !== JSON.stringify(previous.runs) ||
            JSON.stringify(state.guests) !== JSON.stringify(previous.guests)) {
            return action(state, activity.scan(state));
        }
        return action(state, snapshot);
    });
}

async function tick(root) {
    if (inspect(root, transition.prepare)) transaction(root, transition.apply);
    return status(root);
}

async function exchange(root, value) {
    const report = normalize(value);
    // No permission value is persisted, cached between calls or spent at a
    // later time. Even an affirmative answer cannot replace a live directory.
    if (report.type === 'permission') return transaction(root, health.view, true);
    return inspect(root, (state, snapshot) => {
        if (!state.intent) health.observe(state, snapshot, report);
        health.instructions(state);
        return health.view(state);
    });
}

function connected() {
    try {
        return Object.values(os.networkInterfaces()).some(list => list?.some(a => !a.internal));
    } catch { return false; }
}

// This opt-in affects public metadata only. It never supplies or changes
// an issuer, a release pin, a download source or an installation permission.
async function githubCli(root, value) {
    const id = value === 'off' ? null : Number(value);
    check(id === null || (Number.isSafeInteger(id) && id > 0 && String(id) === value), 'github-cli-id');
    return transaction(root, state => {
        check(!state.polling || state.polling.until <= Date.now(), 'poll-in-progress');
        check(id === null || (state.repository && (!state.repositoryId || state.repositoryId === value)),
            'github-cli-repository');
        state.observerCliId = id;
        return { githubCli: id !== null };
    });
}

async function observe(root, { online = connected(), fetch = globalThis.fetch, startup = false } = {}) {
    const now = Date.now(), id = randomUUID();
    const config = transaction(root, state => {
        if (!state.repository || state.polling && state.polling.until > now && state.polling.until <= now + 180000) {
            return null;
        }
        state.polling = { id, until: now + 180000 };
        return { repository: state.repository, branch: state.branch, previous: state.observer,
            cliId: state.observerCliId ?? null };
    });
    if (!config) return status(root);
    const { repository, branch, previous, cliId } = config;
    // Restarting a healthy monitor requests an immediate independent check.
    // A process restart cannot defeat an outstanding retry/rate-limit delay.
    if (startup && previous && !previous.failures) previous.nextAt = 0;
    let result;
    try {
        result = await require('./observer.cjs').poll(previous, { repository, branch, now, online, fetch, cliId });
    } finally {
        transaction(root, state => {
            if (state.polling?.id !== id) return;
            if (result) state.observer = result;
            state.polling = null;
        });
    }
    return status(root);
}

async function watch(root, { signal } = {}) {
    const network = transaction(root, state => !!state.repository, true);
    let previous, due = 0, request;
    while (!signal?.aborted) {
        const online = network && connected();
        if (network && !request && (previous !== online || Date.now() >= due)) {
            request = observe(root, { online, startup: previous === undefined })
                .catch(() => {}).finally(() => { request = null; });
            previous = online;
            due = Date.now() + 15000;
        }
        try {
            await tick(root);
        } catch {
            // Preserve the committed intent (even a rename denied by Windows
            // while a file is still open can be retried on a later tick).
            transaction(root, state => {
                state.installError = true;
                health.instructions(state);
            });
        }
        const delay = transaction(root, state => health.delay(state, activity.steady()), true);
        try {
            await sleep(delay, undefined, { signal });
        } catch (error) {
            if (!signal?.aborted) throw error;
        }
    }
    await request;
}

async function challenge(root) {
    return transaction(root, state => require('./engine/witness.cjs').challenge(state));
}

async function attest(root, file) {
    const bytes = read(file, 4096);
    return transaction(root, state => require('./engine/witness.cjs').attest(state, bytes));
}

// The isolated browser harness supplies the equality predicate. The daemon
// and native host never import Playwright and have no access to its page.
async function verifyLoaded(root, context, page, equal) {
    return require('./tests/updater-lab.cjs').verifyLoaded(root, context, page, equal);
}

module.exports = { init, trust, stage, download, approve, tick, status, exchange, watch, observe, githubCli,
    challenge, attest, verifyLoaded };

async function main([command, root, ...args]) {
    const arity = { init: 1, trust: 2, stage: 1, download: 1, approve: 1, tick: 0, status: 0,
        watch: 0, observe: 0, 'github-cli': 1, challenge: 0, attest: 1 };
    check(Object.hasOwn(arity, command) && root && args.length === arity[command], 'usage');
    if (command === 'init') return init(root, JSON.parse(read(args[0])));
    if (command === 'github-cli') return githubCli(root, args[0]);
    if (command === 'download') {
        check(/^[1-9]\d*$/.test(args[0]), 'serial');
        return download(root, Number(args[0]));
    }
    if (command === 'watch') {
        const controller = new AbortController();
        for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => controller.abort());
        return watch(root, { signal: controller.signal });
    }
    return module.exports[command](root, ...args);
}

if (require.main === module) {
    main(process.argv.slice(2)).then(result => {
        if (result) process.stdout.write(JSON.stringify(result) + '\n');
    }, () => {
        console.error('M4 operation refused. Check the private device, trusted inputs and local recovery instructions.');
        process.exitCode = 1;
    });
}
