'use strict';

for (const key of ['DEBUG', 'PWDEBUG', 'NODE_DEBUG', 'NODE_DEBUG_NATIVE', 'NODE_OPTIONS', 'NODE_V8_COVERAGE',
    'PLAYWRIGHT_TRACE_DIR', 'PW_TEST_DEBUG_TRACE', 'CHROME_LOG_FILE', 'SSLKEYLOGFILE']) delete process.env[key];

const os = require('node:os');
const { options, preflight, create, diskAudit, need, check, pin, Issue } = require('../session/safety.cjs');
const report = (event, data) => process.stdout.write(JSON.stringify({ event, ...data }) + '\n');

async function main(argv) {
    let input, lab, server, browser, failure;
    // Browser exceptions may contain DOM text or input arguments. Only use
    // fixed step names and the session controller's explicit classifications.
    const record = (error, step) => {
        const issue = error instanceof Issue ? error : new Issue(step, 'BLOCKED');
        report('ISSUE', { scenario: browser?.scenario, step: issue.step, status: issue.status });
        if (failure !== 'FAIL') failure = issue.status;
    };
    try {
        input = options(['quick', ...argv, '--portable']);
        need(process.versions.node.startsWith('24.'), 'node-24-required');
        preflight(input);
        lab = create(input);
        report('START', { device: input.device, platform: process.platform, os: os.release(), node: process.versions.node,
            sha256: pin, files: lab.files.size, wallMs: Date.now(), transport: 'in-memory-port', desktopTested: false });
        const { Chrome } = require('../session/chrome.cjs');
        const { scenario } = require('./scenario.cjs');
        server = await require('../../m1/browser.cjs').site();
        browser = new Chrome(input, lab, server, report);
        for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
            process.on(signal, () => { browser.interrupted = true; });
        }
        await scenario(browser);
        need(!browser.interrupted, 'interrupted');
    } catch (err) {
        record(err, browser?.step || 'prerequisites');
    } finally {
        try { await browser?.close(); } catch (err) { record(err, 'close-owned-browser'); }
        server?.close();
        if (lab) {
            try {
                check(!browser?.leaks, 'console-marker');
                if (process.platform === 'darwin') preflight(input);
            } catch (err) { record(err, 'final-host-and-console-check'); }
            try {
                need(!browser?.context && !browser?.child, 'browser-still-live');
                if (browser?.markers.length) report('DISK_EXTENSION_STORES', diskAudit(lab, browser.markers));
            } catch (err) { record(err, 'disk-scan'); }
            try {
                need(!browser?.context && !browser?.child, 'browser-still-live');
                lab.cleanup();
                report('CLEANUP', { removed: true });
            } catch (err) { record(err, 'cleanup'); }
        }
    }
    report('END', { device: input?.device, execution: failure || 'PASS', nativeHost: 'BLOCKED',
        desktop: 'BLOCKED', fileReopen: 'BLOCKED', twoWindows: 'BLOCKED', expiry: 'BLOCKED', milestone: 'BLOCKED' });
    process.exitCode = failure === 'FAIL' ? 1 : failure ? 2 : 0;
}

if (require.main === module) main(process.argv.slice(2)).catch(() => {
    report('ISSUE', { step: 'controller', status: 'BLOCKED' });
    process.exitCode = 2;
});
