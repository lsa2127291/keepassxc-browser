'use strict';
const fs = require('node:fs');
const { setTimeout: pause } = require('node:timers/promises');
const { check } = require('../../m3/release/archive.cjs');

function emit(stage, counts = {}) {
    check(/^[A-Z0-9_]+$/.test(stage) && Object.entries(counts).every(([key, value]) =>
        /^[a-zA-Z][a-zA-Z0-9]*$/.test(key) && key !== 'stage' &&
        (typeof value === 'boolean' || Number.isSafeInteger(value) ||
        key === 'version' && typeof value === 'string' && /^\d+(?:\.\d+){1,3}$/.test(value))), 'unsafe-output');
    fs.writeSync(1, JSON.stringify({ stage, ...counts }) + '\n');
}
function mark(run, stage) {
    run.stage = stage;
    if (!run.cleaning) {
        check(!run.cancelled, 'cancelled');
        run.d?.mark(stage);
    }
}
async function within(promise, milliseconds = 20000) {
    let timer;
    try {
        return await Promise.race([promise, new Promise((_, reject) => {
            timer = setTimeout(() => reject(Error('timeout')), milliseconds);
        })]);
    } finally { clearTimeout(timer); }
}
async function until(run, fn, ms = 17000, interval = 120) {
    const start = performance.now();
    for (;;) {
        check(run.cleaning || !run.cancelled, 'cancelled');
        const left = ms - (performance.now() - start);
        check(left > 0, 'timeout');
        const result = await within(Promise.resolve(fn()), left);
        if (result) return result;
        await pause(interval);
    }
}
module.exports = { mark, emit, until, within, check };
