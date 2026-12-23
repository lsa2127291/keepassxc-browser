'use strict';

// Optional local control run. Point M1_UPSTREAM_ZIP at the separately built
// official 1.10.5.1 Chromium archive, never at a user's extension directory.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { chromium } = require('@playwright/test');
const { Lab, site, wait } = require('./browser.cjs');
const { createHost } = require('./mock.cjs');
const { nativeManifest } = require('./identity.cjs');

async function control() {
    const tmp=fs.mkdtempSync('/tmp/m1-compare-');
    const host=await createHost(tmp);
    const server=await site();
    let context;
    try {
        const folder=path.join(tmp,'official');
        const profile=path.join(tmp,'profile');
        execFileSync('unzip',['-q',path.resolve(process.env.M1_UPSTREAM_ZIP),'-d',folder]);
        const manifest=JSON.parse(fs.readFileSync(path.join(folder,'manifest.json')));
        assert.equal(manifest.version,'1.10.5.1');
        assert.equal(manifest.name,'KeePassXC-Browser');
        context=await chromium.launchPersistentContext(profile,{channel:'chromium',headless:process.env.M1_HEADLESS==='1',
            args:['--load-extension='+folder,'--disable-extensions-except='+folder]});
        const worker=context.serviceWorkers()[0]||await context.waitForEvent('serviceworker');
        const original=new URL(worker.url()).hostname;
        const hosts=path.join(profile,'NativeMessagingHosts');
        fs.mkdirSync(hosts,{recursive:true});
        const test={...nativeManifest(host.proxy), name:'org.keepassxc.keepassxc_browser',
            allowed_origins:['chrome-extension://'+original+'/']};
        fs.writeFileSync(path.join(hosts,test.name+'.json'),JSON.stringify(test),{flag:'wx'});
        host.locked=true;
        await wait(()=>worker.evaluate(()=>Boolean(page.settings && keepass.clientID)));
        await worker.evaluate(()=>keepass.reconnect());
        await wait(()=>worker.evaluate(()=>keepass.isDatabaseClosed && keepass.isKeePassXCAvailable));
        const home=context.pages()[0];
        await home.goto(server.origin+'/home');
        const ms=[];
        for(let i=0;i<10;i++) {
            const {start}=await Lab.prototype.register.call({context,server,home});
            ms.push(Math.round(performance.now()-start));
        }
        assert.equal(server.posts,10);
        assert.equal(host.writes,0);
        console.log('upstream only', {posts:server.posts,writes:host.writes,clickToCloseMs:ms});
    } finally {
        await context?.close();
        await host.close();
        server.close();
        fs.rmSync(tmp,{recursive:true,force:true});
    }
}
control().catch(e=>{console.error('Control failure',e.name,e.stack?.match(/compare.cjs:\d+/)?.[0]);process.exitCode=1;});
