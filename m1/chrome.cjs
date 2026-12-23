'use strict';

delete process.env.DEBUG;
delete process.env.PWDEBUG;

// Use an isolated M2 profile. The packaged extension and mock host
// are tested without any test-only entry point in the shipped package.
const { strict: assert } = require('node:assert');
const fs = require('node:fs');
const { Lab, Toolbar, root, site, wait } = require('./browser.cjs');
const { createHost } = require('./mock.cjs');
const { id } = require('./identity.cjs');
let stage = 'bootstrap';
const sizes = v => {
    const sorted = [ ...v ].sort((a,b) => a-b);
    return [ 0.5, 0.95, 1 ].map(p => Math.round(sorted[Math.ceil(v.length*p)-1]));
};

async function capacity(lab) {
    // Find the real Chrome session quota without changing production code.
    await lab.eval(async () => {
        const area = chrome.storage.session;
        let lo = 0, hi = area.QUOTA_BYTES;
        while (hi - lo > 128) {
            const n = Math.floor((hi + lo) / 2);
            try {
                await area.set({ filler:'x'.repeat(n) });
                lo = n;
            } catch {
                hi = n;
            }
        }
    });
}

async function resources(lab) {
    const { targetInfos } = await lab.session.send('Target.getTargets');
    const worker = targetInfos.find(t => t.type === 'service_worker' && t.url.startsWith(root));
    const channel = new Toolbar(lab.session);
    channel.id = (await lab.session.send('Target.attachToTarget',{ targetId:worker.targetId })).sessionId;
    try {
        await channel.send('HeapProfiler.collectGarbage', {});
        const heap = (await channel.send('Runtime.getHeapUsage', {})).usedSize;
        await channel.send('HeapProfiler.startSampling', { samplingInterval:1024 });
        await lab.metadata();
        const { profile } = await channel.send('HeapProfiler.stopSampling', {});
        return { heap, allocated:profile.samples.reduce((sum, s) => sum+s.size,0) };
    } finally {
        await lab.session.send('Target.detachFromTarget',{ sessionId:channel.id });
    }
}

async function registrationConsent(panel, retry = false) {
    const fields = await panel.evaluate(() => {
        const rows = document.querySelectorAll('#recovery article');
        const controls = rows[0]?.querySelector('.confirmation');
        const inputs = Array.from(controls?.querySelectorAll('input') || []);
        return {
            single: rows.length === 1 && rows[0].dataset.kind === 'register',
            disabled: controls?.querySelector('button')?.disabled,
            untouched: inputs.every(input => input.type === 'checkbox' && !input.checked),
            keys: inputs.map(input => input.dataset.check)
        };
    });
    assert.deepEqual(fields, { single: true, disabled: true, untouched: true,
        keys: retry ? [ 'checked', 'resolved', 'notWritten' ] : [ 'checked' ] });
    await panel.click('我已核实注册成功');
    assert.equal(await panel.evaluate(() =>
        document.querySelector('#recovery article .confirmation button')?.disabled), retry);
}

