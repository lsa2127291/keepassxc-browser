'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { emit, mark, check } = require('./common.cjs');

const restartMode = '--run-isolated-macos-with-desktop-restart';
const liveModes = ['--run-isolated-macos', restartMode];

function parse(args) {
    const [mode, build, fixtures, crx, former, current] = args;
    if (!['--offline-check', '--preflight', ...liveModes].includes(mode) || args.length !== 6 ||
        !args.slice(1).every(file => path.isAbsolute(file) && !/[\0\r\n]/.test(file))) return null;
    return { mode, build, fixtures, crx, former, current };
}

function safePosition(error, d) {
    const files = ['run', 'desktop', 'browser', 'credentials', 'update', 'materials', 'proxy-guard'];
    const source = d?.sourceLine(error);
    if (source) return { module: 8, line: source };
    for (const frame of (error?.stack || '').split('\n').slice(1)) {
        for (const [index, file] of files.entries()) {
            const pos = frame.split(path.join(__dirname, file + '.cjs') + ':')[1]?.split(':')[0];
            if (/^\d{1,6}$/.test(pos)) return { module: index + 1, line: Number(pos) };
        }
    }
    return { module: 0, line: 0 };
}

function sanitize(run) {
    process.umask(0o077);
    for (const key of Object.keys(process.env)) {
        if (/^(?:PW_|PWDEBUG|PLAYWRIGHT_|DEBUG|NODE_DEBUG|NODE_OPTIONS|NODE_V8_COVERAGE|NODE_REDIRECT_WARNINGS|SSLKEYLOGFILE|CHROME_|ELECTRON_|DYLD_|SELENIUM_|V8_)/.test(key)) {
            delete process.env[key];
        }
    }
    process.env.NODE_NO_WARNINGS = '1';
    const cancel = () => { run.cancelled = true; run.d?.cancel(); };
    for (const event of ['SIGINT', 'SIGTERM', 'SIGHUP', 'unhandledRejection']) process.on(event, cancel);
}

function scan(root, samples) {
    const tokens = samples.flatMap(input => [Buffer.from(input), Buffer.from(input, 'utf16le')]);
    let count = 0, hits = 0;
    function inspect(dir) {
        for (const file of fs.readdirSync(dir, { withFileTypes: true })) {
            const target = path.join(dir, file.name);
            if (file.isDirectory()) { inspect(target); continue; }
            check(file.isFile(), 'unexpected-object');
            const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
            const chunk = Buffer.alloc(1024 * 1024 + 128);
            try {
                const meta = fs.fstatSync(fd);
                check(meta.isFile() && meta.uid === process.getuid() && meta.nlink === 1, 'unsafe-file');
                ++count;
                let overlap = 0;
                for (;;) {
                    const size = fs.readSync(fd, chunk, overlap, chunk.length - overlap, null);
                    if (!size) break;
                    const view = chunk.subarray(0, size + overlap);
                    if (tokens.some(token => view.includes(token))) { ++hits; break; }
                    overlap = Math.min(128, view.length);
                    view.copy(chunk, 0, view.length - overlap);
                }
            } finally { chunk.fill(0); fs.closeSync(fd); }
        }
    }
    try {
        check(tokens.length && tokens.every(t => t.length > 16 && t.length <= 128) &&
            fs.realpathSync.native(root) === root, 'privacy-input');
        inspect(root);
        return { count, hits };
    } finally { for (const token of tokens) token.fill(0); }
}

