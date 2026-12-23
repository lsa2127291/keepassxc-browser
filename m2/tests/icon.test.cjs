'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const root = join(__dirname, '../../keepassxc-browser');
const source = new vm.Script([ 'browserAction', 'tabs' ].map(name =>
    readFileSync(join(root, 'background', name + '.js'), 'utf8')).join('\n') + '\n;({browserAction,tabs})');
const flush = () => new Promise(setImmediate);
const event = () => ({ addListener(fn) {
    this.fire = fn;
} });

// A tiny independent raster spy. The source PNG is verified separately.
// Read back the painted pixels (including positions) rather than accepting
// an implementation-provided count or reproducing its branching logic.
class Canvas {
    constructor(width, height) {
        this.pixels = Array.from({ length: height }, () => Array(width).fill(null));
        this.width = width;
    }
    getContext(type) {
        assert.equal(type, '2d'); return this;
    }
    drawImage(bitmap, x, y, w, h) {
        assert.deepEqual([ x, y, w, h ], [ 0, 0, this.width, this.width ]);
        this.path = bitmap;
    }
    fillRect(x, y, w, h) {
        for (let i = y; i < y + h; i++) this.pixels[i].fill(this.fillStyle, x, x + w);
    }
    save() {}
    translate() {}
    scale(a, b) {
        this.mirrored = a === -1 && b === 1;
    }
    restore() {}
    beginPath() {}
    arc(x, y, radius) {
        this.circle = { x, y, radius };
    }
    fill() {
        this.circle.color = this.fillStyle;
    }
    stroke() {}
    getImageData() {
        return { pixels: this.pixels, path: this.path, dot: this.circle, mirrored: this.mirrored };
    }
}

const expected = [
    '', '.#./##./.#./.#./###', '###/..#/###/#../###', '###/..#/###/..#/###',
    '#.#/#.#/###/..#/..#', '###/#../###/..#/###', '###/#../###/#.#/###',
    '###/..#/.#./.#./.#.', '###/#.#/###/#.#/###', '###/#.#/###/..#/###',
    '###..../#.#..#./###.###/..#..#./###....'
];

function readIcon(icon, count, color, suffix) {
    if (!count && !color) {
        assert.equal(icon.imageData, undefined);
        assert.ok(icon.path.endsWith(suffix));
        return;
    }
    assert.equal(icon.path, undefined);
    for (const size of [ 16, 20, 24, 32, 40, 48, 64 ]) {
        const { pixels, path, dot } = icon.imageData[size];
        assert.ok(path.endsWith(suffix));
        assert.equal(dot?.color, color);
        if (color) assert.ok(dot.x + dot.radius < size / 2 && dot.y + dot.radius < size / 2);
        if (!count) {
            assert.ok(!pixels.flat().includes('#ffe236'));
            continue;
        }
        const at = n => Math.floor((n + 0.5) * size / 16);
        const rows = [];
        for (let row = 1; row <= 5; row++) {
            let text = '';
            for (let col = count >= 10 ? 8 : 12; col <= 14; col++) {
                const sample = pixels[at(row)][at(col)];
                assert.ok([ '#ffe236', '#24212b' ].includes(sample));
                text += sample === '#ffe236' ? '#' : '.';
            }
            rows.push(text);
        }
        assert.equal(rows.join('/'), expected[Math.min(count, 10)], 'glyph at ' + size + 'px');
        assert.ok(pixels.slice(Math.ceil(size / 2)).every(row => !row.includes('#ffe236')));
    }
}

