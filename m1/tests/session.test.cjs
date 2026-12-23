'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const sources = [ 'pendingState', 'saveDecision', 'pendingSession' ].map(name =>
    readFileSync(join(__dirname, '../../keepassxc-browser/background', name + '.js'), 'utf8')).join('\n');
const start = 1700000000000;
const alarm = 'registration-expiry';
const submission = {
    id: 'a'.repeat(32), mode: 'regular', route: 'pending', tabId: 17, documentId: 'original', frameId: 0,
    origin: 'https://site.invalid:8888', topOrigin: 'https://site.invalid:8888',
    username: 'fixture', password: 'test-only'
};

// Each boot creates a new worker realm. Only the storage.session mock survives
// termination. Alarm and timer delivery are independent of this realm's clock.
async function fixture() {
    const env = {
        now: start, data: {}, events: [], messages: [], alarms: new Map(), timers: new Map(),
        rejectWrite: () => false
    };

    const chrome = {
        storage: {
            session: {
                async setAccessLevel({ accessLevel }) {
                    env.events.push(accessLevel);
                },
                async get(keys) {
                    const pairs = keys.filter(key => Object.hasOwn(env.data, key)).map(key => [ key, env.data[key] ]);
                    return structuredClone(Object.fromEntries(pairs));
                },
                async set(update) {
                    const key = Object.keys(update)[0];
                    if (env.rejectWrite(key)) {
                        throw new Error('quota');
                    }
                    if (env.pause) {
                        const { entered, resume } = env.pause;
                        delete env.pause;
                        entered.resolve();
                        await resume.promise;
                    }
                    Object.assign(env.data, structuredClone(update));
                    env.events.push('committed:' + key);
                },
                async remove(key) {
                    delete env.data[key];
                }
            }
        },
        alarms: {
            onAlarm: { addListener: listener => env.listeners.push(listener) },
            async create(name, { when }) { env.alarms.set(name, when); },
            async clear(name) { env.alarms.delete(name); }
        },
        tabs: {
            async sendMessage(...args) { env.messages.push(structuredClone(args)); }
        }
    };

    env.boot = async () => {
        env.listeners = [];
        env.alarms.clear();
        env.timers.clear();
        const api = vm.runInNewContext(sources + '\n({pendingState, pendingSession})', {
            chrome, Date: { now: () => env.now },
            setTimeout(callback, delay) {
                env.timers.set(callback, env.now + delay);
                return callback;
            },
            clearTimeout: id => env.timers.delete(id)
        });
        env.session = api.pendingSession;
        env.state = api.pendingState;
        const startup = env.session.start(mode => env.events.push('changed:' + mode));
        assert.equal(env.listeners.length, 1);
        await startup;
    };

    env.fire = async name => {
        env.alarms.delete(name);
        env.listeners.forEach(fn => fn({ name }));
        // The event callback schedules async work without returning a promise.
        // Do not read via execute here, since that would itself clean the data.
        await new Promise(resolve => setImmediate(resolve));
    };
    env.submit = (change = {}) => {
        const input = { ...submission, ...change };
        return env.session.execute(input.mode, async (items, commit) => {
            const proposal = env.state.accept(items, input, env.now);
            if (!proposal.duplicate && proposal.item) {
                await commit(proposal.items);
            }
            return Boolean(proposal.item);
        });
    };
    env.read = mode => env.session.execute(mode, (items, commit, warning) => ({ count: items.length, warning }));
    await env.boot();
    return env;
}

test('AC-004 • serialize concurrent commits, publish only after the trusted session write completes', async () => {
    const env = await fixture();
    assert.equal(env.events[0], 'TRUSTED_CONTEXTS');
    assert.equal(env.data['registration-error.regular'], false);
    assert.equal(env.data['registration-error.incognito'], false);
    assert.throws(() => env.session.execute('other', () => {}), /Unknown/);
    await assert.rejects(env.session.mark('other', true), /Unknown/);

    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    env.pause = { entered, resume };
    env.events.length = 0;
    const first = env.submit().then(ok => env.events.push(ok ? 'ack' : 'failed'));
    const others = [
        env.submit(), env.submit({ id: 'b'.repeat(32) }), env.submit({ mode: 'incognito' })
    ];
    await entered.promise;
    assert.equal(env.events.length, 0);
    assert.equal(Object.hasOwn(env.data, 'registration.regular'), false);
    resume.resolve();
    await first;
    assert.deepEqual(await Promise.all(others), [ true, true, true ]);
    assert.equal(env.events[0], 'committed:registration.regular');
    assert.equal(env.events[1], 'changed:regular');
    assert.ok(env.events.indexOf('ack') > 0);
    assert.equal(env.data['registration.regular'].length, 1);
    assert.equal(env.data['registration.regular'][0].attempts.length, 2);
    assert.equal(env.data['registration.incognito'][0].attempts.length, 1);
    assert.equal(env.events.filter(event => event === 'changed:regular').length, 2);
});

