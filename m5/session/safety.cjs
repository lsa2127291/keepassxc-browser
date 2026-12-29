'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { id, host, extensionId } = require('../../m1/identity.cjs');
const { sha256, unzip, MAX_BYTES } = require('../../m3/release/archive.cjs');
const { ROOT, contains } = require('../../m3/release/contract.cjs');
const { paths, expand, checkTree } = require('../../m4/engine/releases.cjs');
const { read, write, exists } = require('../../m4/engine/store.cjs');

const pin = 'ce87f2486960a92e18ad3128ff0178dcae69e6c1e67f3c573c871d40f21ad8ed';
const maintenance = 'org.keepassxc.browser_maintenance';
class Issue extends Error {
    constructor(step, status) {
        super(step);
        this.step = step;
        this.status = status;
    }
}
const need = (ok, step) => { if (!ok) throw new Issue(step, 'BLOCKED'); };
const check = (ok, step) => { if (!ok) throw new Issue(step, 'FAIL'); };

function options([mode, device, archive, base, ...args], platform = process.platform) {
    need(['quick', 'realtime', 'offline'].includes(mode) &&
        (platform === 'darwin' && device === 'MacBook' || platform === 'win32' && ['PC', 'HC'].includes(device)), 'usage');
    const result = { mode, device, archive, base };
    while (args.length) {
        const flag = args.shift();
        if (flag === '--chrome' && !result.chrome) result.chrome = args.shift();
        else if (flag === '--preflight' && platform === 'win32' && !result.preflight) result.preflight = args.shift();
        else if (flag === '--portable' && mode !== 'offline' && !result.portable) result.portable = true;
        else need(false, 'usage');
    }
    if (platform === 'win32') need(result.preflight, 'windows-independent-preflight-required');
    for (const file of [archive, base, ...['chrome', 'preflight'].filter(k => k in result).map(k => result[k])]) {
        need(typeof file === 'string' && !/[\0\r\n"]/.test(file) &&
            (platform === 'win32' ? /^[a-z]:[\\/]/i.test(file) : path.posix.isAbsolute(file)), 'absolute-local-path');
    }
    return result;
}

function archiveData(bytes) {
    need(sha256(bytes) === pin, 'archive-sha256');
    const files = unzip(bytes);
    paths(files);
    const manifest = JSON.parse(files.get('manifest.json').data);
    need(extensionId(manifest.key) === id && manifest.incognito === 'spanning' && manifest.version === '1.10.5.1' &&
        ['nativeMessaging', 'notifications', 'alarms', 'storage'].every(p => manifest.permissions.includes(p)) &&
        files.get('background/client.js').data.includes("'" + host + "'") &&
        files.get('background/maintenance.js').data.includes("'" + maintenance + "'"), 'candidate-identity');
    return { files, version: manifest.version, script: manifest.background.service_worker };
}

// The Windows controller supplies the result of its own read-only host/policy
// preflight. This runner never edits or queries either registry view.
function windowsProof(events, device, ageMs) {
    const found = events.filter(e => e.event === 'preflight');
    const r = found[0];
    const start = events[0], end = events.at(-1);
    need(ageMs >= -1000 && ageMs < 180000 && found.length === 1 &&
        start.event === 'start' && start.mode === 'preflight' && start.device === device && start.platform === 'win32' &&
        end.event === 'end' && end.mode === 'preflight' && end.outcome === 'PASS' &&
        events.some(e => e.event === 'cleanup' && e.removed === true && e.remainingResources === 0) &&
        events.every(e => (!e.device || e.device === device) && e.event !== 'issue') &&
        r.channel === 'testing' && /^\d+\.\d+\.\d+\.\d+$/.test(r.chrome) && r.policyConflicts === 0 &&
        r.registryWrites === 0 && r.hives === 2 && r.views === 2 && r.checkedHostNames === 2 &&
        events.every(e => !e.outcome || e.outcome === 'PASS'), 'windows-host-policy-proof');
    return r.chrome;
}

function preflight(input) {
    if (process.platform === 'win32') {
        const bytes = read(input.preflight);
        // Windows PowerShell 5 redirection uses a UTF-16LE BOM.
        const encoding = bytes[0] === 255 && bytes[1] === 254 ? 'utf16le' : 'utf8';
        const content = bytes.toString(encoding).replace(/^\uFEFF/, '').trim();
        return windowsProof(content.split(/\r?\n/).map(line => JSON.parse(line)), input.device,
            Date.now() - fs.statSync(input.preflight).mtimeMs);
    }
    need(process.platform === 'darwin', 'unsupported-platform');
    const home = os.userInfo().homedir;
    const products = ['Google/Chrome', 'Google/Chrome for Testing', 'Google/ChromeForTesting', 'Chromium'];
    for (const parent of [path.join(home, 'Library/Application Support'), '/Library/Application Support', '/Library']) {
        for (const product of products) for (const name of [host, maintenance]) {
            need(!exists(path.join(parent, product, 'NativeMessagingHosts', name + '.json')), 'existing-custom-host');
        }
    }
    for (const base of ['/Library/Managed Preferences', '/Library/Managed Preferences/' + os.userInfo().username,
        path.join(home, 'Library/Managed Preferences')]) {
        for (const domain of ['com.google.Chrome', 'com.google.Chrome.forTesting', 'org.chromium.Chromium']) {
            need(!exists(path.join(base, domain + '.plist')), 'managed-chrome-review');
        }
    }
}

function identify(file) {
    const s = fs.lstatSync(file, { bigint: true });
    need(s.isDirectory() && path.relative(fs.realpathSync.native(file), file) === '', 'scratch-directory');
    return [s.dev, s.ino, s.birthtimeNs].join('/');
}

// A second check after normal process exit. Limit the raw scan to the
// private extension's own stores, without following links or opening the
// database for writing. API-level checks also cover compressed records.
function diskAudit(lab, markers) {
    lab.verify();
    need(!exists(lab.lock) && markers.length > 0, 'offline-scan-precondition');
    const patterns = markers.flatMap(value => [Buffer.from(value), Buffer.from(value, 'utf16le')]);
    const hits = bytes => patterns.some(pattern => bytes.includes(pattern));
    need(hits(Buffer.from(markers[0])) && hits(Buffer.from(markers[0], 'utf16le')), 'scanner-control');
    let files = 0, matches = 0;
    const visit = folder => {
        identify(folder);
        for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
            const file = path.join(folder, entry.name);
            if (entry.isDirectory()) visit(file);
            else {
                need(entry.isFile(), 'unexpected-store-link');
                if (fs.lstatSync(file).size === 0) continue;
                files++;
                if (hits(read(file, MAX_BYTES))) matches++;
            }
        }
    };
    const profile = path.join(lab.profile, 'Default');
    identify(profile);
    for (const name of ['Local Extension Settings', 'Sync Extension Settings']) {
        const dir = path.join(profile, name, id);
        if (exists(dir)) visit(dir);
    }
    need(files > 0, 'missing-extension-store');
    check(matches === 0, 'durable-marker');
    return { files, matches, controls: 2 };
}
function create(input) {
    const data = archiveData(read(input.archive, MAX_BYTES));
    const base = fs.realpathSync.native(input.base);
    need(!contains(ROOT, base) && path.relative(input.base, base) === '' && !contains(base, ROOT), 'external-scratch');
    const owner = randomUUID();
    const dir = fs.mkdtempSync(path.join(base, 'm5s-'));
    const stamp = identify(dir), marker = path.join(dir, '.owner');
    const profile = path.join(dir, 'profile'), extension = path.join(dir, 'unpacked');
    const lock = path.join(profile, process.platform === 'win32' ? 'lockfile' : 'SingletonLock');
    write(marker, owner);
    fs.mkdirSync(profile, { mode: 0o700 });
    const profileStamp = identify(profile);
    const verify = () => need(identify(dir) === stamp && read(marker, 64).toString() === owner &&
        identify(profile) === profileStamp, 'scratch-owner');
    const cleanup = () => {
        verify();
        need(!exists(lock), 'profile-in-use');
        fs.rmSync(dir, { recursive: true, maxRetries: 5, retryDelay: 250 });
        need(!exists(dir), 'scratch-retained');
    };
    try {
        const defaults = path.join(profile, 'Default');
        fs.mkdirSync(defaults, { mode: 0o700 });
        write(path.join(defaults, 'Preferences'), JSON.stringify({
            credentials_enable_service: false, profile: { password_manager_enabled: false },
            autofill: { profile_enabled: false, credit_card_enabled: false }
        }));
        expand(extension, data.files);
        checkTree(extension, data.files);
        for (const key of ['TMPDIR', 'TMP', 'TEMP']) process.env[key] = dir;
        return { ...data, dir, profile, extension, lock, verify, cleanup };
    } catch (error) {
        cleanup();
        throw error;
    }
}
module.exports = { options, archiveData, preflight, windowsProof, create, diskAudit, need, check, Issue, pin };
