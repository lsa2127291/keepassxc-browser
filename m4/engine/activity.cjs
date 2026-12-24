'use strict';

// Probe only browser process identity / extension flags and the explicitly
// enrolled user data directories. Never log a command line, preference,
// window, URL or profile name. No CDP and no privileged Chrome command here.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { id } = require('../../m1/identity.json');
const { check, sha256 } = require('../../m3/release/archive.cjs');
const { directory, exists, identity, read } = require('./store.cjs');

const executable = /^(?:google chrome(?: for testing| beta| dev| canary)?|chromium|chrome|chrome-headless-shell|headless_shell)(?:\.exe)?$/i;
const steady = () => Number(process.hrtime.bigint() / 1000000n);

// M3 builds the helper in its trusted, disposable source copy. Standalone
// init compiles it in the private device, never into the user's checkout.
const adjacent = path.join(__dirname, 'mac-observe');
function prepareMac(root) {
    if (exists(adjacent)) return;
    const source = path.join(__dirname, 'mac.c');
    const output = path.join(root, 'mac-observe');
    check(fs.lstatSync(source).isFile() && !exists(output), 'observer-source');
    execFileSync('/usr/bin/clang', ['-std=c11', '-Wall', '-Wextra', '-Werror', '-O2', source, '-o', output],
        { cwd: root, stdio: 'ignore', timeout: 30000 });
    fs.chmodSync(output, 0o700);
}

function native(root) {
    const windows = process.platform === 'win32';
    const helper = windows ? path.join(root, 'win-observe.exe') :
        exists(adjacent) ? adjacent : path.join(root, 'mac-observe');
    const stat = fs.lstatSync(helper);
    check(stat.isFile() && stat.nlink === 1 && (windows || (!(stat.mode & 0o6022) &&
        (stat.uid === process.getuid() || stat.uid === 0))), 'observer');
    const rows = execFileSync(helper, [], {
        timeout: 4500, windowsHide: true, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']
    });
    const lines = new TextDecoder('utf-8', { fatal: true }).decode(rows).split(/\r?\n/);
    check(lines.shift() === 'M4-ARGV-2' && lines.pop() === '', 'observer-format');
    const table = new Map();
    for (const line of lines) {
        const [header, name, ...args] = line.split('\t');
        const match = /^(\d+) (\d+) (\d+\.\d+)$/.exec(header);
        check(match && (name === undefined || executable.test(name)), 'process-record');
        const [, pid, parent, birth] = match;
        // WMI emits the parent table first, then details only for Chrome.
        const prior = table.get(+pid);
        check(!prior || (windows && !prior.name && name && prior.parent === +parent), 'pid-changed');
        table.set(+pid, { pid: +pid, parent: +parent, birth, name, args: name ? args : undefined });
    }
    return table;
}

function linux() {
    const table = new Map();
    for (const name of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(name)) continue;
        const dir = '/proc/' + name;
        try {
            const stat = fs.readFileSync(dir + '/stat', 'utf8');
            const end = stat.lastIndexOf(')');
            const fields = stat.slice(end + 2).split(' ');
            const item = { pid: +name, parent: +fields[1], birth: fields[19] };
            table.set(item.pid, item);
            if (fields[0] === 'Z' || fs.statSync(dir).uid !== process.getuid()) continue;
            const command = stat.slice(stat.indexOf('(') + 1, end);
            if (!executable.test(command) && !/^chrome-headless|^google-chrome/.test(command)) continue;
            const argv = fs.readFileSync(dir + '/cmdline', 'utf8').split('\0').filter(Boolean);
            if (argv.length) {
                item.name = command;
                item.args = argv;
            }
        } catch (err) {
            if (!['ENOENT', 'ESRCH'].includes(err.code)) throw err;
        }
    }
    return table;
}

