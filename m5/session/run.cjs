'use strict';

// Any driver error can embed evaluated source or a submitted value. Never
// forward Playwright debug output, exception text, or application logs.
for (const key of ['DEBUG', 'PWDEBUG', 'NODE_DEBUG', 'NODE_DEBUG_NATIVE', 'NODE_V8_COVERAGE', 'NODE_OPTIONS',
    'PLAYWRIGHT_TRACE_DIR', 'PW_TEST_DEBUG_TRACE', 'CHROME_LOG_FILE', 'SSLKEYLOGFILE']) delete process.env[key];
const os = require('node:os');
const { options, create, preflight, diskAudit, pin, need, Issue } = require('./safety.cjs');

const report = (event, fields) => process.stdout.write(JSON.stringify({ event, ...fields }) + '\n');

async function main(argv) {
    let input, lab, browser, server, failure;
    const record = (err, step) => {
        const issue = err instanceof Issue ? err : new Issue(step, 'BLOCKED');
        if (!failure || issue.status === 'FAIL') failure = issue.status;
        report('ISSUE', { step: issue.step, status: issue.status });
    };
    try {
        input = options(argv);
        need(process.versions.node.startsWith('24.'), 'node-24-required');
        preflight(input);
        lab = create(input);
        report('START', { mode: input.mode, device: input.device, platform: process.platform, os: os.release(),
            node: process.versions.node, sha256: pin, files: lab.files.size, wallMs: Date.now() });
        const { Chrome } = require('./chrome.cjs');
        const { scenario } = require('./scenario.cjs');
        server = await require('../../m1/browser.cjs').site();
        browser = new Chrome(input, lab, server, report);
        for (const signal of ['SIGINT', 'SIGHUP', 'SIGTERM']) {
            process.on(signal, () => { browser.interrupted = true; });
        }
        await scenario(browser);
        need(!browser.interrupted, 'interrupted');
        need(!browser.denied, 'notification-api-denied');
    } catch (err) {
        record(err, browser?.step || 'prerequisites');
    } finally {
        try { await browser?.close(); } catch (err) { record(err, 'close-owned-browser'); }
        try { await browser?.peer?.close(); } catch (err) { record(err, 'close-owned-mock'); }
        server?.close();
        if (browser?.markers.length && !browser.context && !browser.child) {
            try { report('DISK_EXTENSION_STORES', diskAudit(lab, browser.markers)); }
            catch (err) { record(err, 'disk-scan'); }
        }
        if (lab) {
            try {
                need(!browser?.context && !browser?.child, 'browser-still-live');
                lab.cleanup();
                report('CLEANUP', { removed: true });
            } catch (err) { record(err, 'cleanup'); }
        }
    }
    report('END', { execution: failure || 'PASS', mode: input?.mode, device: input?.device,
        realTiming: browser?.start && input?.mode !== 'quick' ? failure || 'PASS' : 'BLOCKED',
        extensionExpiry: browser?.start && input?.mode === 'realtime' ? failure || 'PASS' : 'BLOCKED',
        systemDisplay: 'BLOCKED', notificationClick: 'BLOCKED', sleep: 'BLOCKED', lockScreen: 'BLOCKED',
        desktop: 'BLOCKED', milestone: 'BLOCKED' });
    process.exitCode = failure === 'FAIL' ? 1 : failure ? 2 : 0;
}
if (require.main === module) {
    main(process.argv.slice(2)).catch(() => {
        report('ISSUE', { status: 'BLOCKED', step: 'controller' });
        process.exitCode = 2;
    });
}
