'use strict';

// Run after the private Chrome, monitor and desktop have exited. Scan only
// their disposable roots. No paths, lines, credential hashes or matches leave
// this process. The archive is also inspected as expanded, authenticated bytes.
const fs = require('node:fs');
const path = require('node:path');
const { bind, check, need, directory, emit } = require('./kit.cjs');

function scan(root, markers) {
    need(markers.length && markers.every(x => typeof x === 'string' && x.length >= 12), 'privacy-controls');
    const probes = markers.flatMap(value => [Buffer.from(value), Buffer.from(value, 'utf16le')]);
    const overlap = Math.max(...probes.map(x => x.length)) - 1;
    const buf = Buffer.allocUnsafe(256 * 1024 + overlap);
    const contains = bytes => probes.some(p => bytes.includes(p));
    check(contains(Buffer.from(markers[0])) && contains(Buffer.from(markers[0], 'utf16le')), 'privacy-control');
    let files = 0, hits = 0;
    function walk(dir) {
        for (const entry of fs.readdirSync(directory(dir), { withFileTypes: true })) {
            const file = path.join(dir, entry.name);
            if (entry.isDirectory()) { walk(file); continue; }
            need(entry.isFile(), 'privacy-link');
            const current = bind(file);
            const fd = fs.openSync(current(), 'r');
            try {
                const stat = fs.fstatSync(fd);
                need(stat.isFile() && stat.nlink === 1 && stat.size <= 512 * 1024 * 1024, 'privacy-object');
                let offset = 0, carry = 0, found = false;
                while (offset < stat.size) {
                    const n = fs.readSync(fd, buf, carry, Math.min(buf.length - carry, stat.size - offset), offset);
                    need(n > 0, 'privacy-read');
                    const data = buf.subarray(0, carry + n);
                    found ||= contains(data);
                    carry = Math.min(overlap, data.length);
                    data.copy(buf, 0, data.length - carry);
                    offset += n;
                }
                current();
                files++;
                if (found) hits++;
            } finally { fs.closeSync(fd); }
        }
    }
    try { walk(root); }
    finally { buf.fill(0); for (const probe of probes) probe.fill(0); }
    return { files, hits };
}

function audit(run) {
    run.assertOwn();
    need(!run.live.size, 'privacy-process-in-use');
    if (!run.samples.length) return;
    const profile = scan(run.profile, run.samples);
    const updater = scan(run.root, run.samples);
    need(profile.files > 0 && updater.files > 0, 'privacy-empty');
    emit('disk-scan', { profile, updater, markers: run.samples.length, positiveControl: true });
    check(profile.hits === 0 && updater.hits === 0, 'persistent-marker');
}

module.exports = { scan, audit };