// Production snapshots already have exact argv boundaries. This accepts
// raw Windows fixtures too, so the portable gate can exercise quoting,
// whitespace and the even/odd backslash rules without starting Chrome.
function windowsArgs(line) {
    check(typeof line === 'string' && line.trim() && !/[\0\r\n]/.test(line), 'command');
    const result = [];
    let pos = 0;
    while (pos < line.length) {
        while (/[ \t]/.test(line[pos])) ++pos;
        if (pos === line.length) break;
        let part = '', quoted = false;
        while (pos < line.length && (quoted || !/[ \t]/.test(line[pos]))) {
            const start = pos;
            while (line[pos] === '\\') ++pos;
            const slashes = pos - start;
            if (line[pos] !== '"') {
                part += '\\'.repeat(slashes);
                if (pos === line.length || (!quoted && /[ \t]/.test(line[pos]))) break;
                part += line[pos++];
                continue;
            }
            part += '\\'.repeat(Math.floor(slashes / 2));
            ++pos;
            if (slashes % 2) part += '"';
            else if (quoted && line[pos] === '"') {
                part += '"';
                ++pos;
            } else quoted = !quoted;
        }
        check(!quoted, 'unbalanced-command');
        result.push(part);
    }
    return result;
}

function flags(args) {
    // Windows native output is already normalized and terminated. POSIX
    // arrays follow argv parsing, including the ASCII whitespace rule.
    const windows = !Array.isArray(args);
    const items = Array.isArray(args) ? args : windowsArgs(args);
    const result = new Map();
    for (const argument of items) {
        const item = windows ? argument.trim() : argument.replace(/^[\t\n\v\f\r ]+|[\t\n\v\f\r ]+$/g, '');
        check(item !== '!', 'ambiguous-argument');
        if (item === '--') break;
        if (!item.startsWith('-') && !(windows && item.startsWith('/'))) continue;
        const body = item.slice(item.startsWith('--') ? 2 : 1);
        const eq = body.indexOf('=');
        const name = eq < 0 ? body : body.slice(0, eq);
        const key = windows ? name.toLowerCase() : name;
        if (windows && key === 'single-argument') break;
        if (!['type', 'user-data-dir', 'profile-directory', 'load-extension', 'disable-extensions',
            'disable-extensions-except'].includes(key)) continue;
        const value = eq < 0 ? '' : body.slice(eq + 1);
        check(!result.has(key) && (key === 'disable-extensions' ? eq < 0 : !!value) &&
            !/[\0\r\n\t]/.test(value) && !value.includes('://') && !(windows && value.includes('"')),
        'ambiguous-switch');
        result.set(key, value);
    }
    return result;
}

function lockVeto(profile, table, platform = process.platform) {
    // Never open or create a lock. In particular, Windows can deny even a
    // metadata lookup for a live delete-on-close lockfile. This prevents
    // switching but must not throw away a positively identified live PID.
    const windows = platform === 'win32';
    const file = path.join(profile, windows ? 'lockfile' : 'SingletonLock');
    try {
        const stat = fs.lstatSync(file);
        if (windows || !stat.isSymbolicLink()) return true;
        const owner = /-(\d+)$/.exec(fs.readlinkSync(file));
        return !owner || table.has(+owner[1]);
    } catch (err) {
        return err.code !== 'ENOENT';
    }
}

function samePath(a, b) {
    if (!a || !path.isAbsolute(a)) return false;
    if (path.relative(a, b) === '') return true;
    try { return path.relative(fs.realpathSync.native(a), b) === ''; } catch { return false; }
}

// A manually loaded extension need not have a --load-extension flag.
// Consider a default location only if it was explicitly enrolled. Do not
// discover or read unrelated default profiles to decide whether they match.
function enrolled(profiles, options, processName) {
    if (options.has('user-data-dir')) {
        return profiles.find(p => samePath(options.get('user-data-dir'), p.path));
    }
    let conventional;
    if (process.platform === 'darwin' && ['Google Chrome', 'Chromium'].includes(processName)) {
        const suffix = processName === 'Chromium' ? 'Chromium' : 'Google/Chrome';
        conventional = path.join(os.homedir(), 'Library/Application Support', suffix);
    } else if (process.platform === 'win32' && process.env.LOCALAPPDATA && /^chrome\.exe$/i.test(processName)) {
        conventional = path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'User Data');
    }
    return conventional && profiles.find(profile => path.relative(profile.path, conventional) === '');
}

