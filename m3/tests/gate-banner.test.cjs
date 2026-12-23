'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Lab, stablePoint } = require('../../m1/browser.cjs');

// Exercise exactly the measurement function serialized to CDP. This never dispatches a click.
test('AC-032 • a control must stay connected, visible, hit and still across two rendered frames', async () => {
    async function measure(change, banner = true) {
        let frame = 0, released = 0, scrolls = 0;
        const document = { hidden: false, hasFocus: () => change !== 'unfocused' };
        const root = banner ? {} : document;
        const control = {
            getRootNode: () => root,
            closest: () => banner ? { getAnimations: () => change === 'moving' ? [ { playState: 'running' } ] : [] } : null,
            get isConnected() { return !(change === 'replacement' && frame === 2); },
            get disabled() { return change === 'disabled' && frame === 2; },
            checkVisibility: () => change !== 'hidden',
            scrollIntoView: () => ++scrolls,
            getBoundingClientRect: () => ({ left: 4, top: change === 'move' && frame === 2 ? 3 : 2,
                width: change === 'zero' ? 0 : 20, height: 12 }),
            contains: hit => hit === control
        };
        root.querySelectorAll = () => [ { sheet: true }, { sheet: true }, { sheet: change !== 'loading' } ];
        root.elementFromPoint = () => change === 'covered' && frame === 2 ? {} : control;
        const point = await stablePoint({ async send(method, params) {
            assert.equal(params.objectId, 'target');
            if (method === 'Runtime.releaseObject') { ++released; return; }
            assert.equal(method, 'Runtime.callFunctionOn');
            assert.equal(params.awaitPromise, true);
            const sample = vm.runInNewContext('(' + params.functionDeclaration + ')', {
                document, requestAnimationFrame: fn => fn(++frame)
            });
            return { result: { value: await sample.call(control) } };
        } }, { objectId: 'target' });
        assert.equal(released, 1);
        assert.equal(scrolls, Number(!banner));
        return point && [ point.x, point.y, frame ];
    }
    for (const banner of [ false, true ]) {
        assert.deepEqual(await measure('ready', banner), [ 14, 8, 2 ]);
        for (const change of [ 'move', 'replacement', 'disabled', 'hidden', 'zero', 'covered' ]) {
            assert.equal(await measure(change, banner), undefined, change);
        }
    }
    for (const change of [ 'moving', 'loading', 'unfocused' ]) assert.equal(await measure(change), undefined, change);
});

test('AC-032 • staying on the page requires the restored worker and the focused, loaded regular tab', async () => {
    let calls = 0;
    const page = { url: () => 'http://127.0.0.1/home',
        evaluate: fn => vm.runInNewContext('(' + fn + ')()', {
            document: { readyState: 'complete', hasFocus: () => true, hidden: false }
        }) };
    const lab = { eval(fn, url) {
        const step = ++calls;
        return vm.runInNewContext('(' + fn + ')(url)', {
            url, backgroundReady: Promise.resolve(),
            chrome: {
                windows: { getLastFocused: async () => ({ id: 2, focused: step > 1, incognito: step === 2 }) },
                tabs: { query: async () => [ { status: step === 3 ? 'loading' : 'complete', url: step === 4 ? 'about:blank' : url } ] }
            }
        });
    } };
    await Lab.prototype.activePage.call(lab, page);
    assert.equal(calls, 5);
});

// Use the real orchestration with a deterministic event order, independent of worker and renderer speed.
// Each step can only advance on a readiness check. Early dispatch, duplicate actions or close all fail.
test('AC-032 • defer waits for the new panel revision and keeps its port alive through discard', async () => {
    const source = fs.readFileSync(path.join(__dirname, '../../m1/chrome.cjs'), 'utf8');
    const code = source.slice(source.indexOf('async function promptCycle('), source.indexOf('async function isolation('));
    const account = 'synthetic';
    const initial = 600000, deadline = initial + 600000;
    const actions = [];
    let state = 'banner', closed = false;
    const page = { isClosed: () => false, close: async () => actions.push('page-close') };
    const prompt = { defer() { state = 'pending'; actions.push('defer'); }, gone() { assert.equal(state, 'pending'); } };
    const panel = {
        has: async () => {}, visible: async key => key === account,
        async click(label, selected) {
            assert.equal(selected, account);
            actions.push(label);
            if (label === '延长 10 分钟') {
                assert.equal(state, 'pending');
                state = 'committed';
            } else {
                assert.equal(label, '放弃');
                assert.equal(state, 'projected');
                state = 'verifying';
            }
        },
        async evaluate(fn, arg) {
            const row = { checkVisibility: () => true, querySelector: key => ({
                '.account': { textContent: account },
                time: { dataset: { deadline: state === 'stale' ? initial : deadline } },
                'footer .status': { innerText: '已延长一次' }
            })[key], querySelectorAll: () => [ { textContent: '放弃', disabled: state === 'disabled',
                checkVisibility: () => state !== 'hidden' } ] };
            const document = { querySelectorAll: () => state === 'committed' ? [] : [ row ],
                getElementById: () => ({ hidden: state === 'empty' }), querySelector: () => state === 'empty' ? null : row };
            return vm.runInNewContext('(' + fn + ')(arg)', { arg, document });
        },
        async close() {
            assert.equal(state, 'empty');
            closed = true;
            actions.push('popup-close');
        }
    };
    const lab = {
        register: async () => ({ username: account, page }), panel: async () => panel,
        metadata: async () => ({ count: [ 'removed', 'empty' ].includes(state) ? 0 : 1,
            pending: state === 'pending' ? 1 : 0, expires: [ 'banner', 'pending' ].includes(state) ? initial : deadline,
            requests: 0, alarms: state === 'empty' ? 0 : 1 })
    };
    const wait = async predicate => {
        const events = { committed: 'stale', stale: 'disabled', disabled: 'hidden', hidden: 'projected',
            verifying: 'removed', removed: 'empty' };
        while (!await predicate()) {
            assert.equal(closed, false);
            assert.ok(events[state], state);
            state = events[state];
        }
    };
    const cycle = vm.runInNewContext(code + '\npromptCycle', {
        assert, wait, require: () => ({ originalPrompt: async () => prompt }), console: { log() {} }
    });
    await cycle(lab, { writes: 0 }, 'defer');
    assert.deepEqual(actions, [ 'defer', '延长 10 分钟', '放弃', 'popup-close', 'page-close' ]);
});