async function cycles(lab, host, cold, rounds) {
    const accept = [], recovery = [], heap = [], allocated = [], bytes = [];
    const initial = await lab.footprint();
    const startPosts = lab.server.posts;
    const startWrites = host.writes;
    const startEntries = host.entries.length;
    const outcomes = [ 'success','drop','cancel','failed','discard' ];
    const extra = [ 'add','discard','defer','close','lost','expire' ];
    let original = 0, handedOff = 0;
    let writes = 0, adds = 0;
    for (let i=0; i<rounds; i++) {
        const outcome = outcomes[i%outcomes.length];
        const tag = (cold?'cold':'warm') + ' ' + i + ' ' + outcome;
        stage = tag + ' submit';
        host.locked = true;
        await wait(async() => await lab.status()==='locked');
        const signup = await lab.register({ cold });
        await wait(async() => (await lab.metadata()).pending===1);
        accept.push(performance.now()-signup.start);
        bytes.push((await lab.metadata()).bytes);
        await wait(async() => await lab.status()==='locked');
        let livePanel;
        if (i===0) {
            stage = tag + ' locked projection';
            const locked = await lab.panel();
            await locked.has('密码库已锁定');
            assert.ok(!await locked.visible(signup.username) && !await locked.visible(lab.server.origin));
            if (cold) {
                await locked.click('解锁');
                await locked.has('密码库已锁定');
                livePanel=locked;
            } else {
                await locked.close();
            }
        }
        stage = tag + ' restore';
        host.locked = false;
        const start = performance.now();
        let panel = livePanel || await lab.panel();
        await panel.has('确认新增');
        assert.ok(await panel.visible(signup.username) && await panel.visible(lab.server.origin));
        assert.ok(!await panel.visible(signup.password));
        recovery.push(performance.now()-start);
        assert.equal(host.writes, startWrites+writes);
        stage = tag + ' confirm';
        host.outcome = outcome;
        if (outcome !== 'discard') {
            await registrationConsent(panel);
            await panel.click('确认新增');
            await wait(() => host.writes===startWrites+writes+1);
            writes++;
            if (outcome === 'drop' || outcome === 'success') {
                adds++;
                const entry = host.entries.at(-1);
                assert.ok(entry.login===signup.username && entry.password===signup.password &&
                    entry.url===lab.server.origin);
            }
        }
        stage = tag + ' reconcile';
        if (outcome==='success') {
            await panel.has('当前库已查到');
        } else if (outcome==='drop') {
            await panel.close();
            await lab.stopWorker();
            await lab.home.reload();
            await wait(async() => await lab.status()==='ready');
            panel = await lab.panel();
            await panel.has('当前库已查到');
        } else if (outcome==='cancel') {
            await panel.has('写入待核实');
            await panel.click('再核对');
            await panel.has('写入待核实');
            await panel.click('已核查，移除暂存');
        } else if (outcome==='failed' && i===3) {
            await panel.has('明确报告写入失败');
            host.outcome='success';
            await registrationConsent(panel, true);
            await panel.click('我已排除故障');
            assert.ok(await panel.evaluate(() => document.querySelector('#recovery article .confirmation button')?.disabled));
            assert.equal(host.writes,startWrites+writes);
            await panel.click('我已核实上次没有写入');
            await panel.click('确认新增');
            await panel.has('当前库已查到');
            writes++;
            adds++;
            assert.ok(host.entries.at(-1).login===signup.username && host.entries.at(-1).password===signup.password);
        } else {
            if (outcome==='failed') await panel.has('明确报告写入失败');
            await panel.click('放弃');
        }
        await wait(async() => {
            const m = await lab.metadata();
            return m.count===0 && m.alarms===0 && m.requests===0;
        });
        await panel.close();
        if (i % 5 === 4) {
            // Keep all 30 navigation cases. Interleave extra in-document
            // registrations after a warm or newly booted association.
            const choice=extra[Math.floor(i/5)%extra.length];
            stage=tag+' banner '+choice;
            if (cold) {
                await lab.stopWorker();
                await lab.home.reload();
                await wait(async() => await lab.status()==='ready');
            }
            const result=await promptCycle(lab,host,choice);
            original++;
            handedOff+=Number(result.handoff);
            adds+=Number(result.added);
            writes+=Number(result.added);
        }
        assert.equal(host.writes,startWrites+writes);
        assert.equal(host.entries.length,startEntries+adds);
        const m = await lab.metadata();
        const stable = await lab.footprint();
        assert.equal(m.bytes, stable.total);
        assert.equal(stable.total - stable.throttle, initial.fixed);
        assert.equal(host.connections,1);
        stage = tag + ' sample';
        const res = await resources(lab);
        heap.push(res.heap);
        allocated.push(res.allocated);
        if ((i+1)%5===0) console.log('progress', cold?'cold':'warm', i+1);
    }
    assert.equal(lab.server.posts-startPosts,rounds);
    const quiet = await resources(lab);
    const final = await lab.metadata();
    const stable = await lab.footprint();
    assert.ok(!final.alarms && !final.count && !final.requests);
    assert.equal(final.bytes, stable.total);
    assert.equal(final.bytes - stable.throttle, initial.fixed);
    console.log(JSON.stringify({
        cold, rounds, original, handedOff, writes, adds, quiet,
        'accept_ms': sizes(accept), 'recovery_ms': sizes(recovery),
        session: sizes(bytes), after: final.bytes, throttle: stable.throttle,
        'worker_heap': sizes(heap), 'alloc_sample': sizes(allocated),
        first5: sizes(heap.slice(0, 5)), last5: sizes(heap.slice(-5))
    }));
}

