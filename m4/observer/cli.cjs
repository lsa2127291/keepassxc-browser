'use strict';

// Only the local observer may use this adapter. gh owns account selection,
// authentication and credential storage. No token, arbitrary URL or shell.
const child = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const maxBody = 8 * 1024 * 1024;
const maxHead = 32768;

function executable() {
    if (process.platform === 'win32') {
        const base = process.env.ProgramFiles;
        return base && path.isAbsolute(base) ? path.join(base, 'GitHub CLI', 'gh.exe') : null;
    }
    if (process.platform === 'darwin') {
        return fs.existsSync('/opt/homebrew/bin/gh') ? '/opt/homebrew/bin/gh' : '/usr/local/bin/gh';
    }
    return '/usr/bin/gh';
}

function environment() {
    // Inherit the login user's standard config/keychain locations only.
    // In particular, ignore ambient CI credentials, host overrides and debug flags.
    const env = { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_NO_EXTENSION_UPDATE_NOTIFIER: '1',
        NO_COLOR: '1' };
    for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP']) {
        if (process.env[key]) env[key] = process.env[key];
    }
    return env;
}

// With --include, gh can return useful HTTP headers even on nonzero exit.
// Only propagate the headers needed for validation and rate-limit handling.
function parse(buffer, code) {
    if (code === 'ENOENT' || code === 4) return null;
    const split = buffer.indexOf('\r\n\r\n');
    if (split < 0 || split > maxHead || buffer.length - split - 4 > maxBody) throw Error('Invalid CLI response');
    const lines = buffer.subarray(0, split).toString('ascii').split('\r\n');
    const status = Number(/^HTTP\/[\d.]+ (\d{3})\b/.exec(lines.shift())?.[1]);
    if (status === 401) return null;
    if (!(status === 200 && code === 0 || status >= 400 && status <= 599)) throw Error('CLI request failed');
    const headers = new Headers();
    for (const line of lines) {
        const match = /^(retry-after|x-ratelimit-(?:limit|remaining|reset)|content-length|content-type):\s*(.+)$/i.exec(line);
        if (match) {
            if (headers.has(match[1])) throw Error('Duplicate CLI header');
            headers.set(match[1], match[2]);
        }
    }
    if (status === 200 && !/^application\/json\b/i.test(headers.get('content-type'))) throw Error('Expected JSON');
    return new Response(buffer.subarray(split + 4), { status, headers });
}

async function get(id, suffix, signal) {
    if (!Number.isSafeInteger(id) || id < 1 ||
        (suffix !== '' && !/^\/(?:actions\/|releases\?|pulls[/?]|commits\/)[\w./?=&%+-]+$/.test(suffix)) ||
        suffix.includes('..')) throw Error('Invalid CLI endpoint');
    const bin = executable();
    if (!bin) return null;
    const args = ['api', '--hostname', 'github.com', '--method', 'GET', '--include',
        '-H', 'Accept: application/vnd.github+json', '-H', 'X-GitHub-Api-Version: 2026-03-10',
        'repositories/' + id + suffix];
    const options = { env: environment(), windowsHide: true, shell: false, encoding: 'buffer',
        signal, maxBuffer: maxHead + 4 + maxBody };
    return new Promise((resolve, reject) => {
        child.execFile(bin, args, options, (error, stdout) => {
            try {
                if (error && ![1, 4, 'ENOENT'].includes(error.code)) throw error;
                resolve(parse(stdout, error?.code ?? 0));
            } catch {
                // Child errors may include response data and diagnostics.
                reject(Error('GitHub CLI request failed'));
            }
        });
    });
}

module.exports = { get };
