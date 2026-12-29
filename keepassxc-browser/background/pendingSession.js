'use strict';

// C-003 / C-006. One writer owns the trusted session and the one-shot alarm.
// Keep only deadlines in the worker's toolbar projection, never whole items.
const pendingSession = (() => {
    const modes = [ 'regular', 'incognito' ];
    const alarm = 'registration-expiry';
    const key = mode => 'registration.' + mode;
    const warning = mode => 'registration-error.' + mode;
    const notice = mode => 'registration-notice.' + mode;
    const deadlines = new Map();
    const pending = new Map();
    const fallback = new Set();
    const deliveryKey = 'registration-delivery';
    const deliveries = new Map();
    let interrupted = false;
    let tail = Promise.resolve();
    let timer;
    let armed;
    let startup;
    let changed = () => {};

    function serial(operation) {
        const result = tail.then(operation);
        // The queue must not retain a completed reader's return value.
        tail = result.then(() => {}, () => {});
        return result;
    }

    // A dispatched write can outlive the item that described it. If an item
    // leaves while delivery is still outstanding, first leave *one anonymous
    // veto bit* for a replacement worker. Never retain the expired candidate,
    // an ID, a mode or a renewed deadline in this marker.
    function delivery(intentId) {
        deliveries.set(intentId, false);
        return outcome => serial(async () => {
            const detached = deliveries.get(intentId);
            deliveries.delete(intentId);
            if (detached) {
                interrupted ||= ![ 'success', 'failed' ].includes(outcome);
                if (!interrupted && !Array.from(deliveries.values()).includes(true)) {
                    await chrome.storage.session.remove(deliveryKey).catch(() => {
                        interrupted = true;
                    });
                }
            }
        });
    }

    function detached(original, next) {
        let removed = false;
        for (const item of original) {
            if (!item.intentId || item.acknowledged || next.some(value => value.id === item.id)) {
                continue;
            }
            if (deliveries.has(item.intentId)) {
                deliveries.set(item.intentId, true);
            } else if ([ 'intent', 'waiting' ].includes(item.phase) ||
                (item.phase === 'unknown' && !pendingState.active(item, Date.now()))) {
                interrupted = true;
            } else {
                continue;
            }
            removed = true;
        }
        return removed;
    }

    function count(mode) {
        const now = Date.now();
        return pending.get(mode)?.filter(time => pendingState.active(time, now)).length || 0;
    }

    function refresh(mode) {
        if (typeof browserAction !== 'undefined') {
            browserAction.refreshPending?.(mode).catch(() => {});
        }
    }

    const recovery = typeof pendingRecovery === 'undefined' || typeof pendingHost === 'undefined' ? null :
        pendingRecovery({ modes, count, serial, schedule, sweep, refresh, invalidate: mode => changed(mode) });

    async function schedule(next = Math.min(...deadlines.values(), recovery?.next() ?? Infinity)) {
        if (armed === next) {
            return;
        }
        clearTimeout(timer);
        armed = next;
        try {
            if (Number.isFinite(next)) {
                // Precision while awake, plus an independent MV3 wakeup.
                timer = setTimeout(wake, Math.max(0, next - Date.now()));
                await chrome.alarms.create(alarm, { when: next });
            } else {
                await chrome.alarms.clear(alarm);
            }
        } catch (_error) {
            // Leave the timer live and retry the alarm on the next event.
            armed = undefined;
        }
    }

    function wake() {
        armed = undefined;
        startup.then(async () => {
            const poll = recovery?.takePoll();
            await sweep();
            if (poll) {
                await recovery.poll();
            }
        }).catch(() => serial(() => schedule(Date.now() + 30000)));
    }

    const reminderTime = item => item.route === 'pending' && !item.reminded && chrome.notifications?.create ?
        item.createdAt + 480000 : Infinity;

    function clearNotice(id) {
        if (id) {
            chrome.notifications?.clear?.(id).catch(() => {});
        }
    }

    async function notify(mode, id) {
        await chrome.notifications.create(id, {
            type: 'basic',
            iconUrl: chrome.runtime.getURL('icons/keepassxc_64x64.png'),
            title: 'KeePassXC-Browser',
            message: '请回到提交时使用的窗口类型，打开扩展处理。'
        });
        // An OS reply may arrive after expiry, discard or replacement. Keep
        // this continuation independent of the original candidate array.
        const name = notice(mode);
        const current = (await serial(() => chrome.storage.session.get([ name ])))[name];
        if (current?.id !== id || !count(mode)) {
            clearNotice(id);
        }
    }

    async function remind(mode, items, previous) {
        const storage = chrome.storage.session;
        const now = Date.now();
        const due = item => reminderTime(item) <= now && pendingState.active(item, now);
        if (previous?.id && !items.some(item => item.reminded)) {
            clearNotice(previous.id);
            previous = { at: previous.at };
            if (items.some(item => item.route === 'pending')) {
                await storage.set({ [notice(mode)]: previous });
            }
        }
        if (!items.some(due)) {
            if (previous && !items.some(item => item.route === 'pending')) {
                await storage.remove(notice(mode));
            }
            return items;
        }

        // The first actual dispatch starts the window. A merged reminder must
        // not slide it forward. Commit flags before asking the OS to display.
        const marked = items.map(item => due(item) ? { ...item, reminded: true } : item);
        const merged = previous && now - previous.at < 60000;
        const state = merged ? previous : { id: crypto.randomUUID(), at: now };
        await storage.set({ [key(mode)]: marked, [notice(mode)]: state });
        if (!merged && items.some(item => due(item) && pendingState.active(item, Date.now()))) {
            clearNotice(previous?.id);
            const at = Date.now();
            // No click handler, retry or alternate disclosure on denial.
            notify(mode, state.id).catch(() => {});
            if (at !== state.at) {
                await storage.set({ [notice(mode)]: { ...state, at } }).catch(() => {});
            }
        }
        return marked;
    }

    async function publish(mode, items, restoring, retry = 0) {
        const times = items.filter(item => item.route === 'pending')
            .map(({ createdAt, expiresAt }) => ({ createdAt, expiresAt }));
        const oldCount = count(mode);
        const previous = pending.get(mode)?.length || 0;
        pending.set(mode, times);
        let next = Infinity;
        for (const item of items) {
            next = Math.min(next, item.expiresAt, Math.max(retry, reminderTime(item)));
            if (item.phase === 'waiting') {
                next = Math.min(next, item.sentAt + 30000);
            }
        }
        deadlines.set(mode, next);
        if (oldCount !== times.length || previous !== times.length || restoring) {
            if (!restoring) {
                refresh(mode);
            }
            await recovery?.update(mode, oldCount, restoring);
        }
    }

    function handoff(item) {
        return item.route === 'banner' ? { ...item, route: 'pending', rev: item.rev + 1 } : item;
    }

    function execute(mode, fn, restoring = false, sweeping = false) {
        if (!modes.includes(mode)) {
            throw new Error('Unknown window type');
        }
        return serial(async () => {
            const storage = chrome.storage.session;
            const name = key(mode);
            const data = await storage.get([ name, warning(mode), notice(mode) ]);
            const original = data[name] || [];
            const now = Date.now();
            let items = pendingState.clean(original, now).map(item => restoring ?
                handoff(saveDecision.restore(item, now)) : saveDecision.tick(item, now));
            let dirty = false;

            async function commit(next) {
                const protect = detached(original, next);
                let retry = false;
                if (protect) {
                    await storage.set({ [deliveryKey]: true }).catch(() => {
                        interrupted = retry = true;
                    });
                }
                if (next.length) {
                    await storage.set({ [name]: next });
                } else {
                    await storage.remove(name);
                }
                if (retry) {
                    // Even at quota, cleanup has priority. Retry the bit
                    // once the removed item has freed its storage.
                    await storage.set({ [deliveryKey]: true }).catch(() => {});
                }
                items = next;
                dirty = true;
            }
            try {
                if (original.length !== items.length || original.some((item, i) => item !== items[i])) {
                    await commit(items);
                }
                return await fn(items, commit, Boolean(data[warning(mode)]) || fallback.has(mode));
            } finally {
                if (dirty) {
                    for (const old of original) {
                        if (old.route === 'banner' && !items.some(x => x.id === old.id && x.route === 'banner')) {
                            const { tabId, documentId } = old.attempts[0];
                            chrome.tabs.sendMessage(tabId, { action: 'pending_hide', args: { id: old.id } },
                                { documentId }).catch(() => {});
                        }
                    }
                    changed(mode, undefined, new Set(items.filter(item => item.route === 'banner').map(item => item.id)));
                }
                if (dirty || restoring || sweeping || items.some(item => reminderTime(item) <= Date.now())) {
                    // A reminder failure cannot undo a committed submission or
                    // turn a successful write into a failure response.
                    const projected = await remind(mode, items, data[notice(mode)]).catch(() => null);
                    // Quota failures must not cause a zero-delay wake loop.
                    await publish(mode, projected || items, restoring, projected ? 0 : Date.now() + 30000);
                    if (!sweeping) {
                        await schedule();
                    }
                }
            }
        });
    }

    async function mark(mode, failed) {
        if (!modes.includes(mode)) {
            throw new Error('Unknown window type');
        }
        return serial(async () => {
            if (failed) {
                fallback.add(mode);
            } else {
                fallback.delete(mode);
            }
            // Preallocated booleans have equal cost even at the session limit.
            await chrome.storage.session.set({ [warning(mode)]: failed }).catch(() => {});
            changed(mode);
        });
    }

    async function sweep(restoring = false) {
        await Promise.all(modes.map(mode => execute(mode, () => {}, restoring, true)));
        await serial(() => schedule());
    }

    function start(onChange, initialized) {
        if (startup) {
            return startup;
        }
        changed = onChange;
        chrome.alarms.onAlarm.addListener(event => {
            if (event.name === alarm) {
                wake();
            }
        });
        startup = serial(async () => {
            await chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
            const data = await chrome.storage.session.get([ ...modes.map(warning), deliveryKey ]);
            interrupted = data[deliveryKey] !== undefined;
            for (const mode of modes) {
                if (data[warning(mode)] === undefined) {
                    await chrome.storage.session.set({ [warning(mode)]: false });
                }
            }
            await recovery?.restore();
        }).then(() => sweep(true));
        recovery?.start(Promise.all([ startup, initialized ]));
        return startup;
    }

    // A standalone C-003 VM or a browser without a host can still use the
    // original storage API. Native work never holds the session writer.
    const focus = async ctx => recovery?.focus(ctx);
    const submitted = async ctx => recovery?.submitted(ctx);
    const panel = async (mode, status) => recovery?.panel(mode, status);
    const settled = () => !interrupted && !deliveries.size;
    return { modes, execute, mark, start, handoff, count, focus, submitted, panel, delivery, settled };
})();
