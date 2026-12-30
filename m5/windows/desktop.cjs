'use strict';

const path = require('node:path');
const { createInterface } = require('node:readline');
const { spawn, spawnSync } = require('node:child_process');
const { setTimeout: pause } = require('node:timers/promises');
const { read, write, exists } = require('../../m4/engine/store.cjs');
const { sha256, MAX_BYTES } = require('../../m3/release/archive.cjs');
const { compareVersion } = require('../../m4/engine/releases.cjs');
const { check, need, custom, token, bind, emit, until, within, Failure } = require('./kit.cjs');

function ini() {
    return [
        '[General]', 'ConfigVersion=2', 'UpdateCheckMessageShown=true', 'OpenPreviousDatabasesOnStartup=false',
        'RememberLastDatabases=false', 'RememberLastKeyFiles=false', 'AutoSaveAfterEveryChange=true',
        'AutoReloadOnChange=true', 'BackupBeforeSave=false', '[GUI]', 'CheckForUpdates=false', 'Language=en_US',
        'MinimizeOnClose=false', 'MinimizeToTray=false', 'ShowTrayIcon=false', 'StartMinimized=false',
        '[Browser]', 'Enabled=true', 'ShowNotification=false', 'UpdateBinaryPath=false',
        'SearchInAllDatabases=false', 'AlwaysAllowAccess=true', 'AlwaysAllowUpdate=false', ''
    ].join('\n');
}
function privateEnvironment(dir, qtDefault, source = process.env) {
    const env = {};
    for (const name of ['SystemRoot', 'COMSPEC', 'WINDIR', 'ProgramFiles', 'ProgramFiles(x86)', 'USERNAME',
        'USERDOMAIN', 'SystemDrive', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS']) {
        if (source[name]) env[name] = source[name];
    }
    for (const name of ['APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOME', 'TEMP', 'TMP']) env[name] = dir;
    env.PATH = path.join(env.SystemRoot, 'System32') + ';' + env.SystemRoot;
    if (!qtDefault) env.QT_ACCESSIBILITY = '1';
    return env;
}

// KeePassXC 2.7.12 LegacyWindows ships a CLI that imports libreadline8.dll
// without bundling it. Keep both signed distributions intact. Only the old
// phase may use the separate, same-version Win64 CLI for KDBX creation/readback.
function cliFor(run, bin) {
    const separate = run.input.legacyCli && bin === run.bin;
    const command = bind(path.join(separate ? run.input.legacyCli : bin, 'keepassxc-cli.exe'));
    if (!separate) return command;
    const gui = bind(path.join(bin, 'KeePassXC.exe'));
    return () => {
        need(sha256(read(gui(), MAX_BYTES)) === '4a10976ca28b07d3b1c526a64277920501cc618e013095135fe3bb6eadcf4b1b' &&
            sha256(read(command(), MAX_BYTES)) === 'ff4feb13d6f9a0a910480073dcbad500718d63f107d58cd9184d0153dd30f1b0',
        'legacy-distribution-pair');
        return command();
    };
}

class Desktop {
    constructor(run) {
        need(run.input.exclusive && run.input.mode === 'desktop' && !run.inventory.desktopProcesses,
            'exclusive-session-required');
        this.run = run;
        this.labels = {};
        this.bindings = new Map();
        this.bin = run.bin;
        this.proxy = bind(path.join(run.input.upgrade || run.bin, 'keepassxc-proxy.exe'));
        this.env = privateEnvironment(run.dir, run.input.qtDefault);
        emit('desktop-environment', { qtAccessibilityOverride: !!this.env.QT_ACCESSIBILITY });
        this.file = path.join(run.dir, 'M5-test.kdbx');
        this.ini = path.join(run.dir, 'test.ini');
        this.local = path.join(run.dir, 'local.ini');
        this.key = token(32);
    }
    helper(command, input, optional = false) {
        const r = this.run;
        r.assertOwn();
        const result = spawnSync(r.helper(), [command], {
            cwd: r.dir, env: { ...process.env, M5_CONTROL: String(process.pid) }, input, windowsHide: true,
            timeout: 12000, stdio: ['pipe', 'pipe', 'ignore'], maxBuffer: 512
        });
        const out = result.stdout?.toString('ascii').trim();
        if (optional && result.status === 1 && out === 'IN_USE') return 'WAIT';
        if (result.status !== 0 || !(command === 'disk' ? /^(?:EMPTY|DIFFERENT|MATCH [a-f0-9]{32})$/.test(out) :
            out === 'OK')) {
            const reason = /^(?:BINDING|INTERACTIVE|IN_USE|XML)$/.test(out) ? out : 'UNAVAILABLE';
            throw new Failure('desktop-' + command + '-' + reason);
        }
        return out;
    }
    async response(action, timeout) {
        const { value, done } = await within((async () => {
            for (let i = 0; i < 3; i++) {
                const reply = await this.lines.next();
                if (reply.value === 'PRE_PIPE_OK') emit('desktop-before-pipe', { aliveAfterMs: 4500 });
                else if (/^COUNT \d{1,6}$/.test(reply.value)) {
                    emit('desktop-occupancy', { processes: Number(reply.value.slice(6)) });
                } else return reply;
            }
            return { done: true };
        })(), timeout, 'desktop-' + action + '-timeout');
        const success = action === 'start' ? ['READY_FULL', 'READY_HANDLE'] :
            action === 'quiet' ? ['OK', 'BUSY'] : ['OK'];
        if (!done && success.includes(value)) return value;
        this.ready = false;
        const code = /^(?:BINDING|SUPERVISOR|INTERACTIVE|IN_USE|START|CHILD_HANDLE|OWNER_(?:ENUMERATE|MISSING|MULTIPLE|PID|SESSION|WMI|PARENT|IMAGE|ARGUMENTS|TERMINATED)|PIPE_OWNER|PROXY_(?:COUNT|IMAGE|PARENT|BROWSER)|ASSOCIATION_(?:WINDOW|CONTROLS|PERMISSION))$/.test(value) ?
            value : 'UNAVAILABLE';
        throw new Failure('desktop-' + action + '-' + code);
    }
    async request(command, label) {
        const r = this.run;
        r.assertOwn();
        need(this.ready && this.child?.pid && !this.child.killed && this.child.exitCode === null &&
            this.child.signalCode === null && this.child.spawnfile === r.helper() &&
            this.gui() && this.proxy(), 'desktop-supervisor');
        const pid = r.browser?.child?.pid || 0;
        if (command === 'pair') need(/^M5-[a-f0-9]{16}$/.test(label) && pid > 0, 'pairing-command');
        const line = command + ' ' + pid + (command === 'pair' ? ' ' + label : '') + '\n';
        this.child.stdin.write(line);
        return this.response(command, command === 'pair' ? 22000 : 10000);
    }
    async ensure(connected) {
        need(await this.request(connected ? 'proxy' : 'owner') === 'OK', 'desktop-owner');
        this.run.checkOfficial();
    }
    async quiet() {
        if (!this.ready || this.child?.exitCode !== null) return this.helper('idle', null, true) === 'OK';
        return await this.request('quiet') === 'OK';
    }
    cli(args, input) {
        const r = this.run;
        r.assertOwn();
        const result = spawnSync(this.command(), args, { cwd: r.dir, env: this.env,
            stdio: ['pipe', 'pipe', 'ignore'], input, timeout: 30000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
        need(result.status === 0 && !result.signal, 'cli-' + args[0]);
        return result.stdout;
    }
    disk(expected = this.run.entry, waiting = false, authenticated) {
        const current = bind(this.file);
        const header = Buffer.from((expected ?
            [expected.username, expected.password, this.run.site.origin].join('\t') : '-') + '\n');
        const xml = this.cli(['export', '-q', '-f', 'xml', current()], this.key + '\n');
        let input;
        try {
            current();
            const bom = xml[0] === 239 && xml[1] === 187 && xml[2] === 191;
            input = Buffer.concat([header, xml.subarray(bom ? 3 : 0)]);
            const result = this.helper('disk', input);
            current();
            this.verifiedFile = current;
            // Ownership and content are independent. A file authenticated
            // with this run's random key is still ours if a test fails.
            authenticated?.();
            if (waiting && result === 'EMPTY') return false;
            if (!expected) check(result === 'EMPTY', 'expected-empty-vault');
            else {
                const match = /^MATCH ([a-f0-9]{32})$/.exec(result);
                check(match && (!this.uuid || this.uuid === match[1]), 'disk-entry-difference');
                this.uuid = match[1];
            }
            return true;
        } finally { header.fill(0); xml.fill(0); input?.fill(0); }
    }
    async start(bin = this.bin) {
        const r = this.run;
        r.at('desktop-exclusive-session');
        need(!this.child && !r.live.has('chrome'), 'desktop-overlap');
        this.bin = bin;
        this.gui = bind(path.join(bin, 'KeePassXC.exe'));
        this.command = cliFor(r, bin);
        need(this.helper('idle') === 'OK', 'desktop-in-use');
        if (!this.verifiedFile) {
            r.at('create-private-vault');
            write(this.ini, ini());
            write(this.local, '');
            need(!exists(this.file), 'database-exists');
            r.live.add('unverified-database');
            this.cli(['db-create', '-q', '-t', '110', '-p', this.file], this.key + '\n' + this.key + '\n').fill(0);
        }
        this.disk();
        r.live.delete('unverified-database');
        r.at('desktop-start');
        bind(this.ini)();
        bind(this.local)();
        this.verifiedFile();
        this.gui();
        need(this.helper('idle') === 'OK', 'desktop-in-use');
        r.checkOfficial();
        const child = this.child = spawn(r.helper(), ['supervise'], {
            env: { ...this.env, M5_CONTROL: String(process.pid), M5_BIN: this.bin,
                M5_PROXY: this.proxy(), M5_CHROME: r.chrome() },
            cwd: r.dir, windowsHide: true, detached: false, stdio: ['pipe', 'pipe', 'ignore']
        });
        r.live.add('desktop');
        this.ready = this.closing = this.clean = this.earlyExit = false;
        this.exitStatus = null;
        this.ended = new Promise(resolve => {
            child.once('error', () => resolve(null));
            child.once('close', (code, signal) => {
                if (!this.closing && this.ready) r.lost = true;
                resolve({ code, signal });
            });
        });
        child.stdin.on('error', () => {});
        child.stdout.on('error', () => {});
        const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
        output.on('line', value => {
            if (value === 'CLOSED') this.clean = true;
            if (value === 'ALREADY_EXITED') this.earlyExit = true;
            if (/^EXIT [A-F0-9]{8}$/.test(value)) this.exitStatus = value.slice(5);
        });
        this.lines = output[Symbol.asyncIterator]();
        need(child.pid > 0, 'start-desktop');
        child.stdin.write(this.key + '\n');
        r.at('desktop-pipe-owner');
        const proof = await this.response('start', 40000);
        this.ready = true;
        await this.ensure(false);
        emit('desktop-started', { dedicatedConfig: true, onlyProcess: true, verifiedPipeOwner: true,
            originalProcessHandle: true, wmiImageAndArgs: proof === 'READY_FULL',
            entriesAtStart: r.entry ? 1 : 0, upgrading: bin !== r.bin,
            independentLegacyCli: Boolean(r.input.legacyCli && bin === r.bin) });
        if (r.input.probeOnly) {
            await pause(6500);
            await this.ensure(false);
            emit('desktop-after-pipe', { aliveAfterMs: 6500, ownerVerified: true });
        }
    }
    async associate(browser, release, first) {
        const r = this.run;
        r.at('desktop-connected-' + release.name);
        await until(r, () => browser.eval(() => Boolean(keepass.isConnected && keepass.isKeePassXCAvailable &&
            !keepass.isDatabaseClosed && keepassClient.nativePort)));
        await this.ensure(true);
        const version = await browser.eval(() => String(keepass.currentKeePassXC));
        need(/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(version), 'desktop-version-unobserved');
        if (this.bin === r.bin) {
            check(compareVersion(version, r.inventory.desktop) === 0, 'old-desktop-version');
            this.original = version;
        } else {
            check(this.original && compareVersion(version, this.original) > 0, 'desktop-not-upgraded');
        }
        const label = first ? 'M5-' + token(8) : this.labels[release.id];
        need(label && (!first || !this.labels[release.id]), 'unplanned-repairing');
        if (first) {
            r.at('pair-once-' + release.name);
            check(await browser.eval(async () => !keepass.isAssociated() &&
                !Object.keys((await chrome.storage.local.get('keyRing')).keyRing || {}).length), 'preexisting-pair');
            const pending = browser.eval(() => keepass.associate(null)).catch(() => null);
            // Dispatch the request before asking UIA to find its PID-specific dialog.
            await pause(300);
            await this.request('pair', label);
            check(await pending === 2, 'association-failed');
            this.labels[release.id] = label;
        }
        r.at('verify-pair-' + release.name);
        const binding = await until(r, () => browser.eval(async ({ label, id, custom }) => {
            const { keyRing } = await chrome.storage.local.get('keyRing');
            const hash = keepass.databaseHash;
            const record = keyRing?.[hash];
            if (!keyRing || Object.keys(keyRing).length !== 1 ||
                !hash || record?.id !== label || record.hash !== hash || !record.key ||
                record.key !== keepass.keyRing[hash]?.key || !Number.isSafeInteger(record.created) ||
                chrome.runtime.id !== id) return false;
            if (!await keepass.testAssociation(null, [true, false]) || !keepass.isAssociated()) return false;
            if (custom) {
                const proof = await pendingHost.status();
                if (!pendingHost.isCurrent(proof) || proof.name !== label || proof.multiple) return false;
            }
            if (hash !== keepass.databaseHash) return false;
            // Keep this change detector in memory only. Exclude lastUsed,
            // which changes on a normal lookup. Never export a pairing key.
            const bytes = new TextEncoder().encode(JSON.stringify([hash, record.id, record.key, record.created]));
            return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))).join('.');
        }, { label, id: release.id, custom: release.id === custom.id }), 18000, 300, 'FAIL');
        if (first) this.bindings.set(release.id, binding);
        else check(binding === this.bindings.get(release.id), 'pairing-replaced');
        await this.ensure(true);
        emit('paired', { name: release.name, desktop: version, newAssociation: first, savedLabelMatches: true,
            originalBindingChecked: !first, singleAssociation: true, nativeProxy: true, onlyTestProcess: true });
    }
    async close() {
        if (!this.child) return;
        const r = this.run;
        need(!r.live.has('chrome'), 'browser-still-in-use');
        this.closing = true;
        if (!this.child.stdin.destroyed) this.child.stdin.end('close\n');
        const result = await within(this.ended, 40000, 'desktop-close-timeout');
        // A failed supervision step closes the GUI and ends the channel.
        // Recheck absence and authenticate the vault even on this path. An
        // independently proven idle machine is safe to clean, never a pass
        // for the failed operation or an unconfirmed normal exit.
        need(result && Number.isInteger(result.code) && !result.signal, 'unconfirmed-supervisor-exit');
        await until(null, () => this.helper('idle', null, true) === 'OK', 16000, 400);
        this.child = this.lines = null;
        this.ready = false;
        const expected = r.entry || r.writeIntent;
        const present = this.disk(expected, !!r.writeIntent && !r.entry, () => r.live.delete('desktop'));
        r.checkOfficial();
        emit('desktop-exit', { supervisorExit: result.code, normalExit: this.clean,
            earlyExit: this.earlyExit, guiNonzeroCode: this.exitStatus, independentIdle: true, proxyRemaining: 0,
            authenticatedReopen: true, entries: expected && present ? 1 : 0 });
        need(this.clean && !this.earlyExit && result.code === 0, 'abnormal-desktop-supervisor-exit');
    }
}
module.exports = { Desktop, ini, privateEnvironment, cliFor };