async function promptCycle(lab, host, choice) {
    const { originalPrompt }=require('./banner.cjs');
    const before=host.writes;
    host.outcome='success';
    const signup=await lab.register({ stay:true });
    const prompt=await originalPrompt(lab,signup.page);
    const initial=await lab.metadata();
    assert.equal(initial.count,1);
    assert.equal(initial.pending,0);
    const handoff=![ 'add','discard' ].includes(choice);
    const added=[ 'add','close','lost' ].includes(choice);
    if (choice==='close') {
        await signup.page.close();
    } else {
        if (choice==='lost') host.offline=true;
        else if (choice==='expire') await prompt.defer();
        else await prompt[choice]();
        await prompt.gone();
    }
    if (!handoff) {
        // Leave the page present until the explicit banner action completes.
        await wait(async() => (await lab.metadata()).count===0);
        assert.equal(host.writes,before+Number(added));
    }
    if (handoff) {
        await wait(async() => (await lab.metadata()).pending===1);
        assert.equal((await lab.metadata()).expires,initial.expires);
        assert.equal(host.writes,before);
        if (choice==='lost') host.offline=false;
        if (choice==='expire') {
            // Inject time, not state. A stale confirmation must be rejected.
            await lab.advanceAlarm(600001);
        }
        const panel=await lab.panel();
        if (choice==='expire') {
            await wait(async() => (await lab.metadata()).count===0);
            assert.ok(!await panel.visible(signup.username));
        } else {
            await panel.has('确认新增');
            assert.ok(await panel.visible(signup.username));
            if (added) {
                await registrationConsent(panel);
                await panel.click('确认新增');
                await panel.has('当前库已查到');
            } else {
                await panel.click('延长 10 分钟', signup.username);
                await wait(async() => (await lab.metadata()).expires===initial.expires+600000);
                // The worker commits the new revision before the popup receives its fresh grant.
                await wait(() => panel.evaluate(({ account, deadline }) => {
                    const rows = document.querySelectorAll('#recovery article');
                    const row = rows[0];
                    const buttons = row?.querySelectorAll('footer button');
                    return rows.length === 1 && row.checkVisibility() &&
                        row.querySelector('.account')?.textContent === account &&
                        Number(row.querySelector('time')?.dataset.deadline) === deadline &&
                        row.querySelector('footer .status')?.innerText === '已延长一次' &&
                        buttons.length === 1 && buttons[0].textContent === '放弃' &&
                        !buttons[0].disabled && buttons[0].checkVisibility() &&
                        !Array.from(row.querySelectorAll('button')).some(b => b.textContent === '延长 10 分钟');
                }, { account: signup.username, deadline: initial.expires + 600000 }));
                await panel.click('放弃', signup.username);
                // Closing the port before the worker verifies its live popup can cancel this discard.
                await wait(async () => (await lab.metadata()).count === 0 && await panel.evaluate(() =>
                    document.getElementById('recovery')?.hidden && !document.querySelector('#recovery article')));
            }
        }
        await panel.close();
    }
    if (!signup.page.isClosed()) await signup.page.close();
    await wait(async() => {
        const m=await lab.metadata();
        return !m.count && !m.alarms && !m.requests;
    });
    if (choice==='expire') {
        await lab.stopWorker();
        await lab.home.reload();
        await wait(async() => await lab.status()==='ready');
    }
    assert.equal(host.writes,before+Number(added));
    if (added) {
        const entry=host.entries.at(-1);
        assert.ok(entry.login===signup.username && entry.password===signup.password && entry.url===lab.server.origin);
    }
    console.log('original',choice,'sent',Number(added),'handoff',handoff);
    return { added,handoff };
}

