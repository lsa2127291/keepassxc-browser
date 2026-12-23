'use strict';
// Runs in the isolated Linux image, before any candidate command. No checkout imports or external network.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
let stage = 21;

async function probe() {
    assert.equal(process.platform, 'linux');
    assert.equal(process.versions.node.split('.')[0], '24');
    const user = os.userInfo();
    assert.ok(user.uid > 0 && user.uid === process.getuid());
    assert.equal(user.homedir, process.env.HOME);
    stage = 22;
    assert.equal(os.tmpdir(), '/tmp');
    for (const dir of [ process.env.HOME, process.env.XDG_RUNTIME_DIR ]) {
        const stat = fs.statSync(dir);
        assert.ok(stat.isDirectory() && stat.uid === user.uid && (stat.mode & 0o777) === 0o700);
        fs.accessSync(dir, fs.constants.W_OK);
    }
    stage = 23;
    const { chromium, firefox } = require('playwright');
    for (const browser of [ chromium, firefox ]) {
        const file = browser.executablePath();
        assert.ok(file.startsWith('/browsers/'));
        fs.accessSync(file, fs.constants.X_OK);
    }
    stage = 24;
    assert.ok(Object.values(os.networkInterfaces()).flat().every(ip => ip.internal));
    const dir = fs.mkdtempSync('/tmp/m3-net-');
    try {
        await probeSockets(dir);
        console.log('m3-linux-ready');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

async function probeSockets(dir) {
    // Like m1/mock.cjs, start an executable proxy from tmpfs and connect to a private Unix socket.
    // Also prove that the in-container test site can use IPv4 loopback without a host network.
    stage = 25;
    const proxy = path.join(dir, 'proxy');
    fs.writeFileSync(proxy, '#!' + process.execPath + '\n' +
        "require('node:net').connect(JSON.parse(process.argv[2])).pipe(process.stdout);\n", { mode: 0o700 });
    for (const target of [ path.join(dir, 's'), { host: '127.0.0.1', port: 0 } ]) {
        const server = net.createServer(socket => socket.end('ready'));
        server.listen(target);
        await once(server, 'listening');
        try {
            const address = typeof target === 'string' ? target : { ...target, port: server.address().port };
            const result = await promisify(execFile)(proxy, [ JSON.stringify(address) ], { env: {}, timeout: 10000 });
            assert.equal(result.stdout, 'ready');
        } finally {
            server.close();
        }
        stage = 26;
    }
}

if (require.main === module) probe().catch(() => { process.exitCode = stage; });
module.exports = { probeSockets };