test('AC-010 • reject a full write, keep only a dismissible mode-specific warning, recover and retry', async () => {
    const env = await fixture();
    await env.submit();
    const original = JSON.stringify(env.data['registration.regular']);
    env.now += 900;
    env.rejectWrite = key => key === 'registration.regular';
    env.events.length = 0;
    const next = { id: 'c'.repeat(32), password: 'rejected-value' };
    await assert.rejects(env.submit(next), /quota/);
    assert.equal(env.events.length, 0);
    await env.session.mark('regular', true);
    await env.boot();
    assert.deepEqual(await env.read('regular'), { count: 1, warning: true });
    assert.deepEqual(await env.read('incognito'), { count: 0, warning: false });
    assert.ok(JSON.stringify(env.data['registration.regular']) === original);
    assert.ok(!JSON.stringify(env.data).includes(next.password));
    assert.equal(typeof env.data['registration-error.regular'], 'boolean');
    assert.equal(env.alarms.get(alarm), start + 600000);

    env.rejectWrite = () => false;
    await env.session.mark('regular', false);
    await env.boot();
    assert.deepEqual(await env.read('regular'), { count: 1, warning: false });
    assert.equal(await env.submit(next), true);
    assert.deepEqual(await env.read('regular'), { count: 2, warning: false });
    assert.equal(env.data['registration.regular'][1].expiresAt, start + 600900);
});

test('AC-010 • a complete storage outage leaves a worker-only anonymous fallback until dismissal', async () => {
    const env = await fixture();
    env.rejectWrite = () => true;
    await assert.rejects(env.submit({ mode: 'incognito' }), /quota/);
    await env.session.mark('incognito', true);
    assert.deepEqual(await env.read('incognito'), { count: 0, warning: true });
    assert.deepEqual(await env.read('regular'), { count: 0, warning: false });
    env.rejectWrite = () => false;
    await env.session.mark('incognito', false);
    assert.deepEqual(await env.read('incognito'), { count: 0, warning: false });
});

test('AC-011 • reconstruct expiry after worker loss, independently expire both modes, clear on extension reload', async () => {
    const env = await fixture();
    await env.submit();
    env.now += 1000;
    await env.submit({ mode: 'incognito' });
    env.now += 90000;
    await env.boot();
    assert.equal(env.data['registration.regular'][0].createdAt, start);
    assert.equal(env.data['registration.incognito'][0].createdAt, start + 1000);
    assert.deepEqual([ ...env.alarms ], [ [ alarm, start + 600000 ] ]);
    assert.deepEqual([ ...env.timers.values() ], [ start + 600000 ]);
    env.now = start + 600000;
    await env.fire('unrelated');
    assert.equal(env.data['registration.regular'].length, 1);
    await env.fire(alarm);
    assert.equal(Object.hasOwn(env.data, 'registration.regular'), false);
    assert.equal(env.data['registration.incognito'].length, 1);
    assert.equal(env.alarms.get(alarm), start + 601000);
    env.now += 12000;
    await env.fire(alarm);
    assert.equal(Object.hasOwn(env.data, 'registration.incognito'), false);
    assert.equal(env.alarms.size, 0);
    assert.equal(env.timers.size, 0);

    await env.submit();
    await env.submit({ mode: 'incognito' });
    env.data = {}; // Chrome clears session storage on extension reload.
    await env.boot();
    assert.deepEqual(await env.read('regular'), { count: 0, warning: false });
    assert.deepEqual(await env.read('incognito'), { count: 0, warning: false });
    assert.equal(env.alarms.size, 0);
});

test('AC-011 • recovery revokes the original banner and never replays an intent or an unacknowledged write', async () => {
    const env = await fixture();
    await env.submit({ route: 'banner' });
    await env.submit({ mode: 'incognito' });
    for (const [ mode, phase ] of [ [ 'regular', 'intent' ], [ 'incognito', 'waiting' ] ]) {
        await env.session.execute(mode, ([ item ], commit) => commit([
            { ...item, phase, sentAt: phase === 'waiting' ? start : null, intentId: mode + '-operation' }
        ]));
    }
    assert.equal(env.alarms.get(alarm), start + 30000);
    env.now += 1000;
    await env.boot();
    for (const mode of [ 'regular', 'incognito' ]) {
        const [ item ] = env.data['registration.' + mode];
        assert.equal(item.route, 'pending');
        assert.equal(item.phase, 'unknown');
        assert.equal(item.intentId, mode + '-operation');
        assert.equal(item.expiresAt, start + 600000);
    }
    assert.equal(env.alarms.get(alarm), start + 600000);
    assert.deepEqual(env.messages, [
        [ 17, { action: 'pending_hide', args: { id: submission.id } }, { documentId: 'original' } ]
    ]);
    await env.boot();
    assert.equal(env.messages.length, 1);
    env.now = start + 600001;
    await env.boot();
    assert.equal(Object.hasOwn(env.data, 'registration.regular'), false);
    assert.equal(Object.hasOwn(env.data, 'registration.incognito'), false);
    assert.equal(env.alarms.size, 0);
});