async function isolation(lab, host) {
    stage = 'AC-011 authorize private mode in the disposable profile';
    await lab.allowPrivate();
    await wait(async() => await lab.status()==='ready');
    host.locked = true;
    await wait(async() => await lab.status()==='locked');
    stage = 'AC-011 private registration';
    const unlocks = host.unlocks;
    const win = await lab.registerPrivate();
    const expire = () => lab.eval(async() => {
        const data=await chrome.storage.session.get([ 'registration.regular','registration.incognito' ]);
        return [ 'registration.regular','registration.incognito' ].map(key => data[key]?.map(x => x.expiresAt) || []);
    });
    await wait(async() => (await expire())[1].length===1);
    await wait(() => host.unlocks === unlocks + 1);
    assert.equal((await lab.metadata()).count,0);
    const panel=await lab.panel(win);
    await panel.has('待保存 · 1');
    await panel.close();
    await lab.eval(windowId => chrome.windows.remove(windowId),win);
    stage = 'AC-011 two modes plus a worker restart';
    await lab.register();
    await wait(async() => (await lab.metadata()).pending===1);
    await wait(() => host.unlocks === unlocks + 2);
    const before=await expire();
    assert.deepEqual(before.map(list => list.length),[ 1,1 ]);
    await lab.eval(() => chrome.alarms.clearAll());
    await lab.stopWorker();
    await lab.home.reload();
    await wait(async() => (await lab.metadata()).alarms===1);
    assert.deepEqual(await expire(),before);
    const rebuilt = await lab.metadata();
    assert.equal(rebuilt.next, Math.min(...before.flat()) - 120000);
    const both = await lab.footprint({ regular: 1, incognito: 1 });
    assert.equal(both.limits, 2);
    assert.equal(host.unlocks, unlocks + 2);
    const regular=await lab.panel();
    await regular.has('待保存 · 1');
    await regular.close();
    await lab.advanceAlarm(601000);
    const empty=await lab.panel();
    await wait(async() => (await lab.metadata()).alarms===0);
    assert.deepEqual(await expire(),[ [],[] ]);
    await empty.close();
    await lab.stopWorker();
    await lab.home.reload();
    host.locked=false;
    await wait(async() => await lab.status()==='ready');
    assert.equal(host.writes,0);
    console.log('private and regular: 1 each, deadlines preserved across worker stop, alarm rebuilt, expired together');
}