function setting(profile, name, stable) {
    // In an enrolled lab only. Pre-existing browser profiles are never
    // discovered by reading unrelated Preferences / browsing data.
    if (!name || !/^(?:Default|Profile [0-9]+)$/.test(name)) return 'unknown';
    const sub = path.join(profile, name);
    if (!exists(sub)) return 'absent';
    if (!fs.lstatSync(sub).isDirectory()) return 'unknown';
    for (const prefs of ['Secure Preferences', 'Preferences']) {
        const file = path.join(sub, prefs);
        if (!exists(file)) continue;
        try {
            const entry = JSON.parse(read(file, 32 * 1024 * 1024)).extensions?.settings?.[id];
            if (!entry) continue;
            if (entry.state === 0 || Number(entry.disable_reasons) > 0 ||
                Array.isArray(entry.disable_reasons) && entry.disable_reasons.some(Number)) return 'disabled';
            return samePath(entry.path, stable) ? 'enabled' : 'other';
        } catch { return 'unknown'; }
    }
    return 'absent';
}

function observe(state, table) {
    check(table.has(process.pid), 'incomplete-processes');
    const ancestry = new Set();
    let cursor = process.ppid;
    while (table.has(cursor) && !ancestry.has(cursor) && ancestry.size < 16) {
        ancestry.add(cursor);
        cursor = table.get(cursor).parent;
    }
    const stable = path.join(state.root, 'stable');
    const users = [];
    const guests = [];
    let busy = false, unknown = false;
    for (const profile of state.profiles) {
        check(directory(profile.path) === profile.path &&
            identity(fs.statSync(profile.path)) === profile.identity, 'profile-changed');
        if (lockVeto(profile.path, table)) busy = true;
    }
    for (const item of table.values()) {
        if (item.args === undefined && !item.name) continue;
        let options;
        try {
            options = flags(item.args);
            for (const flag of ['user-data-dir', 'load-extension', 'disable-extensions-except']) {
                if (!options.has(flag)) continue;
                const value = options.get(flag);
                const entries = flag === 'user-data-dir' ? [value] : value.split(',');
                check(entries.every(entry => path.isAbsolute(entry) && (process.platform !== 'win32' ||
                    /^[a-z]:[\\/]/i.test(entry))), 'ambiguous-path');
            }
        } catch {
            unknown = busy = true;
            continue;
        }
        const refers = key => (options.get(key) || '').split(',').some(dir => samePath(dir, stable));
        const loading = refers('load-extension');
        const profile = enrolled(state.profiles, options, item.name);
        if (options.has('type')) {
            if (profile && options.has('user-data-dir') || loading || refers('disable-extensions-except')) busy = true;
            continue;
        }
        const sender = ancestry.has(item.pid);
        const key = sha256(item.pid + '/' + item.birth);
        if (!profile) {
            if (loading || refers('disable-extensions-except') || sender || state.guests.includes(key)) {
                busy = true;
                guests.push(key);
            }
            continue;
        }
        busy = true;
        const pref = setting(profile.path, options.get('profile-directory') || 'Default', stable);
        const excluded = options.has('disable-extensions-except') && !refers('disable-extensions-except');
        // Playwright supplies --disable-extensions together with an explicit
        // --disable-extensions-except. That exception is the extension in scope.
        const disabled = pref === 'disabled' || excluded ||
            (options.has('disable-extensions') && !refers('disable-extensions-except'));
        const eligible = !disabled && pref !== 'unknown' && pref !== 'other' && (loading || pref === 'enabled');
        users.push({ key, pid: item.pid, eligible, disabled, sender });
    }
    return { busy, users, guests, unknown, at: steady() };
}

function scan(state) {
    try {
        const table = process.platform === 'linux' ? linux() : native(state.root);
        return observe(state, table);
    } catch {
        // Unknown is never an exit and never a 60-second startup interval.
        return { busy: true, unknown: true, users: [], guests: state.guests, at: steady() };
    }
}

module.exports = { scan, observe, flags, steady, lockVeto, prepareMac };
