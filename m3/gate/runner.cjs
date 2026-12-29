'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { ROOT, env, inspect, materialize } = require('./tree.cjs');
const { check, hash, lintConfig, receipt, suites } = require('./policy.cjs');
const { contracts, upstream, whole } = require('./results.cjs');
const { diagnostic: upgradeDiagnostic, regression, testInputs } = require('./upgrade.cjs');

// Diagnostics only. Group order and counts mirror results.whole; no child-provided string reaches the log.
const integrationCases = Object.freeze({
    updates: [ 2, 1, 'two-namesakes target-swapped-before-write disappeared-never-add reselect-delayed-proof exact-uuid-double-click existing-not-prompted' ],
    correction: [ 1, 2, 'blank-account recheck failure new-consent manual-readback' ],
    blocked: [ 1, 0, 'access-denied read-only reference database foreign-origin permission-revoked-at-send' ],
    readback: [ 1, 1, 'send wrong-uuid original-uuid' ],
    withdrawal: [ 4, 0, 'discard close lock expire' ],
    ordering: [ 7, 0, 'merge-two-documents first-submit first-record next-submit next-record release-rejected only-first-survives release-accepted confirmed-first add-different-values recover-and-remove-existing drop-only-selected' ],
    privacy: [ 2, 0, 'regular private isolated-world private-projection relock regular-only reopen' ],
    quiet: [ 2, 0 ],
    throttle: [ 6, 0, 'focus initial-ports 299999 300000 300001 manual-unlock' ],
    manual: [ 0, 1, 'assign-shortcut disabled-banner command add-after-consent' ],
    waiting: [ 1, 1, 'native-dialog real-timeout' ],
    recovery: [ 1, 1, 'native-pending disconnected stop-worker unassisted-wakeup worker-replaced attach unknown-view preserved no-replay' ],
    fallback: [ 1, 0, 'locked inject-rejection real-popup' ]
});
function integrationDiagnostic(stdout, stderr, only) {
    const groups = Object.keys(integrationCases).filter(name => only === undefined || name === only);
    let passed = 0;
    for (const line of (stdout || '').split(/\r?\n/)) {
        if (!line) continue;
        const group = groups[passed];
        if (!group) break;
        let row;
        try { row = JSON.parse(line); } catch { break; }
        const [ submissions, writes ] = integrationCases[group];
        if (row?.stage !== group || row.pass !== true || row.errors !== 0 || row.leaks !== 0 ||
            row.submissions !== submissions || row.writes !== writes) break;
        passed++;
    }
    const group = groups[passed];
    if (!group) return { passed, group: 'unknown', stage: 'unknown' };
    const prefix = group === 'quiet' ? 'privacy' : group;
    const allowed = [ 'setup', group + '-setup', group + '-cleanup',
        ...integrationCases[prefix][2].split(' ').map(s => prefix + '-' + s) ];
    const lines = new Set((stderr || '').split(/\r?\n/));
    const matches = allowed.filter(stage => lines.has(JSON.stringify({ stage, pass: false })));
    return { passed, group, stage: matches.length === 1 ? matches[0] : 'unknown' };
}

