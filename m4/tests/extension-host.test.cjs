'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { id } = require('../../m1/identity.json');
const { report, view, serve } = require('../host.cjs');

const args = [os.tmpdir(), 'chrome-extension://' + id + '/'];
const version = require('../../package.json').version;
const allow = { type: 'permission', allowed: true };
const health = { type: 'health', version, ready: true, desktop: 'locked' };
const result = { checkedAt: null, issues: [{ code: 'conflict', url: 'https://github.com/example/project/pull/3' }] };

function frame(data) {
    const body = Buffer.from(typeof data === 'string' ? data : JSON.stringify(data));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    return Buffer.concat([header, body]);
}

test('C-008 • native process accepts only C-001 Chrome origins and exact framed messages', async () => {
    const packet = frame(allow);
    const replies = [], received = [];
    const output = { write: bytes => replies.push(bytes) };
    const send = (argv, chunks) => serve(argv, Readable.from(chunks), output, async (...data) => {
        received.push(data);
        await new Promise(setImmediate);
        return result;
    });
    for (const argv of [[], ['relative', args[1]], [args[0], args[1].slice(0, -1)],
        [args[0], args[1] + 'documents'], [args[0], 'chrome-extension://' + 'a'.repeat(32) + '/'],
        [...args, '--parent-window=1', 'extra'], [...args, '--unknown=1']]) {
        await assert.rejects(send(argv, [packet]));
    }
    const excess = Buffer.alloc(4);
    excess.writeUInt32LE(0xffffffff);
    for (const bytes of [Buffer.alloc(4), excess, packet.subarray(0, 3), packet.subarray(0, -1),
        Buffer.concat([packet, packet]), frame('invalid'), frame({ ...allow, detail: 1 }),
        frame('{"type":"permission","allowed":false,"allowed":true}')]) {
        await assert.rejects(send(args, [bytes]));
    }
    assert.deepEqual([received.length, replies.length], [0, 0]);
    await send([...args, '--parent-window=0'], Array.from(packet, value => Buffer.from([value])));
    await send(args, [frame(health)]);
    assert.deepEqual(received, [[args[0], allow], [args[0], health]]);
    assert.deepEqual(replies, [frame(result), frame(result)]);
});

test('C-008 • permission cannot carry another field or double as health, versions and desktop state are bounded', () => {
    for (const allowed of [true, false]) assert.deepEqual(report({ ...allow, allowed }), { ...allow, allowed });
    for (const desktop of ['locked', 'unpaired', 'ok', 'unavailable']) {
        for (const ready of [true, false]) {
            const data = { ...health, ready, desktop };
            assert.deepEqual(report(data), data);
        }
    }
    for (const data of [null, [], {}, { ...allow, allowed: 0 }, { ...allow, count: 0 }, { ...allow, mode: false },
        { ...health, ready: 'yes' }, { ...health, allowed: true }, { ...health, desktop: 'other' },
        { ...health, reason: 12 }, { ...allow, type: 'health' }]) assert.throws(() => report(data));
    for (const version of ['0.0', '1.00', '1.2-rc', '1.2.3.4.5', '9.65536', false, 3]) {
        assert.throws(() => report({ ...health, version }));
    }
});

test('C-008 • views reject untrusted URLs, extra local information, unknown reasons and impossible timestamps', () => {
    assert.deepEqual(view(result), result);
    const valid = { checkedAt: 0, issues: ['conflict', 'checks', 'sync', 'install', 'recovery', 'repair', 'stopped',
        'unreachable', 'offline', 'approval', 'installable'].map(code => ({ code })) };
    assert.deepEqual(view(valid), valid);
    const base = 'https://github.com/example/project';
    for (const url of [base + '/actions/runs/1', base + '/actions/runs/1/job/2', base + '/pull/1']) {
        const item = { ...result, issues: [{ code: 'checks', url }] };
        assert.deepEqual(view(item), item);
    }
    for (const url of ['javascript:void(0)', base + '/pull/1?x=2', base + '/pull/2#url',
        'https://github.com.evil.invalid/a/b/pull/1', 'https://github.com/a/../pull/2',
        base + '/actions/runs/0', base + '/compare/1', base + '/issues/8', false, null]) {
        assert.throws(() => view({ ...result, issues: [{ code: 'checks', url }] }));
    }
    for (const item of [{ ...result, mode: 'base' }, { ...result, checkedAt: -1 }, { ...result, checkedAt: Infinity },
        { ...result, issues: [{ code: 'random' }] }, { ...result, issues: [{ code: 'install', reason: 3 }] },
        { ...result, issues: Array(129).fill({ code: 'install' }) }]) assert.throws(() => view(item));
});

test('C-008 • real stdin held open, one binary reply and zero stderr on invalid frames or updater failure', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maintenance-host-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    for (const folder of ['m1', 'm4']) fs.mkdirSync(path.join(dir, folder));
    for (const name of ['m1/identity.json', 'm4/host.cjs']) {
        fs.copyFileSync(path.join(__dirname, '../..', name), path.join(dir, name));
    }
    fs.writeFileSync(path.join(dir, 'm4/updater.cjs'), [
        'exports.exchange = async (_root, value) => {',
        '    await new Promise(setImmediate);',
        '    if (!value.allowed) throw new Error("private OS message");',
        '    return ' + JSON.stringify(result) + ';',
        '};'
    ].join('\n'));
    for (const value of [allow, { ...allow, allowed: false }, { ...allow, payload: crypto.randomUUID() }]) {
        const proc = spawn(process.execPath, [path.join(dir, 'm4/host.cjs'), dir, args[1]], { timeout: 5000 });
        const out = [];
        let errors = 0;
        proc.stdout.on('data', chunk => out.push(chunk));
        proc.stderr.on('data', chunk => { errors += chunk.length; });
        const closing = new Promise(resolve => proc.once('close', resolve));
        proc.stdin.write(frame(value));
        assert.equal(await closing, value === allow ? 0 : 1);
        assert.equal(errors, 0);
        assert.deepEqual(Buffer.concat(out), value === allow ? frame(result) : Buffer.alloc(0));
    }
});
