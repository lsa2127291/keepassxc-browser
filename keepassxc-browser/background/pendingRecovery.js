'use strict';

// C-006. A host transition is shared, but permission to offer a recovered
// popup and the five-minute automatic unlock limit are scoped to one mode.
const pendingRecovery = ({ modes, count, serial, schedule, sweep, refresh, invalidate }) => {
    const storage = chrome.storage.session;
    const waiting = mode => 'registration-recover.' + mode;
    const throttle = mode => 'registration-unlock.' + mode;
    // Absent = no completed check yet, true = awaiting recovery, false =
    // already available or offered. A worker can die immediately after commit.
    const armed = new Map();
    const cooldowns = new Map();
    const hasItems = () => modes.some(mode => count(mode) > 0);
    const interval = 300000;
    let ready;
    let checking;
    let checkingReconnect;
    let requested;
    let lastStatus;
    let retryAt = Infinity;
    let hostVersion = 0;
    let focusVersion = 0;
    let focusedId;
    let unlockTimer;

    function valid(ctx) {
        try {
            return modes.includes(ctx?.mode) && /^https?:\/\//.test(ctx.origin) && new URL(ctx.origin).origin === ctx.origin;
        } catch (_error) {
            return false;
        }
    }

    async function prune() {
        const now = Date.now();
        let next = Infinity;
        for (const [ mode, entries ] of cooldowns) {
            let dirty = false;
            for (const [ digest, at ] of Object.entries(entries)) {
                if (now - at >= interval) {
                    delete entries[digest];
                    dirty = true;
                } else {
                    next = Math.min(next, at + interval);
                }
            }
            if (dirty) {
                if (Object.keys(entries).length) {
                    await storage.set({ [throttle(mode)]: entries }).catch(() => {});
                } else {
                    await storage.remove(throttle(mode)).catch(() => {});
                }
            }
        }
        // Never keep the worker awake just for a rate limit. After suspension
        // restore() removes stale hashes before processing any new submission.
        clearTimeout(unlockTimer);
        if (Number.isFinite(next)) {
            unlockTimer = setTimeout(() => serial(prune).catch(() => {}), Math.max(0, next - Date.now()));
        }
    }

    async function restore() {
        const data = await storage.get(modes.flatMap(mode => [ waiting(mode), throttle(mode) ]));
        for (const mode of modes) {
            if (typeof data[waiting(mode)] === 'boolean') {
                armed.set(mode, data[waiting(mode)]);
            }
            cooldowns.set(mode, data[throttle(mode)] || {});
        }
        await prune();
    }

    async function arm(mode, value) {
        if (armed.get(mode) === value) {
            return;
        }
        if (value === undefined) {
            armed.delete(mode);
            await storage.remove(waiting(mode)).catch(() => {});
        } else {
            armed.set(mode, value);
            await storage.set({ [waiting(mode)]: value }).catch(() => {});
        }
    }

    async function update(mode, oldCount, restoring) {
        if (!count(mode)) {
            await arm(mode, undefined);
            if (!hasItems()) {
                retryAt = Infinity;
                lastStatus = undefined;
            }
        } else if (restoring && !armed.has(mode)) {
            await arm(mode, true);
        } else if (!restoring && !oldCount) {
            request(true);
        }
    }

    const windowMode = win => win?.id > 0 && win.focused === true && typeof win.incognito === 'boolean' ?
        (win.incognito ? 'incognito' : 'regular') : null;

    async function offer(proof) {
        if (!modes.some(mode => armed.get(mode)) || !chrome.action?.openPopup || !chrome.windows?.getLastFocused) {
            return;
        }
        const version = focusVersion;
        const win = await chrome.windows.getLastFocused();
        const mode = windowMode(win);
        const validOffer = () => mode && version === focusVersion && (focusedId === undefined || focusedId === win.id) &&
            count(mode) && pendingHost.isCurrent(proof);
        if (!validOffer() || !armed.get(mode)) {
            return;
        }
        const popups = await chrome.runtime?.getContexts?.({ contextTypes: [ 'POPUP' ] }).catch(() => []);
        if (popups?.length) {
            // A live, verified panel will report its own status via panel().
            return;
        }
        const current = await chrome.windows.get(win.id).catch(() => null);
        if (windowMode(current) !== mode || current.id !== win.id) {
            return;
        }

        // Claim before opening, including the API rejection case. Never focus
        // or create a window. Recheck after the asynchronous storage boundary.
        await serial(async () => {
            if (!validOffer() || !armed.get(mode)) {
                return;
            }
            await arm(mode, false);
            if (!validOffer()) {
                if (count(mode)) {
                    await arm(mode, true);
                }
                return;
            }
            try {
                chrome.action.openPopup({ windowId: win.id }).catch(() => {});
            } catch (_unsupported) {
                // All official popups include recovery above the normal UI.
            }
        });
    }

    async function observe(status, panelMode) {
        await serial(async () => {
            if (!hasItems()) {
                return;
            }
            retryAt = status === 'disconnected' ? Math.min(retryAt, Date.now() + 30000) : Infinity;
            const changed = status !== lastStatus;
            const previous = lastStatus;
            lastStatus = status;
            for (const mode of modes) {
                if (!count(mode)) {
                    continue;
                }
                if (status === 'ready' && (mode === panelMode || !armed.has(mode))) {
                    await arm(mode, false);
                } else if ([ 'locked', 'disconnected', 'denied', 'unpaired' ].includes(status)) {
                    await arm(mode, true);
                }
                if (changed && previous && mode !== panelMode) {
                    invalidate(mode);
                }
            }
            if (changed) {
                refresh();
            }
            await schedule();
        });
    }

    // A reconnect itself broadcasts host changes. Join an outstanding read
    // and never recursively reconnect from its own invalidation callbacks.
    async function check(reconnect, explicit = false) {
        if (!explicit && !hasItems()) {
            return;
        }
        if (!checking) {
            checkingReconnect = reconnect;
            checking = Promise.resolve().then(async () => {
                const version = hostVersion;
                let proof = await pendingHost.status({ reconnect, unlock: false });
                if (version !== hostVersion && !pendingHost.isCurrent(proof)) {
                    proof = await pendingHost.status({ reconnect: false, unlock: false });
                }
                if (proof.status === 'ready' && !pendingHost.isCurrent(proof)) {
                    return { status: 'uncertain' };
                }
                const observed = hostVersion;
                await observe(proof.status);
                if (observed !== hostVersion) {
                    // A broadcast may have raced the session metadata write.
                    // Re-read without reconnecting or consuming a stale lock.
                    request(false);
                    return { status: 'uncertain' };
                }
                return proof;
            }).finally(() => {
                checking = undefined;
            });
        }
        const joinedPassive = reconnect && !checkingReconnect;
        const proof = await checking;
        if (joinedPassive && proof.status === 'disconnected') {
            // A password-focus read cannot spend the reconnect requested by
            // a newly committed candidate. Concurrent joiners share this too.
            return check(true);
        }
        if (!explicit && pendingHost.isCurrent(proof)) {
            await offer(proof);
        }
        return proof;
    }

    function takePoll() {
        if (retryAt <= Date.now()) {
            retryAt = Infinity;
            return true;
        }
        return false;
    }

    async function poll() {
        if (lastStatus === 'disconnected') {
            await check(true);
        }
    }

    // Cold-start, focus and native events can all arrive before initialization
    // completes. Sweep both modes once, then make at most one native attempt.
    function request(reconnect) {
        if (requested) {
            requested.reconnect ||= reconnect;
            return;
        }
        requested = { reconnect };
        ready.then(() => (armed.size || hasItems()) && sweep()).then(() => {
            const job = requested;
            requested = undefined;
            return check(job.reconnect);
        }, () => {
            requested = undefined;
        }).catch(() => {});
    }

    async function focus(ctx) {
        if (valid(ctx)) {
            await ready;
            await check(false, true);
        }
    }

    async function submitted(ctx) {
        if (!valid(ctx)) {
            return;
        }
        await ready;
        const { mode, origin } = ctx;
        const proof = await check(false, true);
        if (proof.status !== 'locked') {
            return;
        }
        const version = hostVersion;
        // Only a canonical origin fingerprint and a timestamp are needed.
        const bytes = Uint8Array.from(origin, char => char.charCodeAt(0));
        const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
            n => n.toString(16).padStart(2, '0')).join('');
        let reply;
        await serial(async () => {
            const entries = cooldowns.get(mode);
            const now = Date.now();
            if (version !== hostVersion || now - entries[digest] < interval) {
                return;
            }
            // Reserve in session before asking for UI. Fail closed on quota
            // errors. No desktop reply is awaited under the writer.
            const next = { ...entries, [digest]: now };
            await storage.set({ [throttle(mode)]: next });
            if (version !== hostVersion || (typeof keepassClient !== 'undefined' && keepassClient.awaitingUnlock?.())) {
                if (Object.keys(entries).length) {
                    await storage.set({ [throttle(mode)]: entries });
                } else {
                    await storage.remove(throttle(mode));
                }
                return;
            }
            cooldowns.set(mode, next);
            const at = Date.now();
            reply = pendingHost.status({ reconnect: false, unlock: true }).catch(() => ({ status: 'uncertain' }));
            if (at !== now) {
                next[digest] = at;
                await storage.set({ [throttle(mode)]: next }).catch(() => {});
            }
            await prune();
        });
        if (reply) {
            const result = await reply;
            if (pendingHost.isCurrent(result)) {
                await observe('ready');
                await offer(result);
            } else if (version === hostVersion && result.status !== 'ready') {
                await observe(result.status);
            }
        }
    }

    async function panel(mode, status) {
        if (modes.includes(mode)) {
            await observe(typeof status === 'string' ? status : status?.status, mode);
        }
    }

    function start(initialized) {
        ready = initialized;
        // Listeners must exist during service worker script evaluation.
        function focused(id) {
            ++focusVersion;
            focusedId = id;
            if (id > 0) {
                request(true);
            }
        }
        chrome.windows?.onFocusChanged?.addListener(focused);
        chrome.windows?.onCreated?.addListener(win => {
            if (win.focused) {
                focused(win.id);
            }
        });
        pendingHost.onChange(() => {
            ++hostVersion;
            if (!checking) {
                request(false);
            }
        });
        ready.then(() => refresh()).catch(() => {});
        request(true);
    }

    return { start, restore, update, focus, submitted, panel, takePoll, poll, next: () => retryAt };
};
