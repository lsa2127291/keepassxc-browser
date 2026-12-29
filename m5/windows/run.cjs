'use strict';

// Prevent child-process, browser and Playwright diagnostics from including
// credentials. Caller must also start Node without preloaded tracing tools.
for (const name of ['DEBUG', 'PWDEBUG', 'NODE_DEBUG', 'NODE_OPTIONS', 'NODE_DEBUG_NATIVE',
    'NODE_V8_COVERAGE', 'PLAYWRIGHT_TRACE_DIR', 'PW_TEST_DEBUG_TRACE', 'CHROME_LOG_FILE', 'SSLKEYLOGFILE']) {
    delete process.env[name];
}

const os = require('node:os');
const { options, createRun, emit, need, safeError, check, bind } = require('./kit.cjs');
const { releases, officialRelease, copyOfficial } = require('./artifacts.cjs');

async function device(run, release) {
    const u = require('../../m4/updater.cjs');
    const { stage, matches, installed } = require('../../m4/integration/device.cjs');
    run.at('init-device');
    const { stable, manifest } = await u.init(run.root, { profiles: [run.profile] });
    Object.assign(run, { stable, manifest });
    run.owned.push(bind(run.root, true), bind(manifest));
    run.at('first-stage-' + release.name);
    await stage(run.root, release);
    run.at('first-install-' + release.name);
    const first = await u.tick(run.root);
    need(!first.unknown && first.current, 'unknown-occupancy');
    check(first.phase === 'awaiting-load' && first.switches === 1 && !first.ready && !first.verifiedAt &&
        matches(first.current, release), 'incorrect-first-install');
    installed(stable, release);
    emit('device', { signedVersion: release.version, byteMatch: true, switches: 1, verified: false });
}

async function browserRun(run, release) {
    const { configuration, exerciseSessions, officialTransition } = require('./forms.cjs');
    const browser = run.browser;
    await browser.open();
    if (run.official) await officialTransition(browser, run.official, false);
    await browser.install(release);
    await browser.permissions();
    if (!run.official) {
        // The incognito grant restarts the worker and leaves the first-run
        // page attached to its old generation. Finish that process before
        // touching settings. Reopen the same profile without reinstalling.
        await browser.only(release);
        await browser.close();
        await browser.open();
    }
    await browser.loaded(release);
    if (!run.official) {
        run.at('post-grant-readback');
        const grants = await browser.eval(async () => ({
            pinned: (await chrome.action.getUserSettings()).isOnToolbar === true,
            incognito: await new Promise(done => chrome.extension.isAllowedIncognitoAccess(done)),
            notificationPermission: await chrome.permissions.contains({ permissions: ['notifications'] }),
            notificationLevel: await chrome.notifications.getPermissionLevel()
        }));
        check(grants.pinned && grants.incognito && grants.notificationPermission &&
            ['granted', 'denied'].includes(grants.notificationLevel), 'post-grant-permissions');
        await browser.assertEmpty(release);
        emit('post-grant-readback', { ...grants, emptySession: true, settingsInitialized: false });
    }
    await configuration(browser, release, true);
    await browser.close();
    await browser.open();
    await browser.loaded(release);
    await configuration(browser, release);
    await browser.assertEmpty(release);
    await exerciseSessions(browser, release);
    if (run.official) {
        await browser.switchEnabled(release, false);
        await officialTransition(browser, run.official, true);
    }
    await browser.close();
    emit('browser-only', { realChrome: true, registryWrites: 0, desktopTested: false,
        officialUi: !!run.official, officialConnection: 'BLOCKED' });
}

async function main(args) {
    let input, run, failure, step = 'arguments';
    const record = (err, point) => {
        const issue = safeError(err, point);
        emit('issue', issue);
        if (!failure || issue.outcome === 'FAIL') failure = issue;
    };
    try {
        input = options(args);
        need(process.versions.node.startsWith('24.'), 'node-24-required');
        emit('start', { device: input.device, mode: input.mode, node: process.versions.node, platform: os.platform(),
            system: os.release(), isolatedOnly: true });
        let packages, upstream;
        if (input.mode !== 'preflight') {
            step = 'signed-packages';
            packages = releases(input);
        }
        if (input.official) {
            step = 'official-package';
            upstream = officialRelease(input);
            emit('official-identity', { originalId: true, digestPinned: true, version: upstream.version });
        }
        if (input.mode !== 'verify') {
            need(process.platform === 'win32' && process.arch === 'x64', 'windows-x64-required');
            step = 'temporary-directory';
            run = createRun(input);
            emit('scratch', { runId: run.runId, fresh: true });
            for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) {
                process.on(signal, () => { run.interrupted = true; });
            }
            require('./windows.cjs').preflight(run);
            if (input.probeOnly) {
                run.desktop = new (require('./desktop.cjs').Desktop)(run);
                for (const bin of [run.bin, input.upgrade].filter(Boolean)) {
                    await run.desktop.start(bin);
                    await run.desktop.close();
                }
                emit('desktop-probe-only', { opened: input.upgrade ? 2 : 1, registryWrites: 0,
                    browserLaunched: false, associationTested: false });
            } else if (packages) {
                run.releases = packages;
                run.official = upstream;
                if (upstream) {
                    run.officialDir = copyOfficial(run, upstream);
                    run.owned.push(bind(run.officialDir, true));
                }
                const desktop = input.mode === 'desktop';
                const initial = desktop ? packages.seed : packages.candidate;
                await device(run, initial);
                run.at('isolated-site');
                run.site = await require('../../m1/browser.cjs').site();
                run.browser = new (require('./chrome.cjs').Chrome)(run);
                if (desktop) await require('./journey.cjs').journey(run);
                else await browserRun(run, initial);
            }
            run.alive();
        }
    } catch (err) { record(err, run?.step || step); }
    finally {
        if (run) {
            for (const [name, close] of [
                ['browser-close', () => run.browser?.close()],
                ['watch-stop', () => run.stopWatch?.()],
                ['hosts-release', () => run.release?.()],
                ['desktop-close', () => run.desktop?.close()],
                ['site-close', () => run.site?.close()],
                ['registry-audit', () => run.audit?.()],
                ['privacy-scan', () => require('./privacy.cjs').audit(run)],
                ['scratch-cleanup', () => run.remove()]
            ]) {
                try { await close(); }
                catch (err) { record(err, name); }
            }
            // A lost session or changed ownership can forbid normal UI close.
            // Keep the private directory and surface the blocker immediately.
            if (run.live.has('desktop')) {
                run.desktop?.child?.unref();
                record(null, 'desktop-cleanup-unconfirmed');
                emit('desktop-cleanup-blocked', { runId: run.runId, retained: true, forcedTermination: false });
            }
            emit('cleanup', { removed: !require('node:fs').existsSync(run.dir), remainingResources: run.live.size });
        }
    }
    emit('end', { mode: input?.mode, probeOnly: !!input?.probeOnly, outcome: failure?.outcome || 'PASS', point: failure?.point,
        milestone: 'BLOCKED', productionInstallation: false });
    process.exitCode = failure ? failure.outcome === 'FAIL' ? 1 : 2 : 0;
}
if (require.main === module) {
    process.stderr.write = () => true;
    main(process.argv.slice(2)).catch(() => {
        emit('end', { outcome: 'BLOCKED', milestone: 'BLOCKED', point: 'controller' });
        process.exitCode = 2;
    });
}