async function upgradeDesktop(run, desktop, c, credentials) {
    check(liveModes.includes(run.mode), 'desktop-mode');
    const { d, releases: { seed } } = run;
    const closeAndReopenDatabase = async () => {
        await c.close(run);
        await d.stopDesktop(run);
        await run.readDatabase(false);
    };
    const verifySeed = async () => {
        await c.open(run, seed);
        return credentials.custom(run, seed, { certify: true });
    };

    if (run.mode === restartMode) {
        mark(run, 'CHECK_RESTART_BASELINE');
        const { child: original, desktop: former, appId, primary } = run;
        const version = former.version, uuid = run.entry?.uuid, rootUuid = primary?.rootUuid;
        check(former === run.apps[0] && version === '2.7.12' && original?.pid > 1 &&
            appId && uuid && rootUuid, 'restart-baseline');
        const closeFormer = async () => {
            const { child } = run;
            await closeAndReopenDatabase();
            mark(run, 'VERIFY_RESTART_EXIT');
            check(child?.exitCode === 0 && child.signalCode === null && !child.killed &&
                !run.child && !run.socketId && !run.lockId && !run.abnormalExit && !run.dialogFailure, 'restart-exit');
            check(run.primary === primary && primary.rootUuid === rootUuid && run.entry?.uuid === uuid, 'restart-database');
        };
        run.emit('DESKTOP_RESTART_BEGIN', { version });
        await closeFormer();
        // stopDesktop proves death and retires only this child's endpoints.
        // A fresh owner/peer check must run before Chrome can authorize a proxy.
        mark(run, 'RESTART_PRIVATE_DESKTOP');
        await desktop.start(run);
        mark(run, 'VERIFY_RESTARTED_DESKTOP');
        check(run.desktop === former && run.desktop.version === version && run.appId === appId &&
            run.child?.pid > 1 && run.child !== original && run.child.pid !== original.pid &&
            run.socketId && run.lockId, 'restart-instance');
        const worker = await verifySeed();
        mark(run, 'VERIFY_RESTARTED_ENTRY');
        const before = await credentials.counters(worker);
        const copy = await d.proxyCheck(run, run.expected, uuid);
        const after = await credentials.counters(worker);
        run.checkPeer();
        check(copy.match && copy.count === 1 && after.reads > before.reads &&
            after.writes === 0 && after.associations === 0, 'restart-proxy');
        await closeFormer();
        run.emit('DESKTOP_SAME_VERSION_RESTART', { version, normalExit: true, newProcess: true,
            originalBinding: true, originalUuid: true, freshFill: true, proxyEntries: copy.count,
            newPairings: after.associations, writes: after.writes });
    } else {
        await closeAndReopenDatabase();
    }

    mark(run, 'UPGRADE_PRIVATE_DESKTOP');
    desktop.installDesktop(run, 1);
    await desktop.start(run);
    await verifySeed();
    run.emit('DESKTOP_UPGRADE', { version: run.desktop.version, originalBinding: true, originalUuid: true, freshFill: true });
}

async function scenario(run, desktop, c, update, credentials) {
    const { d, releases: { seed, candidate, fault } } = run;
    mark(run, 'EXCLUSIVE_RESERVATION');
    d.swift(run, 'preflight');
    d.reserve(run);
    d.idle(run);
    run.server = run.lab.server = await d.startServer();
    mark(run, 'COPY_FORMER_DESKTOP');
    desktop.installDesktop(run, 0);
    await update.init(run);
    c.registerLive(run);
    await update.seed(run);
    mark(run, 'CREATE_PRIVATE_DATABASE');
    d.idle(run);
    run.primary = d.database(run, 'Primary');
    await desktop.start(run);
    credentials.live(run);
    await c.open(run);
    await c.install(run, run.official);
    await credentials.official(run, true);
    // Chrome 159 can drop a pipe-installed, immediately disabled extension.
    // A real management-page reload keeps it enrolled. Never reinstall on loss.
    await c.reload(run, run.official);
    await c.toggle(run, run.official, false);
    update.watch(run);
    await c.install(run, seed);
    await credentials.custom(run, seed, { first: true, certify: true, privateWindow: true });
    await upgradeDesktop(run, desktop, c, credentials);

    await update.upgrade(run, seed, candidate, 2);
    await c.open(run, candidate);
    const beforeReload = await credentials.custom(run, candidate, { certify: true, privateWindow: true });
    await credentials.markers(run, beforeReload, 'RELOAD');
    await c.reload(run, candidate);
    const beforeExit = await credentials.custom(run, candidate);
    emit('RELOAD_CLEAN', { priorRegular: 1, priorIncognito: 1, remaining: 0 });
    await credentials.markers(run, beforeExit, 'EXIT');
    await c.close(run);
    await c.open(run, candidate);
    await credentials.custom(run, candidate, { certify: true });
    emit('RESTART_CLEAN', { priorRegular: 1, priorIncognito: 1, remaining: 0 });

    await update.upgrade(run, candidate, fault, 3);
    await update.rollback(run);
    await c.open(run, candidate);
    await credentials.custom(run, candidate, { recovery: true, certify: true, privateWindow: true });
    await update.replay(run);
    await update.stop(run);
    await c.open(run, candidate);
    await c.toggle(run, candidate, false);
    await c.toggle(run, run.official, true);
    await credentials.official(run, false);
    check(run.bindings.size === 2 && run.settings.size === 2 && run.watchStopped, 'restoration');
    await c.close(run);
    await d.stopDesktop(run);
    await run.readDatabase(false);
    d.idle(run);
    c.assertHosts(run);
    update.attestRuntime(run);
    mark(run, 'PRIVACY');
    const samples = [...run.samples, run.primary.key];
    const device = scan(run.device, samples), profile = scan(run.lab.profile, samples);
    const control = Buffer.from(samples[0]);
    const positive = Buffer.from('control-' + samples[0]).includes(control);
    emit('PRIVATE_STORAGE_SCAN', { deviceFiles: device.count, profileFiles: profile.count,
        deviceHits: device.hits, profileHits: profile.hits, consoleHits: run.leaks, positive });
    check(positive && !run.leaks && !device.hits && !profile.hits && profile.count && device.count, 'leak');
    emit('FINAL_DATABASE_REOPEN', { entries: 1, uuidMatch: true, verifiedFields: true, associations: 2,
        browserLaunches: run.pids.size, manualRollbackReload: !!run.manual });
}

