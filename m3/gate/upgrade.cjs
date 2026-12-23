'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { hash } = require('./policy.cjs');

// A lab-only switch/rollback model. No updater, device, browser restart or installed files.
function exercise(out, archive, expected) {
    const dir = path.join(out, 'upgrade-lab');
    fs.mkdirSync(dir);
    const active = path.join(dir, 'active');
    const backup = path.join(dir, 'backup');
    const previous = Buffer.from('previous-lab-version');
    fs.writeFileSync(active, previous);
    let passed = 0;
    function switchIfSafe(ready, confirm, digest) {
        if (ready !== true || hash(fs.readFileSync(archive)) !== digest || confirm() !== true) return false;
        fs.renameSync(active, backup);
        fs.copyFileSync(archive, active);
        return true;
    }
    try {
        for (const busy of [ undefined, false ]) assert.equal(switchIfSafe(busy, () => true, expected), false);
        assert.deepEqual(fs.readFileSync(active), previous);
        passed++;
        assert.equal(switchIfSafe(true, () => false, expected), false); // submission won the race
        assert.equal(switchIfSafe(true, () => true, hash(previous)), false);
        assert.deepEqual(fs.readFileSync(active), previous);
        passed++;
        assert.equal(switchIfSafe(true, () => true, expected), true);
        assert.equal(hash(fs.readFileSync(active)), expected);
        assert.deepEqual(fs.readFileSync(backup), previous);
        passed++;
        const health = (elapsed, ready, reloaded) => {
            if (ready || elapsed < 60000) return ready ? 'ready' : 'waiting';
            if (fs.existsSync(backup)) fs.renameSync(backup, active);
            return reloaded ? 'recovered' : 'pending-reload';
        };
        assert.equal(health(59999, false, false), 'waiting');
        assert.equal(hash(fs.readFileSync(active)), expected);
        assert.equal(health(60000, false, false), 'pending-reload');
        assert.deepEqual(fs.readFileSync(active), previous);
        assert.equal(health(60001, false, true), 'recovered');
        return passed + 1;
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}
module.exports = { exercise };
