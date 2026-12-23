'use strict';

const { createHash } = require('node:crypto');
const { crc32, inflateRawSync } = require('node:zlib');
const identity = require('../../m1/identity.cjs');

function check(ok, reason) {
    if (!ok) throw new Error(reason);
}
const sha256 = data => createHash('sha256').update(data).digest('hex');
const MAX_BYTES = 32 * 1024 * 1024;

// Only public, reviewed build inputs belong here. Never echo a match or a filename.
function publicOnly(data) {
    const text = data.toString('latin1');
    check(!/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|SQLite format 3\x00|\x03\xd9\xa2\x9a[\x65-\x67]\xfb\x4b\xb5/i.test(text)
        && !/(?<![\w.-])(?:\/Users\/|\/home\/|[a-z]:[\\/]+Users[\\/]+)[^/\\\s]+|otpauth:\/\/|https?:\/\/[^\s/:]+:[^\s/]+@/i.test(text)
        && !/\b(?:gh[pousr]_|github_pat_|sk-[a-z0-9]+-|AKIA)[a-z0-9_-]{12,}|\b(?:authorization["']?\s*[:=]\s*["']?basic|bearer)\s+[a-z0-9._~+/=-]{12,}/i.test(text)
        && !/\b(?:password|passwd|passphrase|username|secret|private[_-]?key|api[_-]?key|(?:access[_-]?)?token)\b["']?\s*[:=]\s*["'][^"'\r\n]+["']/i.test(text),
    'private-material');
}

// The two builders use Info-ZIP and libarchive. Accept only their simple ZIP32
// layout, without extraction to disk, links, alternate paths or hidden payloads.
function unzip(zip) {
    const u16 = i => zip.readUInt16LE(i);
    const u32 = i => zip.readUInt32LE(i);
    const end = zip.length - 22;
    check(end >= 0 && zip.length <= MAX_BYTES && u32(end) === 0x06054b50 && u32(end + 4) === 0 &&
        !u16(end + 20) && u16(end + 8) === u16(end + 10) && u16(end + 10) <= 2048, 'zip-envelope');
    const start = u32(end + 16);
    check(start + u32(end + 12) === end, 'zip-size');
    function extra(pos, len) {
        const limit = pos + len;
        const seen = new Set();
        while (pos < limit) {
            const tag = u16(pos), size = u16(pos + 2);
            check(!seen.has(tag) && ((tag === 0x5455 && [5, 9, 13].includes(size) && zip[pos + 4] <= 7) ||
                (tag === 0x7875 && size === 11 && zip[pos + 4] === 1 && zip[pos + 5] === 4 && zip[pos + 10] === 4)),
            'zip-extra');
            seen.add(tag);
            pos += 4 + size;
        }
        check(pos === limit, 'zip-extra-size');
    }

    const files = new Map(), names = new Set(), directories = [];
    let c = start, l = 0, total = 0;
    for (let i = 0; i < u16(end + 10); ++i) {
        check(u32(c) === 0x02014b50 && u32(l) === 0x04034b50 && u32(c + 42) === l &&
            !u16(c + 32) && !u16(c + 34), 'zip-record');
        const flags = u16(c + 8), method = u16(c + 10), crc = u32(c + 16);
        const packed = u32(c + 20), size = u32(c + 24), n = u16(c + 28), mode = u16(c + 40);
        const name = zip.toString('latin1', c + 46, c + 46 + n);
        const dir = name.endsWith('/');
        check(/^(?:[\w-]+\/)*(?:[\w-]+(?:\.[\w-]+)*\/?)$/.test(name) && n <= 240 &&
            !names.has(name.toLowerCase().replace(/\/$/, '')) && (mode >> 12) === (dir ? 4 : 8), 'zip-name');
        names.add(name.toLowerCase().replace(/\/$/, ''));
        check(!((flags & ~0x80e) || (method !== 0 && method !== 8)) && u16(l + 6) === flags &&
            u16(l + 8) === method && u16(l + 26) === n && zip.toString('latin1', l + 30, l + 30 + n) === name,
        'zip-local');
        extra(c + 46 + n, u16(c + 30));
        extra(l + 30 + n, u16(l + 28));
        const offset = l + 30 + n + u16(l + 28);
        total += size;
        check(total <= MAX_BYTES && offset + packed <= start && (dir ? !size && !packed : size > 0), 'zip-bounds');
        const payload = zip.subarray(offset, offset + packed);
        const decoded = method === 8 && inflateRawSync(payload, { maxOutputLength: size, info: true });
        const data = decoded ? decoded.buffer : payload;
        check(data.length === size && crc32(data) === crc && (!decoded || decoded.engine.bytesWritten === packed),
            'zip-content');
        const descriptor = flags & 8;
        const p = descriptor ? offset + packed + 4 : l + 14;
        check(!descriptor || [crc, packed, size].every((value, j) => [0, value].includes(u32(l + 14 + j * 4))),
            'zip-local-size');
        check((!descriptor || u32(p - 4) === 0x08074b50) && u32(p) === crc &&
            u32(p + 4) === packed && u32(p + 8) === size, 'zip-descriptor');
        l = offset + packed + (descriptor ? 16 : 0);
        c += 46 + n + u16(c + 30);
        if (dir) {
            directories.push(name);
            continue;
        }
        check(/\.(?:js|html|css|svg|png|json|woff2)$/.test(name) &&
            !/(?:^|\/)(?:history|cookies|bookmarks|passwords?|profile|preferences|login[ _-]?data|secrets?|personal|vault|keyfile|private)(?:[.\/-]|$)/i.test(name), 'zip-file');
        publicOnly(data);
        files.set(name, { data, mode: mode & 0o111 ? '100755' : '100644' });
    }
    check(c === end && l === start && directories.every(d => [...files.keys()].some(f => f.startsWith(d))), 'zip-end');
    return files;
}

// Git object IDs are used for compatibility with the lab repository.
// The actual artifact and signed evidence additionally use SHA-256.
function gitId(type, data) {
    return createHash('sha1').update(type + ' ' + data.length + '\0').update(data).digest('hex');
}
function extensionTree(files) {
    const root = new Map();
    for (const [name, file] of files) {
        const parts = name.split('/'), leaf = parts.pop();
        let dir = root;
        for (const part of parts) {
            if (!dir.has(part)) dir.set(part, new Map());
            dir = dir.get(part);
        }
        check(!dir.has(leaf), 'zip-duplicate');
        dir.set(leaf, file);
    }
    function tree(dir) {
        const items = [];
        for (const [name, value] of dir) {
            const folder = value instanceof Map;
            const id = folder ? tree(value) : gitId('blob', value.data);
            items.push([name + (folder ? '/' : ''), Buffer.concat([
                Buffer.from((folder ? '40000' : value.mode) + ' ' + name + '\0'), Buffer.from(id, 'hex')
            ])]);
        }
        items.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
        return gitId('tree', Buffer.concat(items.map(item => item[1])));
    }
    return tree(root);
}

function inspect(bytes, version) {
    const files = unzip(bytes);
    const raw = files.get('manifest.json').data;
    const manifest = JSON.parse(raw);
    const client = files.get('background/client.js').data.toString('utf8');
    const assignments = client.match(/keepassClient\.nativeHostName\s*=(?!=)/g);
    check(manifest.manifest_version === 3 && manifest.version === version && !('update_url' in manifest) &&
        identity.extensionId(manifest.key) === identity.id && Array.isArray(manifest.permissions) &&
        ['nativeMessaging', 'alarms'].every(p => manifest.permissions.includes(p)) &&
        assignments?.length === 1 && client.includes("keepassClient.nativeHostName = '" + identity.host + "';"),
    'identity');
    return { archiveSha256: sha256(bytes), extensionTree: extensionTree(files), files: files.size,
        manifestSha256: sha256(raw), id: identity.id, host: identity.host };
}

module.exports = { check, gitId, inspect, publicOnly, sha256, unzip, MAX_BYTES };
