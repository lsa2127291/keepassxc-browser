'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { setTimeout: pause } = require('node:timers/promises');
const { read, exists } = require('../../m4/engine/store.cjs');
const { id, host } = require('../../m1/identity.cjs');

const custom = { id, host };
const maintenance = 'org.keepassxc.browser_maintenance';
const official = { id: 'oboonakemofpalcgghocfoadofidjkkk', host: 'org.keepassxc.keepassxc_browser' };
const hash = /^[0-9a-f]{64}$/;
const token = n => randomBytes(n).toString('hex');
const started = performance.now();
const emit = (event, fields = {}) => process.stdout.write(
    JSON.stringify({ event, elapsedMs: Math.round(performance.now() - started), ...fields }) + '\n');

class Failure extends Error {
    constructor(point, status = 'BLOCKED') {
        super(point);
        this.point = point;
        this.status = status;
    }
}
function check(ok, point, status = 'FAIL') {
    if (!ok) throw new Failure(point, status);
}
function need(ok, point) { check(ok, point, 'BLOCKED'); }
function safeError(error, step) {
    // Playwright/CIM/compiler errors can contain local values, commands or source text.
    const issue = error instanceof Failure ? error : new Failure(step);
    return { point: issue.point, outcome: issue.status };
}

function options(args) {
    const [ mode, device, ...tail ] = args;
    need(['preflight', 'verify', 'browser', 'desktop'].includes(mode) && ['PC', 'HC'].includes(device), 'usage');
    const result = { mode, device };
    const take = () => {
        const value = tail.shift();
        need(typeof value === 'string' && path.isAbsolute(value) && !/[\0\r\n"]/.test(value) &&
            (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(value)), 'absolute-local-input');
        return path.normalize(value);
    };
    const pin = () => {
        const value = tail.shift();
        need(typeof value === 'string' && hash.test(value), 'independent-digest');
        return value;
    };
    if (mode !== 'preflight') {
        result.fixtures = take();
        result.pin = pin();
    }
    while (tail.length) {
        const option = tail.shift();
        if (option === '--chrome' && mode !== 'verify' && !result.chrome) result.chrome = take();
        else if (option === '--desktop' && ['preflight', 'desktop'].includes(mode) && !result.bin) result.bin = take();
        else if (option === '--legacy-cli' && mode === 'desktop' && !result.legacyCli) result.legacyCli = take();
        else if (option === '--upgrade' && ['preflight', 'desktop'].includes(mode) && !result.upgrade) result.upgrade = take();
        else if (option === '--official' && !result.official) {
            result.official = take();
            result.officialPin = pin();
        } else if (option === '--exclusive-lab' && mode === 'desktop' && !result.exclusive) result.exclusive = true;
        else if (option === '--probe-only' && mode === 'desktop' && !result.probeOnly) result.probeOnly = true;
        else if (option === '--qt-default' && mode === 'desktop' && !result.qtDefault) result.qtDefault = true;
        else throw new Failure('usage');
    }
    need(mode !== 'desktop' || result.exclusive, 'dedicated-test-session-required');
    need(!result.legacyCli || result.bin && result.upgrade, 'legacy-upgrade-only');
    return result;
}

function fileId(file) {
    const stat = fs.lstatSync(file, { bigint: true });
    return [stat.dev, stat.ino, stat.birthtimeNs].join('/');
}
function canonical(file) {
    return path.isAbsolute(file) && path.relative(fs.realpathSync.native(file), file) === '';
}
function directory(dir) {
    need(fs.lstatSync(dir).isDirectory() && canonical(dir), 'directory-identity');
    return dir;
}
function bind(file, folder = false) {
    const original = fileId(file);
    return () => {
        const st = fs.lstatSync(file);
        need((folder ? st.isDirectory() : st.isFile() && st.nlink === 1) &&
            canonical(file) && fileId(file) === original, 'object-replaced');
        return file;
    };
}

function createRun(input, parent = fs.realpathSync.native(os.tmpdir())) {
    directory(parent);
    const prefix = 'kpxc-m5-' + token(12) + '-';
    const dir = fs.mkdtempSync(path.join(parent, prefix));
    const marker = path.join(dir, '.owner');
    const nonce = token(32);
    fs.writeFileSync(marker, nonce, { flag: 'wx', mode: 0o600 });
    const root = bind(dir, true), owner = bind(marker);
    const profile = path.join(dir, 'test profile');
    fs.mkdirSync(profile);
    const profileRoot = bind(profile, true);
    const run = {
        input, dir, profile, root: path.join(dir, 'device'), step: 'start', samples: [],
        runId: path.basename(dir).slice('kpxc-m5-'.length),
        live: new Set(), owned: [],
        assertOwn() {
            need(path.dirname(root()) === parent && path.basename(dir).startsWith(prefix) &&
                read(owner(), 64).toString() === nonce && profileRoot() === profile, 'ownership-lost');
            for (const verify of run.owned) verify();
        },
        alive() {
            need(!run.interrupted, 'interrupted');
            need(!run.lost, 'child-exited');
        },
        at(step) {
            run.step = step;
            run.alive();
            run.assertOwn();
        },
        remove() {
            run.assertOwn();
            need(!run.live.size && !exists(path.join(profile, 'lockfile')), 'scratch-in-use');
            // No user-supplied cleanup path. Never chase an unexpected link/junction.
            const inspect = folder => {
                for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
                    const target = path.join(folder, entry.name);
                    if (entry.isDirectory()) inspect(directory(target));
                    else need(entry.isFile() && fs.lstatSync(target).nlink === 1, 'scratch-link');
                }
            };
            inspect(dir);
            run.assertOwn();
            fs.rmSync(dir, { recursive: true, maxRetries: 6, retryDelay: 250 });
            need(!exists(dir), 'scratch-retained');
        }
    };
    return run;
}

async function within(promise, ms, point) {
    let timer;
    try {
        return await Promise.race([promise, new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Failure(point)), ms);
        })]);
    } finally { clearTimeout(timer); }
}
async function until(run, test, ms = 20000, interval = 150, outcome = 'BLOCKED') {
    const end = performance.now() + ms;
    do {
        run?.alive();
        const result = await within(Promise.resolve(test()), Math.max(1, end - performance.now()),
            (run?.step || 'cleanup') + '-timeout');
        if (result) return result;
        await pause(interval);
    } while (performance.now() < end);
    throw new Failure((run?.step || 'cleanup') + '-timeout', outcome);
}

module.exports = { custom, maintenance, official, token, emit, Failure, check, need, safeError, options,
    fileId, canonical, directory, bind, createRun, within, until };