async function fixture() {
    const f = {
        open: [ { id: 7, incognito: false, active: true }, { id: 9, incognito: true }, { id: 10 } ],
        counts: { regular: 0, incognito: 0 }, icons: new Map(), badges: new Map(), popups: new Map(),
        requests: [], fetches: 0, touched: 0
    };
    const action = {
        async setIcon(update) {
            f.requests.push(update.tabId);
            f.icons.set(update.tabId, update);
        },
        async setPopup({ popup, tabId }) {
            f.popups.set(tabId, popup);
        },
        async setBadgeBackgroundColor({ tabId }) {
            f.requests.push(tabId);
        },
        async setBadgeText({ tabId, text }) {
            f.badges.set(tabId, text);
        }
    };
    const tabs = {
        onCreated: event(), onActivated: event(), onUpdated: event(), onRemoved: event(), onReplaced: event(),
        async get(id) {
            const tab = f.open.find(tab => tab.id === id);
            if (!tab) throw new Error('closed tab');
            return structuredClone(tab);
        },
        async query() {
            return structuredClone(f.open);
        },
        async sendMessage() {}
    };
    const page = {
        settings: { clearCredentialsTimeout: 0 }, setFillAttributeContextMenuItemVisible() {},
        clearLogins() {}, clearCredentials() {}
    };
    const keepass = {
        isKeePassXCAvailable: true, isDatabaseClosed: false, associated: { hash: true },
        isAssociated: () => !keepass.isDatabaseClosed && keepass.isKeePassXCAvailable,
        async isConfigured() {
            return keepass.isAssociated();
        },
        async keePassXCUpdateAvailable() {
            return Boolean(f.update);
        }
    };
    const context = {
        chrome: { runtime: { getURL: path => path } },
        browser: { action, tabs }, keepass, page,
        credentials: { async clearSubmittedCredentials() {} },
        getCurrentTab: async () => structuredClone(f.open[0]), logError() {},
        pendingSession: { count(mode) {
            f.touched++; return f.counts[mode];
        } },
        OffscreenCanvas: Canvas, async createImageBitmap(path) {
            return path;
        },
        async fetch(path) {
            f.fetches++;
            if (f.pause) await f.pause.promise;
            if (f.broken) throw new Error('image unavailable');
            const bytes = readFileSync(join(root, path));
            assert.equal(bytes.readUInt32BE(0), 0x89504e47);
            assert.equal(bytes.readUInt32BE(16), 64);
            return { async blob() {
                return path;
            } };
        },
        setTimeout, clearTimeout, structuredClone
    };
    const api = source.runInNewContext(context);
    Object.assign(f, { toolbar: api.browserAction, state: api.tabs, tabs, keepass, page, context });
    await f.state.initListeners();
    await f.state.initOpenedTabs();
    await flush();
    return f;
}

test('AC-027 • yellow 1–9 and 9+ by tab at 100%, 125% and high DPI; original match badge and popup survive', async () => {
    const f = await fixture();
    f.state.updateTabValues(7, { loginList: [ {}, {} ] });
    await f.toolbar.showDefault(f.open[0]);
    assert.equal(f.badges.get(7), '2');
    assert.equal(f.popups.get(7), 'popups/popup_login.html');
    for (const count of [ 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12 ]) {
        f.counts.regular = count;
        f.counts.incognito = 4;
        await f.toolbar.refreshPending();
        readIcon(f.icons.get(7), count, undefined, 'colored/icon_normal.png');
        readIcon(f.icons.get(9), 4, undefined, 'colored/icon_normal.png');
        readIcon(f.icons.get(10), 0, undefined, 'colored/icon_normal.png');
    }
    assert.equal(f.fetches, 1);
    assert.equal(f.badges.get(7), '2');
    await f.toolbar.show({}, { popup: 'popup' });
    await f.toolbar.showDefault({ id: -1 });
    assert.ok(f.requests.every(id => [ 7, 9, 10 ].includes(id)));
    const other = f.icons.get(9);
    f.counts.regular = 0;
    await f.toolbar.refreshPending('regular');
    readIcon(f.icons.get(7), 0, undefined, 'normal.png');
    assert.equal(f.icons.get(9), other);
});

