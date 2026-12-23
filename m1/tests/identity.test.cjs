'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const {id, host, extensionId, nativeManifest, canLoad} = require('../identity.cjs');

test('AC-001 • two independent builds contain the actual Chromium identity and no test material', () => {
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'m1-manifest-'));
    try {
        for (const seq of ['first','second']) {
            const dest = path.join(tmp,seq);
            execFileSync(process.execPath,['build.js','--skip-translations'],{env:{...process.env,M1_OUTPUT:dest}});
            const zip=path.join(dest, fs.readdirSync(dest).find(file=>file.endsWith('_chromium.zip')));
            const entries=execFileSync('unzip',['-Z1',zip],{encoding:'utf8'}).trim().split('\n');
            assert.equal(entries.filter(e=>e==='manifest.json').length,1);
            assert.ok(entries.every(e=>!/(^|\/)(?:\.\.|tests|m1|\.git|node_modules)\/|\.(?:pem|kdbx|keyx?|log|har|zip|crx)$|^\//i.test(e)));
            const unpack = path.join(dest,'unpacked');
            execFileSync('unzip',['-q',zip,'-d',unpack]);
            const manifest = JSON.parse(fs.readFileSync(path.join(unpack,'manifest.json')));
            assert.deepEqual(manifest, require('../../dist/manifest_chromium.json'));
            assert.equal(manifest.minimum_chrome_version,'124');
            assert.equal(manifest.incognito,'spanning');
            assert.equal(manifest.manifest_version,3);
            assert.deepEqual(manifest.permissions, ['activeTab','clipboardWrite','contextMenus',
                'cookies','nativeMessaging','notifications','offscreen','storage','tabs',
                'webNavigation','webRequest','webRequestAuthProvider','alarms']);
            assert.equal(extensionId(manifest.key),id);
            assert.notEqual(id,'oboonakemofpalcgghocfoadofidjkkk');
            const client = fs.readFileSync(path.join(unpack,'background/client.js'),'utf8');
            assert.ok(client.includes("keepassClient.nativeHostName = '"+host+"'"));
            const files = entries.filter(e=>!e.endsWith('/'));
            assert.ok(files.includes(manifest.background.service_worker) && files.includes('offscreen/dispatch.js'));
            for (const file of files) {
                const data = fs.readFileSync(path.join(unpack,file));
                assert.ok(!/BEGIN [\w ]*PRIVATE KEY|\/Users\/[^/]+\/Library\/|chrome-extension:\/\/oboonakemofpalcgghocfoadofidjkkk/.test(data.toString()));
                assert.ok(data.equals(fs.readFileSync(path.resolve('keepassxc-browser',file))));
            }
        }
        const native = nativeManifest(path.join(tmp,'keepassxc-proxy'));
        assert.equal(native.name,host);
        assert.deepEqual(native.allowed_origins,['chrome-extension://'+id+'/']);
        assert.throws(()=>nativeManifest('../proxy'));
    } finally {
        fs.rmSync(tmp,{recursive:true,force:true});
    }
});

test('AC-001 • refuse missing or restrictive policy without modifying the official state', () => {
    const allowed={developerMode:true, unpackedAllowed:true, nativeAllowed:true, officialEnabled:false};
    assert.equal(canLoad(allowed),true);
    for (const k of Object.keys(allowed)) {
        for (const value of [!allowed[k], undefined]) {
            const input=Object.freeze({...allowed,[k]:value});
            assert.equal(canLoad(input),false);
            assert.equal(input.officialEnabled,k==='officialEnabled'?value:false);
        }
    }
});