async function main(args) {
    const input = parse(args);
    if (!input || process.platform !== 'darwin' || process.getuid() === 0 || process.getuid() !== process.geteuid() ||
        process.versions.node.split('.')[0] !== '24' || process.execArgv.some(v => v !== '--no-warnings')) {
        emit('DEFAULT_DENY', { started: false });
        process.exitCode = 2;
        return;
    }
    const run = { mode: input.mode, samples: [], bindings: new Map(), settings: new Map(), emit };
    sanitize(run);
    const desktop = require('./desktop.cjs');
    process.env.PATH = desktop.toolpath;
    const c = require('./browser.cjs'), update = require('./update.cjs');
    const credentials = require('./credentials.cjs'), material = require('./materials.cjs');
    const live = liveModes.includes(input.mode);
    let completed = false, clean = false;
    try {
        mark(run, 'VERIFY_SIGNED_MATERIALS');
        run.releases = material.releases(input.fixtures, input.build);
        run.official = material.official(input.crx);
        emit('MATERIALS_VERIFIED', { signedArchives: 3, officialSignatures: 2, officialId: true,
            restoredPublicKey: true, pinnedZip: true, version: run.releases.candidate.version,
            filesEqual: run.releases.candidate.files.size, rebuiltZipIdentical: run.releases.sameArchive });
        mark(run, 'VERIFY_TWO_APPLICATIONS');
        run.apps = desktop.inputs(input.former, input.current);
        c.binary();
        emit('APPLICATION_SIGNATURES', { signedBundles: 2, chromeForTesting: true });
        if (input.mode !== '--offline-check') {
            mark(run, 'SESSION_AND_AX');
            desktop.prepare(run);
            c.create(run);
            await c.open(run);
            await c.only(run, null);
            await c.close(run);
            const exclusiveNow = desktop.exclusive(run);
            emit('PREFLIGHT', { unlocked: true, axTrusted: true, exclusiveNow, desktopStarted: false });
            if (live) {
                mark(run, 'REQUIRE_EXCLUSIVE_SESSION');
                check(exclusiveNow, 'occupied');
                await scenario(run, desktop, c, update, credentials);
            }
        }
        completed = !run.cancelled;
    } catch (error) {
        emit(run.d?.stage() || run.stage || 'STARTUP', { ok: false, interrupted: !!run.cancelled,
            ...safePosition(error, run.d), swiftCode: error?.swiftCode ?? 0 });
    } finally {
        run.cleaning = true;
        clean = await desktop.cleanup(run, () => c.close(run), () => update.stop(run));
        emit('CLEANUP', { clean, recoveryRequired: !clean, line: run.cleanupLine ?? 0, swiftCode: run.cleanupSwift ?? 0 });
    }
    const passed = completed && clean && !run.cancelled;
    emit(live ? 'RESULT_MAC_M5_INSTALLATION' : input.mode === '--offline-check' ? 'OFFLINE_CHECK' : 'PREFLIGHT_CHECK',
        { passed, desktopExercise: live && completed, productionInstall: false });
    if (!passed) process.exitCode = 1;
}

module.exports = { parse, safePosition, scan, upgradeDesktop };
if (require.main === module) {
    main(process.argv.slice(2)).catch(() => {
        emit('INCOMPLETE', { passed: false, recoveryRequired: true });
        process.exitCode = 1;
    });
}