// Never infer a filename from the existing ".cjs:NN" suffix. Only the optional diagnostic
// observer can identify a frame. Ignore any frame that is not also in the final failure record.
function chromeDiagnostic(stdout, stderr) {
    const progress = [];
    for (const line of (stdout || '').split(/\r?\n/)) {
        const marker = /^progress (warm|cold) (5|10|15|20|25|30)$/.exec(line);
        if (!marker) continue;
        const n = Number(marker[2]) + (marker[1] === 'cold' ? 30 : 0);
        if (n > (progress.at(-1) || 0)) progress.push(n);
    }
    const detail = { progress: progress.slice(-5), stage: 'unknown', error: 'unknown', frames: [] };
    const lines = (stderr || '').split(/\r?\n/);
    const failures = lines.filter(line => line.startsWith('FAIL '));
    if (failures.length !== 1) return detail;
    const header = /^FAIL ([A-Za-z0-9 -]{1,80}) ([A-Za-z]{1,32})(?: \[ERR_ASSERTION\])? (?:undefined|\[.*)$/.exec(failures[0]);
    if (!header) return detail;
    const errors = 'Error AssertionError TypeError RangeError SyntaxError ReferenceError TimeoutError TargetClosedError ProtocolError AbortError'.split(' ');
    detail.error = errors.find(name => name === header[2]) || 'unknown';
    const fixed = [ 'bootstrap', 'AC-011 authorize private mode in the disposable profile', 'AC-011 private registration',
        'AC-011 two modes plus a worker restart', 'AC-013 normal prompt', 'AC-013 disconnect',
        'AC-010 quota', 'AC-011 restart', 'AC-018 high occupancy' ];
    const cycle = /^(warm|cold) ([0-9]|[12][0-9]) ([a-z]+) (.+)$/.exec(header[1]);
    if (cycle) {
        const index = Number(cycle[2]);
        const outcome = [ 'success', 'drop', 'cancel', 'failed', 'discard' ][index % 5];
        const allowed = [ 'submit', 'restore', 'confirm', 'reconcile', 'sample' ];
        if (index === 0) allowed.push('locked projection');
        if (index % 5 === 4) allowed.push('banner ' + [ 'add', 'discard', 'defer', 'close', 'lost', 'expire' ][Math.floor(index / 5)]);
        const stage = allowed.find(s => s === cycle[4]);
        if (stage && cycle[3] === outcome) Object.assign(detail, { mode: cycle[1] === 'warm' ? 'warm' : 'cold',
            round: index + 1, outcome, stage });
    } else detail.stage = fixed.find(s => s === header[1]) || 'unknown';
    if (detail.stage === 'unknown') return detail;
    const at = lines.indexOf(failures[0]);
    const record = lines.slice(at, at + 13).join('\n').match(/ (\[(?:\s*(?:'\.cjs:\d{1,3}'|undefined),?){0,10}\s*\])(?:\n|$)/);
    const markers = lines.filter(s => /^M3-LOC (?:[CB][1-9]\d{0,2} ?){1,10}$/.test(s));
    if (!record || markers.length !== 1) return detail;
    for (const code of markers[0].slice(7).split(' ')) {
        const line = Number(code.slice(1)), chrome = code[0] === 'C';
        if (line > 0 && line <= (chrome ? 468 : 463) && record[1].includes("'.cjs:" + line + "'")) {
            detail.frames.push({ file: chrome ? 'm1/chrome.cjs' : 'm1/browser.cjs', line });
        }
    }
    return detail;
}

// Preload only in the isolated Linux Chrome command. Keep the default stack text intact.
function observeFrames() {
    const format = Error.prepareStackTrace;
    const root = process.cwd() + '/m1/';
    let last = [];
    Error.prepareStackTrace = function(error, frames) {
        const value = format.call(this, error, frames);
        const next = [];
        for (const frame of frames.slice(0, 10)) {
            const file = frame.getFileName();
            const code = file === root + 'chrome.cjs' ? 'C' : file === root + 'browser.cjs' ? 'B' : '';
            const line = frame.getLineNumber();
            if (code && Number.isInteger(line) && line > 0 && line <= (code === 'C' ? 468 : 463)) next.push(code + line);
        }
        if (next.length) last = next;
        return value;
    };
    process.once('exit', code => {
        if (code && last.length) process.stderr.write('M3-LOC ' + last.join(' ') + '\n');
    });
}
function chromeArgs() {
    const preload = Buffer.from('(' + observeFrames.toString() + ')();').toString('base64');
    return [ '--import', 'data:text/javascript;base64,' + preload, 'm1/chrome.cjs' ];
}

// Fixed commands and test inventories come from the protected checkout, not PR scripts.
function run(cwd, name, program, args, environment) {
    const r = spawnSync(program, args, { cwd, env: environment, timeout: 900000,
        maxBuffer: 8 * 1024 * 1024, encoding: 'utf8', stdio: [ 'ignore', 'pipe', 'pipe' ] });
    const ok = r.status === 0 && !r.error && !r.signal;
    if (!ok && (program === 'docker' || name === 'upgrade' || name === 'm4')) {
        const detail = name === 'integration' ? integrationDiagnostic(r.stdout, r.stderr) :
            name === 'chrome' ? chromeDiagnostic(r.stdout, r.stderr) :
            name === 'upgrade' ? upgradeDiagnostic(r.stderr) :
            name === 'm4' ? { failedTests: [ ...(r.stdout || '').matchAll(/^not ok ([1-9]\d?) - /gm) ]
                .map(row => Number(row[1])).filter(n => n <= suites.m4).slice(0, suites.m4) } : {};
        const executor = program === 'docker' ? 'linux-docker' : 'local-lab';
        console.error(JSON.stringify({ executor, name, exit: r.status, timeout: r.error?.code === 'ETIMEDOUT', ...detail }));
    }
    check(ok, name + ' did not finish successfully');
    return r.stdout;
}

function isolated(out, src, dest) {
    check(process.getuid() > 0, 'root runner disallowed');
    const context = path.join(out, 'tools');
    const docker = { PATH: env.PATH, HOME: out, DOCKER_CONFIG: path.join(out, 'docker-config') };
    fs.mkdirSync(context);
    for (const file of [ 'package.json', 'package-lock.json' ]) {
        fs.copyFileSync(path.join(ROOT, file), path.join(context, file));
    }
    for (const file of [ 'Dockerfile', 'preflight.cjs' ]) fs.copyFileSync(path.join(__dirname, file), path.join(context, file));
    const image = run(context, 'trusted tool image', 'docker',
        [ 'build', '-q', '--build-arg', 'GATE_UID=' + process.getuid(), '.' ], docker).trim();
    check(/^sha256:[a-f0-9]{64}$/.test(image), 'missing tool image');
    return (name, args) => run(out, name, 'docker', containerArgs(src, dest, image, name, args), docker);
}

// No checkout, socket, credentials, writable toolchain or Actions command files inside.
// Each command starts fresh. Only the builder gets a writable, initially empty ZIP directory.
function containerArgs(src, dest, image, name, args) {
    const uid = process.getuid();
    check(uid > 0, 'root runner disallowed');
    return [
        'run', '--rm', '--init', '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
        '--user', uid + ':' + process.getgid(), '--memory=6g', '--pids-limit=768', '--shm-size=1g',
        '--tmpfs', '/tmp:rw,exec,nosuid,nodev,size=2g,mode=1777', '-v', src + ':/src:ro', '-v', dest + ':/out:' + (name === 'build' ? 'rw' : 'ro'),
        '-e', 'HOME=/tmp/home', '-e', 'CI=1', '-e', 'M1_HEADLESS=1', '-e', 'M1_OUTPUT=/out', image, 'sh', '-ec',
        'mkdir -m 700 "$HOME" "$XDG_RUNTIME_DIR" /tmp/run; cp -R /src/. /tmp/run; cd /tmp/run; ln -s /tools/node_modules node_modules; exec node "$@"',
        'm3', ...args
    ];
}

// macOS blocks setuid ps inside sandbox-exec. Build an ordinary user-mode
// observer from trusted source in EACH fresh copy, under the very same sandbox.
// No PATH lookup, environment override or prebuilt observer from a trial.
function compileObserver(src, execute) {
    const source = 'm4/engine/mac.c';
    const file = path.join(src, source);
    const trusted = path.join(ROOT, source);
    const binary = path.join(src, 'm4/engine/mac-observe');
    check(fs.lstatSync(file).isFile() && fs.lstatSync(trusted).isFile() &&
        fs.readFileSync(file).equals(fs.readFileSync(trusted)) &&
        !fs.lstatSync(binary, { throwIfNoEntry: false }), 'untrusted Mac observer');
    execute('/usr/bin/clang', [ '-std=c11', '-Wall', '-Wextra', '-Werror', '-O2', source, '-o', binary ]);
    const stat = fs.lstatSync(binary);
    check(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid() &&
        (stat.mode & 0o6000) === 0 && (stat.mode & 0o100) === 0o100, 'invalid Mac observer');
}

// Only for our own synthetic lab fork, never a pull_request or downloaded source.
function local(out, src, dest) {
    const temp = path.join(out, 'tmp');
    fs.mkdirSync(temp);
    fs.cpSync(path.join(ROOT, 'node_modules'), path.join(src, 'node_modules'), { recursive: true, verbatimSymlinks: true });
    const browsers = process.env.PLAYWRIGHT_BROWSERS_PATH ||
        path.join(os.homedir(), process.platform === 'darwin' ? 'Library/Caches' : '.cache', 'ms-playwright');
    const clean = { PATH: path.dirname(process.execPath) + ':' + env.PATH + ':/usr/sbin:/sbin', M1_OUTPUT: dest,
        M1_HEADLESS: '1', HOME: temp, TMPDIR: temp, CI: '1', PLAYWRIGHT_BROWSERS_PATH: browsers };
    // Firefox's own macOS process sandbox cannot be nested. Its upstream fixtures are file: only.
    fs.writeFileSync(path.join(src, 'm3-offline.config.ts'),
        "import config from './playwright.config';\nexport default { ...config, use: { ...config.use, offline: true, " +
        "launchOptions: { proxy: { server: 'http://127.0.0.1:1' } } } };\n", { flag: 'wx' });
    const profile = '(version 1)(allow default)(deny network-outbound)' +
        '(allow network-outbound (remote ip "localhost:*") (remote unix-socket (subpath "/private/tmp"))' +
        '(remote unix-socket (subpath (param "LAB"))))' +
        '(deny file-write* (subpath "/Users"))(allow file-write* (subpath (param "LAB")))';
    return (name, args) => {
        if (name === 'upstream') return run(src, name, process.execPath, [ ...args, '--config=m3-offline.config.ts' ], clean);
        if (process.platform !== 'darwin') return run(src, name, process.execPath, args, clean);
        const sandbox = (program, argv) => run(src, name, '/usr/bin/sandbox-exec',
            [ '-D', 'LAB=' + out, '-p', profile, program, ...argv ], clean);
        if (name === 'm4' || name === 'upgrade') compileObserver(src, sandbox);
        return sandbox(process.execPath, args);
    };
}

function protectedInputs(changes) {
    // A candidate cannot replace the inventory, runner, its imports, policy or dependency sources.
    for (const { path: file } of changes) {
        check(!lintConfig(file) && !/^(?:m[1234]\/|tests\/|playwright\.config\.|\.github\/(?:workflows\/m3-(?:gate|release|sync)\.yml|CODEOWNERS)$|\.gitattributes$|keepassxc-browser\/background\/nacl\.min\.js$)/i.test(file) &&
            !/(^|\/)(?:node_modules|\.npmrc|tsconfig\.json|\.pnp\.)/i.test(file), 'protected gate input changed');
    }
}

function lint(src, merged, execute) {
    // ESLint 10 otherwise searches from each target file. Pin the reviewed file even after the build.
    const config = 'eslint.config.mjs';
    const file = path.join(src, config);
    const trusted = fs.readFileSync(path.join(ROOT, config));
    check(merged.get(config)?.data.equals(trusted) && fs.lstatSync(file).isFile() &&
        fs.readFileSync(file).equals(trusted), 'untrusted lint configuration');
    const report = JSON.parse(execute('lint', [ 'node_modules/eslint/bin/eslint.js', '--no-config-lookup',
        '--config', './' + config, '--no-inline-config', '--no-warn-ignored', 'keepassxc-browser/**/*.js', '--format', 'json' ]));
    const required = new Set([ ...merged.keys() ].filter(p =>
        p.startsWith('keepassxc-browser/') && p.endsWith('.js') && !p.endsWith('.min.js')));
    check(Array.isArray(report) && report.length > 0 && report.every(r => r.errorCount === 0 && r.fatalErrorCount === 0 &&
        required.delete(r.filePath.slice(r.filePath.lastIndexOf('keepassxc-browser/')))) && !required.size, 'incomplete lint');
}

function useDocker(lab, environment) {
    return lab !== true || environment.GITHUB_ACTIONS === 'true';
}

function runCandidate(out, comparison, e, lab, progress = () => {}) {
    check(process.versions.node.split('.')[0] === '24', 'Node 24 required');
    protectedInputs(comparison.changes);
    testInputs(comparison.merged);
    check(!comparison.sensitive.includes('dependencies'), 'dependency source needs a trusted toolchain refresh');
    const src = path.join(out, 'input'), dest = path.join(out, 'output');
    materialize(comparison.merged, src);
    fs.mkdirSync(dest);
    const docker = useDocker(lab, process.env);
    const execute = docker ? isolated(out, src, dest) : local(out, src, dest);
    const platform = docker ? 'linux' : process.platform;
    if (docker) {
        check(execute('preflight', [ '/tools/preflight.cjs' ]).trim() === 'm3-linux-ready', 'container preflight failed');
        console.error('M3 Linux Docker preflight passed');
    }
    const archive = path.join(dest, 'keepassxc-browser_' + e.version + '_chromium.zip');
    const checks = [];
    function record(name, [ passed, skipped = 0 ]) {
        const total = suites[name] - (name === 'm2' && platform === 'linux' ? 1 : 0);
        check(passed === total && skipped === (name === 'upstream' ? 2 : suites[name] - total), 'incomplete ' + name);
        checks.push(receipt(e, name, passed, skipped));
        if (docker && lab) console.error(JSON.stringify({ executor: 'linux-docker', name, passed, skipped }));
        progress({ name, passed, skipped });
    }
    execute('build', [ 'build.js', '--skip-translations' ]);
    check(fs.readdirSync(dest).length === 1, 'unexpected build outputs');
    const observed = inspect(archive, comparison, e.version);
    check(JSON.stringify(observed.sensitive) === JSON.stringify(comparison.sensitive), 're-review unpacked manifest');
    Object.assign(e, observed);
    record('build', [ 1 ]);
    lint(src, comparison.merged, execute);
    record('lint', [ 1 ]);
    record('upstream', upstream(JSON.parse(execute('upstream', [ 'node_modules/@playwright/test/cli.js',
        'test', '--workers=2', '--trace=off', '--retries=0', '--reporter=json' ]))));
    for (const name of [ 'm1', 'm2' ]) {
        const paths = [ ...comparison.merged.keys() ].filter(p => p.startsWith(name + '/tests/') && p.endsWith('.test.cjs')).sort();
        record(name, contracts(name, execute(name, [ '--test', '--test-reporter=tap', ...paths ]), platform));
    }
    for (const name of [ 'chrome', 'privacy', 'forms', 'integration' ]) {
        const script = (name === 'chrome' || name === 'privacy' ? 'm1/' : 'm2/') + name + '.cjs';
        const args = docker && name === 'chrome' ? chromeArgs() : [ script ];
        record(name, whole(name, execute(name, args)));
    }
    // Docker already creates a fresh container for each command. The local
    // synthetic lab must not inherit a writable copy from a preceding suite.
    const runFresh = docker ? execute : (name, args) => {
        const dir = fs.mkdtempSync(path.join(out, 'm4-'));
        try {
            const fresh = path.join(dir, 'input');
            materialize(comparison.merged, fresh);
            return local(dir, fresh, dest)(name, args);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    };
    regression(comparison.merged, runFresh, record, archive, platform, e);
    check(hash(fs.readFileSync(archive)) === e.archiveSha256, 'archive changed during checks');
    fs.rmSync(src, { recursive: true, force: true });
    return { archive, checks };
}

module.exports = { chromeArgs, chromeDiagnostic, compileObserver, containerArgs, integrationDiagnostic, lint, protectedInputs, runCandidate, useDocker };
