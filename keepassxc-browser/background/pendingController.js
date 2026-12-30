'use strict';

// One writer for both the original prompt and recovery. Never await a native
// read, unlock or desktop dialog while holding the session writer.
const pendingController = (() => {
    let ready;
    const panels = new Set();
    const banners = new Map();
    const handle = (mode, id) => mode + '.' + id;
    const sending = new Set();
    const replace = (items, item) => items.map(x => x.id === item.id ? item : x);
    const byId = (items, id) => items.find(x => x.id === id);
    const fingerprint = hash => hash.slice(0, 12);
    const notify = (name, ...args) => Promise.resolve().then(() => pendingSession[name]?.(...args)).catch(() => {});

    // C-008. Observers get a boolean only. Re-read the existence of both
    // modes' storage keys (including the original banner and split logins),
    // never their values. A new event invalidates an unfinished read.
    let observer;
    let revision = 0;
    let receiving = 0;
    let restored = false;
    function changed() {
        ++revision;
        observer?.change();
    }

    async function permission() {
        if (!restored || receiving || sending.size || !pendingSession.settled() || stepDeadlines.size) {
            return false;
        }
        const before = revision;
        try {
            const keys = pendingSession.modes.flatMap(mode => [ 'registration.' + mode, 'registration-steps.' + mode ]);
            const bytes = await chrome.storage.session.getBytesInUse(keys);
            return bytes === 0 && before === revision;
        } catch (_unavailable) {
            return false;
        }
    }

    function observe(adapter) {
        observer = adapter;
        return { ready, permission, publish(view) {
            for (const panel of panels) {
                if (panel.documentId) {
                    panel.send({ event: 'maintenance', view });
                }
            }
        } };
    }

    // Steps are not candidates and must never appear in counts or reminders.
    // Serialize their own session keys with the candidate that consumes them.
    const stepAlarm = 'credential-step-expiry';
    const stepDeadlines = new Map();
    let stepTimer;
    let armedStep;

    async function scheduleSteps() {
        const next = Math.min(...stepDeadlines.values());
        if (armedStep === next) {
            return;
        }
        clearTimeout(stepTimer);
        armedStep = next;
        try {
            if (Number.isFinite(next)) {
                stepTimer = setTimeout(expireSteps, Math.max(0, next - Date.now()));
                await chrome.alarms.create(stepAlarm, { when: next });
            } else {
                await chrome.alarms.clear(stepAlarm);
            }
        } catch (_error) {
            armedStep = undefined;
        }
    }

    async function steps(mode, change, force = false) {
        if (!force && !stepDeadlines.has(mode)) {
            return '';
        }
        const key = 'registration-steps.' + mode;
        const storage = chrome.storage.session;
        const original = (await storage.get([ key ]))[key] || [];
        const { steps: next, username } = change(original, Date.now());
        async function store(records) {
            const wasEmpty = !stepDeadlines.size;
            if (records.length) {
                if (records.length !== original.length || records.some((step, i) => step !== original[i])) {
                    await storage.set({ [key]: records });
                }
                stepDeadlines.set(mode, Math.min(...records.map(step => step.expiresAt)));
            } else {
                if (original.length) {
                    await storage.remove(key);
                }
                stepDeadlines.delete(mode);
            }
            await scheduleSteps();
            if (wasEmpty !== !stepDeadlines.size) {
                changed();
            }
        }
        try {
            await store(next);
        } catch {
            // A rejected ambiguity marker must not make the previous account
            // usable again. Retain unrelated frames and fail the new step.
            const unaffected = original.filter(step => next.includes(step));
            if (unaffected.length < original.length) {
                await store(unaffected);
            }
            throw new Error('Step unavailable');
        }
        return username || '';
    }

    const sweepSteps = force => Promise.all((pendingSession.modes || []).map(mode =>
        pendingSession.execute(mode, () => steps(mode,
            (records, now) => ({ steps: pendingState.clean(records, now) }), force))));

    function expireSteps() {
        armedStep = undefined;
        ready.then(() => sweepSteps(false)).catch(() => {});
    }

    function reset(panel) {
        panel.version++;
        panel.access.clear();
        panel.clearToken = null;
        return panel.version;
    }

    function invalidate(mode, result, liveBanners) {
        if (liveBanners) {
            changed();
            for (const [ key, entry ] of banners) {
                if (entry.ctx.mode === mode && !liveBanners.has(entry.id)) {
                    banners.delete(key);
                }
            }
        }
        for (const panel of panels) {
            if (panel.mode === mode) {
                reset(panel);
                panel.send({ event: 'refresh', result });
            }
        }
    }

    // Withdrawal must be visible even during the intent storage write.
    function revoke(mode, id) {
        const canceled = [];
        for (const op of sending) {
            if (op.mode === mode && op.id === id) {
                op.canceled = true;
                canceled.push(op);
            }
        }
        return canceled;
    }

    function transfer(mode, id, discard = false) {
        const canceled = revoke(mode, id);
        banners.delete(handle(mode, id));
        return pendingSession.execute(mode, async (items, commit) => {
            const item = byId(items, id);
            if (item && (item.route === 'banner' || (discard && canceled.some(op => op.rolledBack === item.rev)))) {
                await commit(discard ? pendingState.discard(items, id) : replace(items, pendingSession.handoff(item)));
            }
        });
    }

    async function receive(ctx, args) {
        const { mode } = ctx;
        const connected = keepass.isConnected && !keepass.isDatabaseClosed && keepass.isAssociated();
        const simple = ctx.frameId === 0 && args.username.trim() && [ undefined, 'register', 'login' ].includes(args.kind);
        const route = simple && connected ? 'banner' : 'pending';
        const accepted = await pendingSession.execute(mode, async (items, commit) => {
            const replay = items.some(item => item.id === args.id || item.attempts.some(a => a.id === args.id));
            const step = replay ? '' : await steps(mode, (stored, now) => pendingState.consume(stored, ctx, now));
            const fromStep = Boolean(step && args.kind === 'login' && !args.username.trim());
            const username = fromStep ? step : args.username;
            const next = pendingState.accept(items, { ...args, ...ctx, route, username, fromStep }, Date.now());
            if (!next.item || next.duplicate) {
                return { accepted: next.duplicate };
            }
            await commit(next.items);
            const { id, rev } = next.item;
            const banner = next.item.route === 'banner';
            if (banner) {
                armBanner(ctx, id);
            } else {
                banners.delete(handle(mode, id));
            }
            return { accepted: true, banner, id, rev, compare: connected && !banner && username.trim() &&
                next.item.phase === 'idle' };
        });
        if (!accepted.id) {
            return { accepted: accepted.accepted };
        }
        if (args.kind !== 'manual') {
            notify('submitted', ctx);
        }
        if (accepted.compare) {
            pendingHost.query(ctx.origin).then(proof =>
                verify(mode, accepted.id, proof, { rev: accepted.rev })).catch(() => {});
        }
        return { accepted: true, banner: accepted.banner };
    }

    function report(ctx, args) {
        for (const op of sending) {
            const attempt = op.bound && pendingState.bound(op.bound, ctx, args, Date.now());
            if (attempt && attempt.result !== 'conflict' && attempt.result !== args.result) {
                op.canceled = true;
            }
        }
        return pendingSession.execute(ctx.mode, async (items, commit) => {
            const next = pendingState.evidence(items, ctx, args, Date.now());
            if (next !== items) {
                await commit(next);
                // A positive result can arrive after the original prompt was
                // drawn. It changes no target field. Every other change hands
                // the prompt over or removes it and invalidates its grant.
                const entry = banners.get(handle(ctx.mode, args.id));
                const item = byId(next, args.id);
                if (entry?.target && item?.route === 'banner' && item.result === 'success' &&
                    entry.target.rev === item.rev - 1) {
                    entry.target.rev = item.rev;
                }
            }
        });
    }

    const target = (item, proof) => ({
        id: item.id, rev: item.rev, route: item.route, origin: item.origin, status: 'ready',
        epoch: proof.epoch, hash: proof.hash, name: proof.name, multiple: Boolean(proof.multiple)
    });

    // Start the fresh comparison independently of the page's reply channel.
    // Navigation before 'shown' must not produce a duplicate saved-login prompt.
    async function inspectBanner(ctx, id) {
        const proof = await pendingHost.query(ctx.origin);
        return pendingSession.execute(ctx.mode, async (items, commit) => {
            const item = byId(items, id);
            if (!pendingState.active(item, Date.now()) || item.phase !== 'idle' || item.corrected ||
                !item.attempts.some(a => a.id === id && pendingState.sameDocument(a, ctx))) {
                return;
            }
            if (pendingHost.isCurrent(proof) && saveDecision.ready(item, proof)) {
                if (saveDecision.matches(item, proof)) {
                    await commit(pendingState.discard(items, id));
                    return;
                }
                if (submissionContext.owns(item, ctx) && !proof.multiple && !proof.needsCheck &&
                    !proof.entries.some(e => e.username === item.username)) {
                    return target(item, proof);
                }
            }
            if (item.route === 'banner') {
                await commit(replace(items, pendingSession.handoff(item)));
            }
        });
    }

    function armBanner(ctx, id) {
        const key = handle(ctx.mode, id);
        const entry = { ctx, id, shown: false };
        banners.set(key, entry);
        entry.prepared = inspectBanner(ctx, id).catch(() => null);
        setTimeout(() => {
            if (banners.get(key) === entry && !entry.shown) {
                transfer(ctx.mode, id).catch(() => {});
            }
        }, 1500);
    }

    async function banner(ctx, args) {
        const { id, choice } = args || {};
        const { mode } = ctx;
        const entry = banners.get(handle(mode, id));
        if (!entry || entry.ctx.origin !== ctx.origin || !pendingState.sameDocument(entry.ctx, ctx)) {
            return { ok: false };
        }
        if (choice === 'defer' || choice === 'discard') {
            await transfer(mode, id, choice === 'discard');
            return { ok: true };
        }
        const live = () => banners.get(handle(mode, id)) === entry;
        if (choice === 'shown' && !entry.shown && !entry.checking) {
            entry.checking = true;
            const proof = await entry.prepared;
            const shown = await pendingSession.execute(mode, items => {
                const item = byId(items, id);
                if (live() && submissionContext.owns(item, ctx) && pendingState.active(item, Date.now()) &&
                    pendingHost.isCurrent(proof)) {
                    entry.shown = true;
                    entry.target = target(item, proof);
                    return { ok: true, name: proof.name, fingerprint: fingerprint(proof.hash) };
                }
            });
            if (shown && live() && pendingHost.isCurrent(proof)) {
                return shown;
            }
            await transfer(mode, id);
        } else if (choice === 'add' && entry.target) {
            const grant = entry.target;
            delete entry.target;
            try {
                return { ok: await authorize(mode, { ...grant, action: 'add' }, live) };
            } finally {
                if (live()) {
                    await transfer(mode, id);
                }
            }
        }
        return { ok: false };
    }

    // Take the veto before the first await, including a cold worker and the
    // offscreen document's asynchronous identity check. Never wait for an
    // updater response on a submission or a write.
    function message(request, sender) {
        if (![ 'pending_relay', 'pending_submit', 'pending_step', 'pending_error' ].includes(request.action)) {
            return dispatch(request, sender);
        }
        ++receiving;
        changed();
        return dispatch(request, sender).finally(() => {
            --receiving;
            changed();
        });
    }

    async function dispatch({ action, args }, sender) {
        await ready;
        if (action === 'pending_relay') {
            const url = chrome.runtime.getURL('offscreen/offscreen.html');
            if (sender.tab || sender.url !== url || sender.id !== chrome.runtime.id ||
                ![ 'pending_submit', 'pending_error', 'pending_step' ].includes(args?.action)) {
                return { ignored: true };
            }
            const [ offscreen ] = await chrome.runtime.getContexts({
                contextTypes: [ 'OFFSCREEN_DOCUMENT' ], documentUrls: [ url ]
            });
            if (!offscreen || (sender.documentId && sender.documentId !== offscreen.documentId)) {
                return { ignored: true };
            }
            return dispatch(args, args.sender);
        }
        if (action === 'pending_frame_policy') {
            // This is a read-only hint for the current document, never a
            // grant. Reevaluate the sender and settings on every submission.
            if (!submissionContext.content(sender, page.settings, true)) {
                return { ignored: true };
            }
            return { manual: true, automatic: Boolean(submissionContext.content(sender, page.settings, false)) };
        }
        const manual = [ 'pending_submit', 'pending_error' ].includes(action) && args?.kind === 'manual';
        const ctx = submissionContext.content(sender, page.settings, manual);
        if (!ctx) {
            return { ignored: true };
        }
        if (action === 'pending_prepare') {
            await ensureOffscreen();
            return true;
        }
        if (action === 'pending_focus') {
            notify('focus', ctx);
            return;
        }
        if (action === 'pending_banner') {
            return banner(ctx, args);
        }
        if (action === 'pending_result') {
            // The content script gets no indication of a match or list state.
            await report(ctx, args);
            return;
        }
        if (![ 'pending_submit', 'pending_error', 'pending_step' ].includes(action)) {
            return;
        }
        try {
            if (action === 'pending_step' && args && Object.keys(args).length === 1 &&
                typeof args.username === 'string' && args.username.trim()) {
                await pendingSession.execute(ctx.mode, () => steps(ctx.mode, (records, now) =>
                    ({ steps: pendingState.remember(records, ctx, args.username, now) }), true));
                return { accepted: true };
            }
            if (action === 'pending_submit' && submissionContext.input(args)) {
                const result = await receive(ctx, args);
                if (result.accepted) {
                    return result;
                }
            } else if (stepDeadlines.has(ctx.mode)) {
                await pendingSession.execute(ctx.mode, () => steps(ctx.mode, (records, now) =>
                    pendingState.consume(records, ctx, now)));
            }
        } catch (_error) {
            // Never include fields or a storage exception in diagnostics.
        }
        await pendingSession.mark(ctx.mode, true);
        return { accepted: false };
    }

    async function authorize(mode, grant, live, check = async () => true) {
        const operation = { mode, id: grant.id, rev: grant.rev, canceled: false };
        sending.add(operation);
        changed();
        try {
            const proof = await pendingHost.query(grant.origin);
            const valid = () => live() && !operation.canceled && pendingHost.isCurrent(proof);
            if (!valid() || !await check() || !valid()) {
                return false;
            }
            return await pendingSession.execute(mode, async (items, commit) => {
                const item = byId(items, grant.id);
                if (!item || !valid()) {
                    return false;
                }
                const intent = saveDecision.authorize(item, {
                    ...grant, mode, username: item.username, intentId: crypto.randomUUID(), confirmed: true, checked: true
                }, proof, Date.now());
                if (!intent) {
                    return false;
                }
                const { origin, attempts, createdAt, expiresAt } = item;
                operation.bound = { mode, origin, attempts, createdAt, expiresAt };

                // Crash from here onwards => unknown, never replay. During
                // this await a lock, close, discard or expiry can win.
                await commit(replace(items, pendingSession.handoff(intent)));
                let response;
                try {
                    if (!valid() || !pendingState.active(item, Date.now())) {
                        throw new Error('Revoked');
                    }
                    response = pendingHost.send(proof, intent, intent.uuid, valid, {
                        version: grant.target?.version, desktopChecked: grant.desktopChecked,
                        databaseChecked: grant.databaseChecked
                    });
                } catch (_notSent) {
                    const rollback = pendingSession.handoff({ ...item, rev: intent.rev + 1 });
                    await commit(pendingState.clean(replace(items, rollback), Date.now()));
                    operation.rolledBack = rollback.rev;
                    return false;
                }
                const waiting = pendingSession.handoff(saveDecision.sent(intent, Date.now()));
                watchReceipt(response, mode, item.id, intent.intentId);
                await commit(replace(items, waiting));
                return true;
            });
        } finally {
            sending.delete(operation);
            changed();
        }
    }

    function watchReceipt(response, mode, id, intentId) {
        // The handoff can outlive the candidate, even after discard/expiry.
        const settle = pendingSession.delivery(intentId);
        response.catch(() => 'unknown').then(async outcome => {
            try {
                await finish(mode, id, intentId, outcome);
            } finally {
                await settle(outcome);
            }
        }).catch(() => invalidate(mode)).finally(changed);
    }

    async function finish(mode, id, intentId, outcome) {
        const origin = await pendingSession.execute(mode, async (items, commit) => {
            const item = byId(items, id);
            if (item?.intentId !== intentId) {
                return;
            }
            const updated = saveDecision.receipt(item, intentId, outcome, Date.now());
            if (updated !== item) {
                await commit(replace(items, updated));
                return item.origin;
            }
        });
        if (origin && outcome === 'success') {
            const proof = await pendingHost.query(origin);
            await verify(mode, id, proof, { intentId });
        }
    }

    async function verify(mode, id, proof, expected, selected, live = () => true) {
        const matched = await pendingSession.execute(mode, async (items, commit) => {
            const item = byId(items, id);
            if (live() && item?.route === 'pending' && pendingState.active(item, Date.now()) &&
                pendingHost.isCurrent(proof) && Object.keys(expected).every(key => item[key] === expected[key]) &&
                saveDecision.matches(item, proof, selected?.uuid) && (!selected || saveDecision.unchanged(selected, proof))) {
                await commit(pendingState.discard(items, id));
                return true;
            }
            return false;
        });
        if (matched) {
            invalidate(mode, 'matched');
        }
        return matched;
    }

    // A grant contains only routing information and short-lived versions.
    // The panel receives display fields and random tokens, never a proof.
    function row(item, proof, lookup, access) {
        const { id, phase, username, origin, createdAt, expiresAt, extended, result } = item;
        const attempt = pendingState.current(item);
        const wrongDatabase = Boolean(item.hash && item.hash !== proof.hash);
        const waiting = [ 'waiting', 'intent' ].includes(phase);
        const readable = !waiting && !wrongDatabase && saveDecision.ready(item, lookup);
        const same = readable ? lookup.entries.filter(entry => entry.username === username) : [];
        const editable = readable && [ 'idle', 'failed' ].includes(phase);
        const matched = same.some(e => e.password === item.password && (!item.uuid || e.uuid === item.uuid));
        const canAdd = editable && !item.uuid && !same.length;
        const canSeparate = editable && !item.uuid && Boolean(same.length) && !matched;
        const token = crypto.randomUUID();
        const choices = same.map(entry => {
            const snapshot = saveDecision.snapshot(lookup, entry);
            let action = null;
            if (!item.uuid || item.uuid === entry.uuid) {
                if (entry.password === item.password) {
                    action = 'verify';
                } else if (editable && !matched && (phase === 'idle' || item.uuid)) {
                    action = 'update';
                }
            }
            return { ...snapshot, action };
        });
        const targets = choices.map(({ uuid, needsCheck, action }) => {
            const meta = lookup.details?.find(entry => entry.uuid === uuid);
            return { uuid, needsCheck, action, name: meta?.name || '', group: meta?.group || '' };
        });
        const manual = choices.some(t => t.action === 'verify');
        const needsCheck = readable && Boolean(lookup.needsCheck);
        const canCorrect = phase === 'idle';
        const grant = { ...target(item, proof), choices, canAdd, canSeparate, canCorrect, phase,
            legacy: !attempt.formId, sequence: 0 };
        access.set(token, grant);

        let suggestion = 'review';
        if (result === 'success' && username.trim() && !item.corrected && phase === 'idle' && readable) {
            if (canAdd && [ 'register', 'login' ].includes(attempt.kind)) {
                suggestion = 'add';
            } else if (choices.length === 1 && choices[0].action === 'update' &&
                [ 'login', 'change', 'reset' ].includes(attempt.kind)) {
                suggestion = 'update';
            }
        }
        return { id, token, phase, origin, username, result, createdAt, expiresAt, extended,
            kind: attempt.kind, at: attempt.at, topOrigin: attempt.topOrigin,
            topOrigins: [ ...new Set(item.attempts.map(a => a.topOrigin)) ],
            conflict: attempt.result === 'conflict', fromStep: Boolean(attempt.fromStep),
            corrected: Boolean(item.corrected), attemptCount: item.attempts.length,
            targets, suggestion, needsCheck, canCorrect, canAdd, canSeparate, manual, wrongDatabase,
            uuid: item.uuid, blocked: !readable && !waiting && !wrongDatabase, multiple: grant.multiple };
    }

    async function project(panel, options, version) {
        const mode = panel.mode;
        const current = () => panels.has(panel) && version === panel.version;
        const { list, failed } = await pendingSession.execute(mode, (items, commit, failure) => ({
            list: pendingState.ordered(items.filter(item => item.route === 'pending')).map(item => ({
                id: item.id, rev: item.rev, expiresAt: item.expiresAt, origin: item.origin, phase: item.phase
            })),
            failed: failure
        }));
        if (!current()) {
            return;
        }
        const summary = { count: list.length, failed, expires: list.map(x => x.expiresAt) };
        const send = data => current() && panel.send({ event: 'view', ...summary, ...data });
        if (!list.length) {
            send({ status: 'empty' });
            return;
        }
        // The desktop's modal dialog may block the very first status read.
        // Show the committed phase immediately, without exposing a row,
        // a target or an authorization before the fresh proof arrives.
        send({ status: 'checking', waiting: list.some(item => item.phase === 'waiting'),
            unknown: list.some(item => item.phase === 'unknown') });
        const proof = await pendingHost.status(options);
        if (!current()) {
            return;
        }
        notify('panel', mode, proof.status);
        if (!pendingHost.isCurrent(proof)) {
            send({ status: proof.status === 'ready' ? 'uncertain' : proof.status });
            return;
        }

        // Use one fresh read per origin in this projection. Drop the native
        // data before reading another site. Writes always perform a new read.
        const rows = new Map();
        const access = new Map();
        for (const origin of new Set(list.map(x => x.origin))) {
            if (!current()) {
                return;
            }
            const group = list.filter(x => x.origin === origin);
            const read = group.some(x => ![ 'waiting', 'intent' ].includes(x.phase));
            const lookup = read ? await pendingHost.query(origin) : null;
            if (!current()) {
                return;
            }
            if (!pendingHost.isCurrent(proof) || (read && !pendingHost.isCurrent(lookup) &&
                ![ 'denied', 'uncertain' ].includes(lookup.status))) {
                send({ status: !lookup || lookup.status === 'ready' ? 'uncertain' : lookup.status });
                return;
            }
            const removed = await pendingSession.execute(mode, async (items, commit) => {
                if (!current() || !pendingHost.isCurrent(proof)) {
                    return false;
                }
                const matched = new Set();
                for (const entry of group) {
                    const item = byId(items, entry.id);
                    if (!item || item.rev !== entry.rev || item.route !== 'pending' || !pendingState.active(item, Date.now())) {
                        return false;
                    }
                    if (item.phase !== 'waiting' && lookup && pendingHost.isCurrent(lookup) &&
                        saveDecision.matches(item, lookup)) {
                        matched.add(item.id);
                    } else {
                        rows.set(item.id, row(item, proof, lookup, access));
                    }
                }
                if (matched.size) {
                    await commit(items.filter(item => !matched.has(item.id)));
                    return true;
                }
                return false;
            });
            if (removed) {
                invalidate(mode, 'matched');
                return;
            }
        }

        if (!current()) {
            return;
        }
        if (!await panel.check()) {
            panel.close();
            return;
        }
        if (!current()) {
            return;
        }
        if (!pendingHost.isCurrent(proof) || rows.size !== list.length || list.some(x => Date.now() >= x.expiresAt)) {
            send({ status: 'uncertain' });
            return;
        }
        panel.access = access;
        panel.clearToken = crypto.randomUUID();
        send({ status: 'ready', rows: list.map(x => rows.get(x.id)), clearToken: panel.clearToken,
            name: proof.name, fingerprint: fingerprint(proof.hash), multiple: Boolean(proof.multiple) });
    }

    function feedback(panel, result) {
        reset(panel);
        panel.send({ event: 'refresh', result });
    }

    async function write(panel, grant, msg, live) {
        const { action, uuid } = msg;
        const mode = panel.mode;
        if (msg.checked !== true || (grant.multiple && msg.databaseChecked !== true) ||
            (grant.selection !== undefined && grant.selection !== uuid)) {
            return false;
        }
        const selected = grant.choices.find(choice => choice.uuid === uuid && choice.action === action);
        if (action === 'verify') {
            const choices = grant.choices.filter(choice => choice.action === 'verify');
            const match = selected || (grant.legacy && !uuid && choices.length === 1 ? choices[0] : null);
            if (!match) {
                return false;
            }
            const lookup = await pendingHost.query(grant.origin);
            return live() && lookup.epoch === grant.epoch && lookup.hash === grant.hash &&
                lookup.name === grant.name && Boolean(lookup.multiple) === grant.multiple && await panel.check() &&
                verify(mode, grant.id, { ...lookup, checked: true }, { rev: grant.rev }, match, live);
        }
        const separate = grant.canSeparate && msg.separate === true;
        if (action === 'add' ? (!grant.canAdd && !separate) || uuid : (action !== 'update' || !selected)) {
            return false;
        }
        return authorize(mode, { ...grant, action, target: selected, targets: grant.choices, separate,
            desktopChecked: msg.desktopChecked === true, databaseChecked: msg.databaseChecked === true,
            blankChecked: msg.blankChecked === true, resolved: msg.resolved === true, notWritten: msg.notWritten === true
        }, live, () => panel.check());
    }

    async function command(panel, msg, projection, version) {
        const { action, token } = msg;
        const current = () => panels.has(panel) && panel.version === version;
        const grant = panel.access.get(token);
        const clear = action === 'clear' && msg.checked === true && panel.clearToken && token === panel.clearToken;
        const targets = clear ? Array.from(panel.access.values()) : grant && action === 'discard' ? [ grant ] : [];
        const canceled = targets.flatMap(entry => {
            entry.sequence++;
            return revoke(panel.mode, entry.id);
        });
        if (grant && [ 'correct', 'select' ].includes(action)) {
            grant.sequence++;
            if (action === 'select') {
                grant.selection = msg.uuid;
            } else {
                revoke(panel.mode, grant.id);
            }
        }
        const sequence = grant?.sequence;
        if (!await panel.check() || !panels.has(panel)) {
            panel.close();
            return;
        }
        const mode = panel.mode;
        if (action === 'open' && observer) {
            panel.send({ event: 'maintenance', view: observer.open() });
        }
        if (targets.length) {
            // A withdrawal may itself invalidate the originating view when
            // its exact, unsent intent rolls back. Permit only that revision.
            const rolledBack = target => canceled.find(op => op.id === target.id && op.rev === target.rev && op.rolledBack);
            return pendingSession.execute(mode, async (items, commit) => {
                if (!current() && !targets.some(rolledBack)) {
                    return;
                }
                if (!targets.every(t => byId(items, t.id)?.rev === (rolledBack(t)?.rolledBack ?? t.rev))) {
                    return;
                }
                if (clear) {
                    await steps(mode, () => ({ steps: [] }));
                }
                await commit(items.filter(item => !targets.some(t => t.id === item.id)));
            });
        }
        if (!current()) {
            return;
        }
        if (action === 'dismiss') {
            return pendingSession.mark(mode, false);
        }
        if (projection) {
            return project(panel, {
                unlock: action === 'unlock',
                reconnect: [ 'open', 'refresh', 'reconnect' ].includes(action)
            }, version);
        }
        const live = () => current() && grant === panel.access.get(token) && grant.sequence === sequence;
        if (!grant || !live() || action === 'select') {
            return;
        }
        if ([ 'extend', 'correct' ].includes(action)) {
            const done = await pendingSession.execute(mode, async (items, commit) => {
                const item = byId(items, grant.id);
                if (!live() || item?.rev !== grant.rev || item.route !== 'pending') {
                    return false;
                }
                let next = items;
                if (action === 'extend' && !item.extended) {
                    next = pendingState.extend(items, grant.id, Date.now());
                } else if (action === 'correct' && grant.canCorrect && pendingHost.isCurrent(grant)) {
                    next = pendingState.correct(items, grant.id, msg.username, Date.now());
                }
                if (next !== items) {
                    await commit(next);
                    return true;
                }
                return false;
            });
            if (!done && live()) {
                feedback(panel, action === 'correct' ? 'account' : 'changed');
            }
            return;
        }
        if (grant.busy === sequence) {
            return;
        }
        grant.busy = sequence;
        try {
            if (!await write(panel, grant, msg, live) && live()) {
                feedback(panel, 'changed');
            }
        } finally {
            if (grant.busy === sequence) {
                delete grant.busy;
            }
        }
    }

    function connect(port) {
        if (port.name !== 'registration-panel' || !submissionContext.panelSender(port.sender)) {
            return;
        }
        const challenge = crypto.randomUUID();
        const panel = {
            version: 0, access: new Map(),
            send(data) {
                if (panels.has(panel)) {
                    try {
                        port.postMessage(data);
                    } catch (_closed) {
                        panel.close();
                    }
                }
            },
            close() {
                if (panels.delete(panel)) {
                    reset(panel);
                    port.disconnect();
                }
            },
            async check() {
                const ctx = await submissionContext.panel(port.sender, challenge, panel.windowId);
                if (!ctx || (panel.documentId && (panel.documentId !== ctx.documentId || panel.mode !== ctx.mode))) {
                    return false;
                }
                panel.documentId = ctx.documentId;
                panel.mode = ctx.mode;
                return true;
            }
        };
        panels.add(panel);
        port.onDisconnect.addListener(() => {
            panels.delete(panel);
            reset(panel);
        });
        port.onMessage.addListener(msg => {
            if (msg.action === 'open' && !panel.windowId) {
                panel.windowId = msg.windowId;
            }
            const projection = [ 'open', 'refresh', 'unlock', 'reconnect', 'sync' ].includes(msg.action);
            const version = projection ? reset(panel) : panel.version;
            ready.then(() => {
                if (panels.has(panel) && panel.version === version) {
                    return command(panel, msg, projection, version);
                }
            }).catch(() => {
                if (panel.version === version) {
                    reset(panel);
                    panel.send({ event: 'unavailable' });
                }
            });
        });
        panel.send({ event: 'bind', challenge });
    }

    function release(event) {
        const { tabId, frameId, documentId } = event;
        let origin;
        try {
            origin = new URL(event.url).origin;
        } catch (_closed) {
            // Tab removal and non-web documents cannot continue a login.
        }
        if (!frameId) {
            for (const [ key, { id, ctx } ] of banners) {
                if (ctx.tabId === tabId && ctx.documentId !== documentId) {
                    banners.delete(key);
                    revoke(ctx.mode, id);
                }
            }
        }
        ready.then(() => Promise.all(pendingSession.modes.map(mode => pendingSession.execute(mode, async (items, commit) => {
            const next = pendingState.leave(items, { tabId, frameId, documentId });
            if (next.some((item, i) => item !== items[i])) {
                await commit(next);
            }
            await steps(mode, (records, now) => ({
                steps: pendingState.navigate(records, { tabId, frameId, documentId, origin }, now)
            }));
        })))).catch(() => {});
    }

    function start(initialized) {
        chrome.alarms?.onAlarm.addListener(event => {
            if (event.name === stepAlarm) {
                expireSteps();
            }
        });
        ready = Promise.all([ initialized, pendingSession.start(invalidate, initialized) ]).then(() => sweepSteps(true));
        ready.then(() => {
            restored = true;
            changed();
        }).catch(() => {});
        chrome.runtime.onConnect.addListener(connect);
        chrome.tabs.onRemoved.addListener(tabId => release({ tabId }));
        chrome.webNavigation.onCommitted.addListener(release);
        pendingHost.onChange(() => {
            banners.clear();
            for (const mode of pendingSession.modes) {
                invalidate(mode, 'connection');
                ready.then(() => pendingSession.execute(mode, async (items, commit) => {
                    const next = items.map(item => pendingSession.handoff(saveDecision.tick(item, Date.now(), true)));
                    if (items.some((item, i) => item !== next[i])) {
                        await commit(next);
                    }
                })).catch(() => {});
            }
        });
    }

    return { start, message, observe };
})();
