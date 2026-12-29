'use strict';

// C-008 • Chrome launches node host.cjs <absolute root> <chrome-extension://ID/>
// [--parent-window=N] for org.keepassxc.browser_maintenance. Only the C-001
// extension is allowed. One sendNativeMessage request per process, one reply.
// No standing native port holds the MV3 worker alive. No unsolicited messages.
//
// await require('./updater.cjs').exchange(root, report) -> view
// report is exactly one of
//   {type: 'permission', allowed: boolean}
//   {type: 'health', version: <manifest.version>, ready: boolean,
//    desktop: 'ok' | 'locked' | 'unavailable' | 'unpaired'}
// A health receipt, even ready:true, never confers permission. A permission
// sample never permits replacement while Chrome is running. The updater owns
// serialization across processes, freshness and independent natural-exit checks.
// view = {checkedAt: <Unix ms> | null, issues: [{code, url?}]}
// code: conflict, checks, sync, install, recovery, repair, stopped, unreachable,
// offline, approval or installable. URLs only point to public GitHub PRs/runs.
// Any protocol, transport or exchange failure yields no usable reply.

const path = require('node:path');
const { id } = require('../m1/identity.json');

const codes = new Set(['conflict', 'checks', 'sync', 'install', 'recovery', 'repair',
    'stopped', 'unreachable', 'offline', 'approval', 'installable']);
const details = /^https:\/\/github\.com\/[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/(?!\.{1,2}\/)[\w.-]{1,100}\/(?:pull\/[1-9]\d{0,15}|actions\/runs\/[1-9]\d{0,15}(?:\/(?:job|attempts)\/[1-9]\d{0,15})?)$/;
const fields = (value, names) => value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));

function report(value) {
    if (fields(value, ['type', 'allowed']) && value.type === 'permission' && typeof value.allowed === 'boolean') {
        return { type: 'permission', allowed: value.allowed };
    }
    if (fields(value, ['type', 'version', 'ready', 'desktop']) && value.type === 'health' &&
        typeof value.version === 'string' && /^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){0,3}$/.test(value.version) &&
        value.version.split('.').every(part => Number(part) < 65536) && value.version.split('.').some(Number) &&
        typeof value.ready === 'boolean' && ['ok', 'locked', 'unavailable', 'unpaired'].includes(value.desktop)) {
        return { type: 'health', version: value.version, ready: value.ready, desktop: value.desktop };
    }
    throw new Error('Invalid maintenance report');
}

function view(value) {
    if (!fields(value, ['checkedAt', 'issues']) || !(value.checkedAt === null ||
        (Number.isSafeInteger(value.checkedAt) && value.checkedAt >= 0 && value.checkedAt <= 8640000000000000)) ||
        !Array.isArray(value.issues) || value.issues.length > 128) {
        throw new Error('Invalid maintenance view');
    }
    const issues = value.issues.map(item => {
        if (codes.has(item?.code)) {
            if (fields(item, ['code'])) return { code: item.code };
            if (fields(item, ['code', 'url']) && typeof item.url === 'string' && details.test(item.url)) {
                return { code: item.code, url: item.url };
            }
        }
        throw new Error('Invalid maintenance issue');
    });
    return { checkedAt: value.checkedAt, issues };
}

// Chrome on the supported platforms uses a little-endian 32-bit byte count.
// Bound the buffer even for a fragmented header. Do not wait for stdin EOF:
// Chrome keeps its end open until the reply has arrived.
async function read(input) {
    const packet = Buffer.alloc(1028);
    let offset = 0;
    for await (const chunk of input.iterator({ destroyOnReturn: false })) {
        if (offset + chunk.length > packet.length) break;
        offset += chunk.copy(packet, offset);
        if (offset < 4) continue;
        const size = packet.readUInt32LE(0);
        if (size === 0 || size > packet.length - 4 || offset > size + 4) break;
        if (offset === size + 4) {
            const body = new TextDecoder('utf-8', { fatal: true }).decode(packet.subarray(4, offset));
            const value = JSON.parse(body);
            // Chrome serializes these small ASCII-only objects as compact
            // JSON. Reject duplicate fields instead of taking the last one.
            if (JSON.stringify(value) !== body) break;
            return report(value);
        }
    }
    throw new Error('Invalid native frame');
}

async function serve(args, input, output, exchange) {
    const [root, origin, parent] = args;
    if (!path.isAbsolute(root) || origin !== 'chrome-extension://' + id + '/' ||
        !(args.length === 2 || (args.length === 3 && /^--parent-window=\d+$/.test(parent)))) {
        throw new Error('Invalid native invocation');
    }
    const message = await read(input);
    // End our half without the AbortError emitted by an early async-iterator
    // return. Chrome still has the writable half open at this point.
    input.destroy();
    const result = view(await exchange(root, message));
    const body = Buffer.from(JSON.stringify(result));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    output.write(Buffer.concat([header, body]));
}

module.exports = { report, view, serve };

if (require.main === module) {
    // A stuck pipe must not pin a browser worker. Chrome logs host stderr,
    // so even a parsing exception or an OS error must stay off both streams.
    const fail = () => process.exit(1);
    process.stdin.on('error', fail);
    process.stdout.on('error', fail);
    setTimeout(fail, 10000).unref();
    serve(process.argv.slice(2), process.stdin, process.stdout,
        (root, message) => require('./updater.cjs').exchange(root, message)).catch(fail);
}
