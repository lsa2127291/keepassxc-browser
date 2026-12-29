'use strict';

// Isolated Playwright acceptance only. This module never runs from the daemon,
// CLI or native host. The synthetic peer keeps the expected values in a
// closure, compares in the browser and returns just a boolean. A negative
// control rejects callbacks which simply return true or accept nonempty data.
const { randomUUID } = require('node:crypto');
const { id } = require('../../m1/identity.json');
const { check } = require('../../m3/release/archive.cjs');
const { checkRunningCode } = require('../integration/browser.cjs');
const { existing } = require('../engine/releases.cjs');
const { transaction } = require('../engine/store.cjs');
const { binding, complete } = require('../engine/witness.cjs');

async function pidOf(context) {
    const session = await context.browser().newBrowserCDPSession();
    try {
        const { processInfo } = await session.send('SystemInfo.getProcessInfo');
        const matches = processInfo.filter(info => info.type === 'browser');
        check(matches.length === 1 && Number.isSafeInteger(matches[0].id), 'browser');
        return matches[0].id;
    } finally {
        await session.detach();
    }
}

async function verifyLoaded(root, context, page, equal) {
    try {
        check(typeof equal === 'function' && context && page?.context() === context && !page.isClosed(), 'fixture');
        const pid = await pidOf(context);
        const proof = transaction(root, state => {
            check(!state.witnessKey, 'signed-witness-required');
            return binding(state, pid);
        });
        const { current } = proof;
        const worker = context.serviceWorkers().find(item =>
            item.url() === 'chrome-extension://' + id + '/' + current.worker);
        check(worker, 'worker');
        const { files } = transaction(root, state => existing(state, current), true);
        await checkRunningCode(context, current.worker, files);
        check(await worker.evaluate(async expected => {
            if (chrome.runtime.id !== expected.id || chrome.runtime.getManifest().version !== expected.version ||
                chrome.runtime.getManifest().background.service_worker !== expected.worker ||
                self.location.pathname !== '/' + expected.worker) return false;
            await backgroundReady;
            return (await pendingHost.status()).status === 'ready';
        }, { id, version: current.version, worker: current.worker }), 'worker');
        check(await page.evaluate(() => ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname) &&
            location.pathname === '/login') && await equal(page) === true, 'comparison');
        const negative = await context.newPage();
        try {
            await negative.setContent('<form><input name="login"><input name="password" type="password"></form>');
            await negative.evaluate(value => {
                for (const input of document.querySelectorAll('input')) input.value = value;
            }, randomUUID());
            check(await equal(negative) === false, 'negative-control');
        } finally {
            await negative.close();
        }
        check(!page.isClosed() && await equal(page) === true && context.serviceWorkers().includes(worker) &&
            await pidOf(context) === pid, 'restarted');
        return transaction(root, state => complete(state, proof, pid));
    } catch {
        throw Error('Isolated verification incomplete');
    }
}

module.exports = { verifyLoaded };
