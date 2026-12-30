'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const store = require('../../../m4/engine/store.cjs');
const updater = require('../../../m4/updater.cjs');

// Only alter synthetic registrations. The real OS volume queries, SQLite
// transaction and watcher startup are used on macOS, without rebooting a host.
const mac = process.platform === 'darwin' ? test : test.skip;
const shifted = id => String(Number(id.split(':')[0]) + 1) + ':' + id.split(':')[1];

async function fixture(t) {
    const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'm5-volume-')));
    t.after(() => fs.rmSync(temp, { recursive: true, force: false }));
    const root = path.join(temp, 'device');
    const profiles = ['test profile', '另一个配置'].map(name => path.join(temp, name));
    for (const file of profiles) fs.mkdirSync(file, { mode: 0o700 });
    await updater.init(root, { profiles });
    const state = change => {
        const db = new DatabaseSync(path.join(root, 'device.sqlite'), { readOnly: !change });
        try {
            const current = JSON.parse(db.prepare('SELECT state FROM device WHERE id=1').get().state);
            if (change) {
                change(current);
                db.prepare('UPDATE device SET state=? WHERE id=1').run(JSON.stringify(current));
            }
            return current;
        } finally {
            db.close();
        }
    };
    const start = () => updater.watch(root, { signal: AbortSignal.abort() });
    return { temp, root, profiles, state, start };
}

mac('A08 watcher restores only previously bound Mac directories after a device number change', async t => {
    const { root, profiles, state, start } = await fixture(t);
    const clean = state();
    assert.equal(clean.macDirectories.length, 3);
    assert.equal(new Set(clean.macDirectories).size, 3);
    state(s => {
        s.identity = shifted(s.identity);
        for (const p of s.profiles) p.identity = shifted(p.identity);
    });
    await assert.rejects(updater.status(root), /device/);
    await assert.rejects(updater.tick(root), /device/);
    await start();
    assert.deepEqual(state(), clean);
    await start();
    assert.deepEqual(state(), clean);
    assert.equal((await updater.tick(root)).unknown, false);
    for (const p of profiles) assert.deepEqual(fs.readdirSync(p), []);
});

mac('A08 a changed volume binding, inode, missing profile or substitute prevents every rebind', async t => {
    const { temp, root, profiles, state, start } = await fixture(t);
    const clean = state();
    for (const mutate of [
        s => { s.macDirectories[0] = '0'.repeat(64); },
        s => { s.macDirectories[2] = s.macDirectories[1]; },
        s => { s.macDirectories.pop(); },
        s => { s.profiles[1].identity += '1'; },
        s => { delete s.macDirectories; }
    ]) {
        const wrong = state(s => {
            Object.assign(s, structuredClone(clean));
            s.identity = shifted(s.identity);
            mutate(s);
        });
        await assert.rejects(start());
        assert.deepEqual(state(), wrong);
    }
    const previous = state(s => {
        Object.assign(s, clean);
        s.identity = shifted(s.identity);
    });
    const moved = path.join(temp, 'renamed');
    fs.renameSync(profiles[1], moved);
    await assert.rejects(start());
    fs.mkdirSync(profiles[1]);
    await assert.rejects(start());
    fs.rmdirSync(profiles[1]);
    fs.symlinkSync(moved, profiles[1]);
    await assert.rejects(start());
    assert.deepEqual(state(), previous);
    assert.throws(() => store.transaction(root, () => {}), /device/);
});

mac('A08 legacy enrollment needs the exact device and profile identities before the first anchor', async t => {
    const { state, start } = await fixture(t);
    const clean = state();
    const wrong = state(s => {
        delete s.macDirectories;
        s.profiles[0].identity = shifted(s.profiles[0].identity);
    });
    await assert.rejects(start());
    assert.deepEqual(state(), wrong);
    state(s => { s.profiles[0].identity = clean.profiles[0].identity; });
    await start();
    assert.deepEqual(state(), clean);
});