test('AC-027 • maintenance red then orange then blue, locked/cross and update art coexist with two matches', async () => {
    const f = await fixture();
    f.counts.regular = 12;
    f.keepass.isDatabaseClosed = true;
    f.state.updateTabValues(7, { loginList: [ {}, {} ] });
    await f.toolbar.showDefault(f.open[0]);
    for (const [ flags, color ] of [
        [ { blue: true, orange: true, red: true }, '#ef3535' ],
        [ { blue: true, orange: true }, '#ff9618' ],
        [ { blue: true }, '#238bff' ], [ {}, undefined ]
    ]) {
        await f.toolbar.setMaintenance(flags);
        readIcon(f.icons.get(7), 12, color, 'colored/icon_locked.png');
        assert.equal(f.icons.get(7).imageData[16].mirrored, true);
        assert.equal(f.badges.get(7), '2');
        readIcon(f.icons.get(10), 0, color, 'colored/icon_locked.png');
    }
    f.update = true;
    f.keepass.isKeePassXCAvailable = false;
    f.page.settings = { useMonochromeToolbarIcon: true, colorTheme: 'dark' };
    await f.toolbar.showDefault(f.open[0]);
    readIcon(f.icons.get(7), 12, undefined, 'dark/icon_new_cross.png');
    assert.equal(f.badges.get(7), '2');
});

test('AC-027 • mode and origin changes, inactive and internal tabs, tab replacement and unknown modes never leak counts', async () => {
    const f = await fixture();
    f.counts.regular = 6;
    f.counts.incognito = 3;
    const added = { id: 15, incognito: true, active: false, url: 'chrome://newtab/' };
    f.open.push(added);
    await f.tabs.onCreated.fire(added);
    await flush();
    readIcon(f.icons.get(15), 3, undefined, 'normal.png');
    await f.tabs.onActivated.fire({ tabId: 7 });
    await f.tabs.onUpdated.fire(15, { status: 'loading' }, added);
    await flush();
    readIcon(f.icons.get(7), 6, undefined, 'normal.png');
    readIcon(f.icons.get(15), 3, undefined, 'normal.png');
    f.open.push({ id: 16, incognito: false });
    await f.tabs.onReplaced.fire(16, 15);
    await flush();
    readIcon(f.icons.get(16), 6, undefined, 'normal.png');
    const before = f.touched;
    await f.toolbar.showDefault({ id: 10 });
    readIcon(f.icons.get(10), 0, undefined, 'normal.png');
    assert.equal(f.touched, before);
});

test('AC-027 • stale asynchronous icon work cannot repaint a cleared mode or a closed tab', async () => {
    const f = await fixture();
    f.counts.regular = 7;
    f.pause = Promise.withResolvers();
    const older = f.toolbar.showDefault(f.open[0]);
    await flush();
    f.counts.regular = 0;
    await f.toolbar.refreshPending('regular');
    readIcon(f.icons.get(7), 0, undefined, 'normal.png');
    const writes = f.requests.length;
    f.pause.resolve();
    await older;
    assert.equal(f.requests.length, writes);
    f.counts.regular = 8;
    f.pause = Promise.withResolvers();
    f.keepass.isDatabaseClosed = true;
    const closed = f.toolbar.refreshPending('regular');
    await flush();
    await f.tabs.onRemoved.fire(7);
    f.pause.resolve();
    await closed;
    assert.equal(f.requests.length, writes);
});

test('AC-027 • HTTP-auth action keeps the official count, id-only senders are resolved, failed bitmap falls back and retries', async () => {
    const f = await fixture();
    f.state.updateTabValues(9, { basicAuthLogins: { loginList: [ {}, {}, {} ] } });
    f.counts.incognito = 5;
    f.broken = true;
    await f.toolbar.show({ id: 9 }, { popup: 'popup_httpauth', iconType: 'normal' });
    readIcon(f.icons.get(9), 0, undefined, 'icon_normal.png');
    f.broken = false;
    await f.toolbar.refreshPending('incognito');
    readIcon(f.icons.get(9), 5, undefined, 'icon_normal.png');
    assert.equal(f.popups.get(9), 'popups/popup_httpauth.html');
    assert.equal(f.badges.get(9), '3');
    assert.equal(f.fetches, 2);
});
