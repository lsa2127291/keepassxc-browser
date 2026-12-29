'use strict';

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { check, MAX_BYTES } = require('../../m3/release/archive.cjs');
const { write } = require('./store.cjs');

// A fixed, public rehearsal feed. No repository discovery, credentials,
// redirect, query parameters, remotely supplied URLs or downloaded anchors.
// A loopback HTTP service is sufficient for a fully disconnected exercise.
function source(value) {
    if (value === null) return null;
    check(typeof value === 'string' && value.length < 1024, 'source');
    const url = new URL(value);
    check(url.href === value && !url.search && !url.hash && !url.username && !url.password &&
        (url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)) &&
        /^\/(?:[a-zA-Z0-9_.-]+\/)*$/.test(url.pathname), 'source');
    return url.href;
}

async function get(address, signal, limit) {
    const response = await globalThis.fetch(address, {
        method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
        signal, headers: { 'Accept-Encoding': 'identity', 'User-Agent': 'KeePassXC-Browser-M4-rehearsal' }
    });
    const size = response.headers.get('content-length');
    const encoding = response.headers.get('content-encoding');
    if (response.status !== 200 || response.redirected || response.url !== address ||
        (encoding && encoding !== 'identity') || (size !== null && (!/^\d+$/.test(size) || Number(size) > limit))) {
        await response.body?.cancel();
        throw Error('download');
    }
    const chunks = [];
    let length = 0;
    for await (const bytes of response.body) {
        length += bytes.length;
        check(length <= limit, 'download-size');
        chunks.push(bytes);
    }
    check(length && (size === null || Number(size) === length), 'download-size');
    return Buffer.concat(chunks);
}

async function fetchBundle(base, serial, stage) {
    check(source(base) && Number.isSafeInteger(serial) && serial > 0, 'source');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm4-receive-'));
    try {
        const signal = AbortSignal.timeout(20000);
        for (const [name, limit] of [['proof.json', 65536], ['proof.sig', 64], ['extension.zip', MAX_BYTES]]) {
            const data = await get(base + serial + '/' + name, signal, limit);
            if (name === 'proof.json') check(JSON.parse(data).serial === serial, 'serial');
            write(path.join(dir, name), data);
        }
        return await stage(dir);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

module.exports = { source, fetchBundle };
