'use strict';

// C-008. This script is imported only by the shared background worker. The
// authenticated C-006 popup port gets a read-only public projection. There is
// no content-script message, command, native port or credential-store reader.
(() => {
    const host = 'org.keepassxc.browser_maintenance';
    const alarm = 'maintenance-refresh';
    const cacheKey = 'maintenance.public';
    const colors = {
        conflict: 'red', checks: 'red', sync: 'red', install: 'red', recovery: 'red',
        repair: null, stopped: 'orange', unreachable: 'orange', offline: null,
        approval: 'blue', installable: 'blue'
    };
    const link = /^https:\/\/github\.com\/[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/(?!\.{1,2}\/)[\w.-]{1,100}\/(?:pull\/[1-9]\d{0,15}|actions\/runs\/[1-9]\d{0,15}(?:\/(?:attempts|job)\/[1-9]\d{0,15})?)$/;
    let view;
    let cache;
    let ready;
    let connected = false;
    let busy = false;
    let retry;
    let delay = 5000;
    let health = false;
    let refresh = false;
    let dirty = false;
    let lastAllowed;
    let lastDesktop;
    let revision = 0;

    function validIssue(issue) {
        return typeof issue?.code === 'string' && Object.hasOwn(colors, issue.code) &&
            (Object.hasOwn(issue, 'url') ? Object.keys(issue).length === 2 &&
                typeof issue.url === 'string' && link.test(issue.url) : Object.keys(issue).length === 1);
    }

    function valid(data) {
        return data && typeof data === 'object' && !Array.isArray(data) && Object.keys(data).length === 2 &&
            (data.checkedAt === null || (Number.isSafeInteger(data.checkedAt) && data.checkedAt >= 0 &&
                data.checkedAt <= 8640000000000000)) &&
            Array.isArray(data.issues) && data.issues.length <= 128 && data.issues.every(validIssue);
    }

    function publish(data) {
        if (JSON.stringify(view) === JSON.stringify(data)) {
            return;
        }
        view = data;
        const flags = {};
        for (const { code } of data.issues) {
            if (colors[code]) {
                flags[colors[code]] = true;
            }
        }
        browserAction.setMaintenance(flags).catch(() => {});
        bridge.publish(view);
    }

    async function restore() {
        // local is normally available to content scripts. Do not create a
        // cache unless Chrome has restricted it to trusted extension contexts.
        try {
            const area = chrome.storage.local;
            await area.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
            cache = area;
            const data = (await area.get(cacheKey))[cacheKey];
            if (valid(data)) {
                publish(data);
            }
        } catch (_unavailable) {
            // A local cache failure never affects the credential writer.
        }
    }

    function desktop() {
        if (!keepass.isConnected || !keepass.isKeePassXCAvailable) {
            return 'unavailable';
        }
        if (keepass.isDatabaseClosed) {
            return 'locked';
        }
        return keepass.isAssociated() ? 'ok' : 'unpaired';
    }

    async function exchange(message) {
        // The installed, verified entry is bound to its script generation.
        // A disk read can already see a replacement while the worker still
        // runs its previous scripts. Only this realm's URL proves the entry.
        const manifest = chrome.runtime.getManifest();
        if (self.location.pathname !== '/' + manifest.background.service_worker ||
            (message.type === 'health' && manifest.version !== message.version)) {
            throw new Error('Worker generation mismatch');
        }
        const data = await chrome.runtime.sendNativeMessage(host, message);
        if (!valid(data)) {
            throw new Error('Invalid maintenance response');
        }
        if (!connected) {
            connected = true;
            clearTimeout(retry);
            delay = 5000;
            // Only installed hosts need periodic probes. Do not introduce an
            // orphan alarm or a keep-alive native connection on M1/M2 hosts.
            chrome.alarms.create(alarm, { periodInMinutes: 0.5 }).catch(() => {});
        }
        if (JSON.stringify(view) !== JSON.stringify(data)) {
            publish(data);
            cache?.set({ [cacheKey]: data }).catch(() => {});
        }
    }

    // One outstanding host call at a time. Permission is never cached across
    // workers or sent with health, even for a same-version package restart.
    async function pump() {
        if (busy || ready === undefined || (!connected && !health)) {
            return;
        }
        busy = true;
        try {
            while (dirty || health) {
                if (health && (!connected || !dirty || lastAllowed !== true)) {
                    health = false;
                    const status = desktop();
                    await exchange({ type: 'health', ready, version: chrome.runtime.getManifest().version, desktop: status });
                    lastDesktop = status;
                    health ||= desktop() !== status;
                    continue;
                }
                dirty = false;
                const current = revision;
                const allowed = ready && await bridge.permission();
                if (current !== revision) {
                    dirty = true;
                    continue;
                }
                if (refresh || allowed !== lastAllowed) {
                    refresh = false;
                    await exchange({ type: 'permission', allowed });
                    lastAllowed = allowed;
                }
            }
        } catch (_unavailable) {
            // A failed exchange cannot clear any previously confirmed issue.
            // Once an installed host goes away, its alarm also wakes a cold
            // worker. A first-time connection retries on popup/focus/startup.
            connected = false;
            lastAllowed = undefined;
            clearTimeout(retry);
            retry = setTimeout(probe, delay);
            delay = Math.min(300000, delay * 2);
        } finally {
            busy = false;
        }
    }

    function probe() {
        health = true;
        refresh = true;
        dirty = true;
        pump();
    }

    const bridge = pendingController.observe({
        change() {
            ++revision;
            dirty = true;
            pump();
        },
        open() {
            probe();
            return view;
        }
    });
    chrome.alarms.onAlarm.addListener(event => {
        if (event.name === alarm) {
            probe();
        }
    });
    chrome.runtime.onStartup.addListener(probe);
    chrome.runtime.onInstalled.addListener(probe);
    chrome.windows.onFocusChanged.addListener(id => {
        if (id > 0 && !connected) {
            probe();
        }
    });
    pendingHost.onChange(() => {
        // Observe the existing desktop update. Never query a database, open
        // a connection or request an unlock just to report health.
        Promise.resolve(keepassClient.refreshingDatabase || keepass.reconnecting).catch(() => {}).then(() => {
            if (connected && desktop() !== lastDesktop) {
                health = true;
                pump();
            }
        });
    });
    Promise.all([ bridge.ready.then(() => true, () => false), restore() ]).then(([ initialized ]) => {
        ready = initialized;
        probe();
    });
})();
