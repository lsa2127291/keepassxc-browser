'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { isDeepStrictEqual: same } = require('node:util');
const { nativeManifest } = require('../../m1/identity.cjs');
const { read, write } = require('../../m4/engine/store.cjs');
const { custom, maintenance, check, need, Failure, emit, bind, within } = require('./kit.cjs');

function compile(run, name) {
    run.at('compile-' + name);
    const base = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319');
    const output = path.join(run.dir, name + '.exe');
    const refs = name === 'Desktop' ? ['UIAutomationClient', 'UIAutomationTypes', 'WindowsBase']
        .map(lib => '/reference:' + path.join(base, 'WPF', lib + '.dll')) : [];
    need(!fs.existsSync(output), 'compiler-output-exists');
    const result = spawnSync(path.join(base, 'csc.exe'), ['/nologo', '/target:exe', '/platform:x64',
        '/optimize+', '/debug-', '/reference:System.Management.dll', '/reference:System.Web.Extensions.dll', ...refs,
        '/out:' + output, path.join(__dirname, name + '.cs')], {
        cwd: run.dir, env: { ...process.env, TMP: run.dir, TEMP: run.dir }, timeout: 30000, windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8'
    });
    if (result.status !== 0) {
        const code = (String(result.stdout) + String(result.stderr)).match(/\bCS[0-9]{4}\b/)?.[0];
        throw new Failure(run.step + (code ? '-' + code : ''));
    }
    return bind(output);
}

function location(input) {
    const find = candidates => candidates.filter(Boolean).find(p => fs.existsSync(p));
    const installed = process.env.ProgramFiles;
    const chrome = input.chrome || find([
        process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'ms-playwright', 'chromium-1243',
            'chrome-win64', 'chrome.exe'),
        installed && path.join(installed, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe')
    ]);
    need(chrome && /^chrome\.exe$/i.test(path.basename(chrome)), 'chrome-required');
    return { chrome, bin: input.bin || path.join(installed, 'KeePassXC') };
}

function environment(run) {
    return { ...process.env, M5_CHROME: run.chrome(), M5_BIN: run.bin,
        M5_PROXY: path.join(run.input.upgrade || run.bin, 'keepassxc-proxy.exe'),
        M5_OFFICIAL: run.input.official ? '1' : '0',
        M5_LAB: run.input.exclusive ? 'exclusive' : run.input.mode === 'preflight' ? 'inspect' : '' };
}
function guardError(value) {
    return /^(?:REG_(?:CONFLICT|PARENT|UNKNOWN|BEGIN|CREATE|SET|COMMIT|READBACK|LOCATION)|POLICY_REVIEW|CHROME_BINARY|OFFICIAL_(?:REGISTRY|VALUE|PATH|FILE|JSON|PROXY|ORIGINS|PRESENCE)|DESKTOP_INVENTORY)$/.test(value) ?
        value : 'guard-unavailable';
}
function inspect(run, action) {
    const res = spawnSync(run.guard(), [action], { cwd: run.dir, env: environment(run), windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', timeout: 30000 });
    const value = res.stdout?.trim() || '';
    need(res.status === 0, guardError(value));
    if (action === 'official') {
        need(/^[A-F0-9]{64}$/.test(value), 'official-inspection');
        return value;
    }
    if (action === 'audit') return need(value === 'CLEAN', 'registry-audit');
    const m = /^READY (\d+\.\d+\.\d+\.\d+) (testing|chrome) (missing|\d+\.\d+\.\d+\.\d+) (\d+)$/.exec(value);
    need(m, 'inventory-format');
    return { chrome: m[1], channel: m[2], desktop: m[3], desktopProcesses: Number(m[4]) };
}
function preflight(run) {
    const { chrome, bin } = location(run.input);
    run.chrome = bind(chrome);
    run.bin = bin;
    run.guard = compile(run, 'Guard');
    run.owned.push(run.guard);
    run.at('windows-preflight');
    run.inventory = inspect(run, 'preflight');
    emit('preflight', { ...run.inventory, policyConflicts: 0, registryWrites: 0,
        checkedHostNames: run.input.official ? 3 : 2, hives: 2, views: 2 });
    const baseline = run.input.official && inspect(run, 'official');
    run.checkOfficial = () => {
        if (baseline) check(inspect(run, 'official') === baseline, 'official-host-changed');
    };
    run.audit = () => { inspect(run, 'audit'); run.checkOfficial(); };
    if (run.input.mode === 'desktop') {
        need(!run.inventory.desktopProcesses, 'desktop-or-proxy-in-use');
        need(run.inventory.desktop !== 'missing', 'desktop-required');
        run.helper = compile(run, 'Desktop');
        run.owned.push(run.helper);
    }
}

function validateHost(file, identity, binary) {
    const obj = JSON.parse(read(file));
    check(obj.type === 'stdio' && obj.name === identity.host && obj.path === binary &&
        typeof obj.description === 'string' && same(obj.allowed_origins, ['chrome-extension://' + identity.id + '/']) &&
        same(Object.keys(obj).sort(), ['allowed_origins', 'description', 'name', 'path', 'type']), 'native-manifest');
}
function manifests(run, proxy) {
    const launcher = bind(path.join(run.root, 'maintenance.exe'));
    validateHost(run.manifest, { id: custom.id, host: maintenance }, launcher());
    const file = path.join(run.dir, custom.host + '.json');
    write(file, JSON.stringify(nativeManifest(proxy)));
    validateHost(file, custom, proxy);
    run.owned.push(bind(file), launcher);
}

async function register(run, proxy) {
    run.at('temporary-hosts');
    need(run.input.mode === 'desktop' && run.input.exclusive && !run.release && !run.live.has('chrome'),
        'host-precondition');
    run.audit();
    manifests(run, proxy);
    const child = spawn(run.guard(), ['hold'], { cwd: run.dir, env: environment(run),
        windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    run.live.add('registry');
    let answer, clean = false, releasing = false, resolveFirst;
    const first = new Promise(resolve => { resolveFirst = resolve; });
    const exited = new Promise(resolve => {
        child.once('error', () => resolve(null));
        child.once('close', code => resolve(code));
    });
    child.stdin.on('error', () => {});
    child.stdout.on('error', () => {});
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
        if (line === 'CLEAN') clean = true;
        if (!answer) { answer = line; resolveFirst(line); }
    });
    exited.then(() => {
        if (!releasing && answer === 'HELD') run.lost = true;
        resolveFirst('');
    });
    run.release = async () => {
        releasing = true;
        if (!child.stdin.destroyed) child.stdin.end('release\n');
        const code = await within(exited, 30000, 'registry-release-timeout');
        run.audit();
        need(clean && (answer !== 'HELD' || code === 0), 'registry-release-unconfirmed');
        run.live.delete('registry');
        run.release = null;
        emit('temporary-hosts-removed', { residue: 0, independentAudit: true });
    };
    child.stdin.write('acquire\n');
    const reply = await within(first, 30000, 'registry-hold-timeout');
    need(reply === 'HELD', guardError(reply));
    emit('temporary-hosts-held', { names: 2, originsPerHost: 1, existingKeysReplaced: 0 });
}

module.exports = { preflight, inspect, register, validateHost };