async function faults(lab,host) {
    stage='AC-013 normal prompt';
    const { page } = await lab.register({ stay:true });
    await wait(async() => (await lab.metadata()).count===1);
    const before = await lab.metadata();
    assert.equal(before.pending,0);
    const debug = await lab.context.newCDPSession(page);
    const banner = async () => {
        const { nodes }=await debug.send('DOM.getFlattenedDocument',{ depth:-1,pierce:true });
        return nodes.filter(node => node.attributes?.includes('kpxc-banner-container')).length;
    };
    await debug.send('DOM.enable');
    await wait(async() => await banner()===1);
    stage='AC-013 disconnect';
    host.offline=true;
    await wait(async() => (await lab.metadata()).pending===1 && await banner()===0);
    assert.equal((await lab.metadata()).expires,before.expires);
    await page.close();
    const disconnected=await lab.panel();
    await disconnected.has('连接已断开');
    await disconnected.close();
    stage='AC-010 quota';
    await capacity(lab);
    await lab.register();
    await wait(async() => (await lab.metadata()).warning);
    const full=await lab.metadata();
    assert.equal(full.count,1);
    assert.equal(full.expires,before.expires);
    await lab.eval(() => chrome.storage.session.remove('filler'));
    await lab.eval(() => chrome.alarms.clearAll());
    stage='AC-011 restart';
    await lab.stopWorker();
    await lab.home.reload();
    await wait(async() => (await lab.metadata()).alarms===1);
    await wait(async () => {
        const { next } = await lab.metadata();
        return next > Date.now() && next <= Date.now() + 30000;
    });
    assert.equal((await lab.metadata()).expires,before.expires);
    assert.ok((await lab.metadata()).warning);
    const warning=await lab.panel();
    await warning.has('连接已断开');
    host.offline=false;
    await warning.click('重连');
    await warning.has('确认新增');
    await warning.has('本次未暂存');
    await warning.click('关闭提示');
    await wait(async() => !(await lab.metadata()).warning);
    await warning.close();
    stage='AC-018 high occupancy';
    host.locked=true;
    await wait(async() => await lab.status()==='locked');
    for (let i=1; i<12; i++) {
        await lab.register({ cold:i%2===0 });
        await wait(async() => (await lab.metadata()).pending===i+1);
    }
    const twelve = await lab.metadata();
    const locked=await lab.panel();
    await locked.has('待保存 · 12');
    await locked.close();
    // Force expiry by advancing only the isolated worker clock.
    await lab.advanceAlarm(601000);
    const empty=await lab.panel();
    await wait(async() => (await lab.metadata()).count===0 && (await lab.metadata()).alarms===0);
    await empty.close();
    assert.equal(host.writes,0);
    await lab.stopWorker();
    await lab.home.reload();
    host.locked=false;
    await wait(async() => await lab.status()==='ready');
    console.log('quota refused, warning and expiry restored, banner transferred, 12 items bytes',twelve.bytes);
}

async function run() {
    const tmp = fs.mkdtempSync('/tmp/kp-m2-');
    let lab, host, server;
    try {
        host = await createHost(tmp);
        server = await site();
        lab = new Lab(tmp,host.proxy,server);
        await lab.launch();
        const version = await lab.session.send('Browser.getVersion');
        console.log('loaded',version.product,id);
        assert.equal(await lab.status(),'unpaired');
        // Exercise the real unpaired recovery button and explicit discard.
        await lab.register();
        await wait(async() => (await lab.metadata()).pending===1);
        const unpaired=await lab.panel();
        await unpaired.has('前往关联');
        await unpaired.click('前往关联');
        await unpaired.has('确认新增');
        await unpaired.click('放弃');
        await wait(async() => (await lab.metadata()).count===0);
        await unpaired.close();
        assert.equal(await lab.status(),'ready');
        const rounds=Number(process.env.M1_ROUNDS || 30);
        assert.ok(Number.isSafeInteger(rounds) && rounds > 0);
        await isolation(lab,host);
        await faults(lab,host);
        for (const cold of [ false,true ]) await cycles(lab,host,cold,rounds);
        console.log(rounds < 30 ? 'PROBE' : 'PASS', { posts:server.posts,writes:host.writes,reads:host.reads,entries:host.entries.length });
    } finally {
        try {
            await lab?.close();
        } finally {
            server?.close();
            try {
                await host?.close();
            } finally {
                fs.rmSync(tmp,{ recursive:true,force:true });
            }
        }
    }
}
run().catch(error => {
    console.error('FAIL',stage,error.name,error.stack?.split('\n').filter(l => l.includes('/m1/')).map(l => l.match(/\.cjs:\d+/)?.[0]));
    process.exitCode=1;
});
