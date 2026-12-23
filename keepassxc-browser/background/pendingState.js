'use strict';

// C-003. Proposals are immutable until the session writer commits them.
// Attempts own site evidence. The shared item owns one secret and deadline.
const pendingState = (() => {
    const lifetime = 600000;
    const stepLifetime = 120000;
    const outcomes = [ 'success', 'rejected', 'challenge', 'unconfirmed', 'conflict' ];
    const active = (item, now) => Boolean(item && item.createdAt <= now && now < item.expiresAt);
    const clean = (items, now) => items.filter(item => active(item, now));
    const discard = (items, id) => items.filter(item => item.id !== id);
    const sameFrame = (a, b) => a.tabId === b.tabId && a.frameId === b.frameId;
    const sameSource = (a, b) => a.origin === b.origin && a.mode === b.mode;
    const sameDocument = (a, b) => sameFrame(a, b) && a.topOrigin === b.topOrigin && a.documentId === b.documentId;
    const sameStep = (a, b) => sameFrame(a, b) && sameSource(a, b) && a.topOrigin === b.topOrigin;

    // At most one username per frame. An ambiguous series loses even the
    // username, and cannot become unambiguous by expiring just the first step.
    function remember(steps, ctx, username, now) {
        const { mode, tabId, frameId, documentId, origin, topOrigin } = ctx;
        const live = clean(steps, now);
        const previous = live.find(step => sameStep(step, ctx));
        const step = { mode, tabId, frameId, documentId, origin, topOrigin, createdAt: now,
            expiresAt: previous?.expiresAt ?? now + stepLifetime, username: previous ? '' : username };
        return [ ...live.filter(other => !sameFrame(other, ctx) || other.mode !== mode), step ];
    }

    function consume(steps, ctx, now) {
        const live = clean(steps, now);
        const matching = live.filter(step => sameStep(step, ctx));
        const step = matching.length === 1 ? matching[0] : null;
        return {
            steps: live.filter(other => !sameFrame(other, ctx) || other.mode !== ctx.mode),
            username: step && (!step.nextDocument || step.nextDocument === ctx.documentId) ? step.username : ''
        };
    }

    // Permit the immediately following same-origin document for a split login.
    // An intervening navigation, a new embedder or closing the tab breaks it.
    function navigate(steps, { tabId, frameId, documentId, origin }, now) {
        return clean(steps, now).flatMap(step => {
            if (step.tabId !== tabId || (frameId > 0 && step.frameId !== frameId)) {
                return [ step ];
            }
            if (!documentId || step.frameId !== frameId || step.origin !== origin) {
                return [];
            }
            if ((step.nextDocument || step.documentId) === documentId) {
                return [ step ];
            }
            return step.nextDocument ? [] : [ { ...step, nextDocument: documentId } ];
        });
    }

    function extend(items, id, now) {
        return clean(items, now).map(item => {
            if (item.id !== id || item.extended) {
                return item;
            }
            return { ...item, extended: true, expiresAt: item.createdAt + 2 * lifetime, rev: item.rev + 1 };
        });
    }

    // Sort by submission time, never by network response order. Reverse before
    // the stable sort so simultaneous events retain newest-received priority.
    function current(item) {
        const { attempts } = item;
        return attempts.findLast(a => a.result === 'success') || attempts[attempts.length - 1];
    }

    function ordered(items) {
        return items.slice().reverse().sort((a, b) =>
            Number(b.result === 'success') - Number(a.result === 'success') || current(b).at - current(a).at);
    }

    function revise(item, attempts, route = item.route) {
        const latest = current({ attempts });
        const result = latest.result === 'conflict' ? 'unconfirmed' : latest.result || 'unconfirmed';
        return { ...item, attempts, result, route, rev: item.rev + 1 };
    }

    function accept(items, input, now) {
        const { id, documentId, tabId, frameId, mode, origin, topOrigin, username, password, route,
            kind = 'register', formId = null, fromStep = false } = input;
        const live = clean(items, now);
        const sameValue = item => sameSource(item, input) && item.username === username && item.password === password;

        const previous = items.find(item => item.id === id || item.attempts.some(a => a.id === id));
        if (previous) {
            const attempt = previous.attempts.find(a => a.id === id);
            const duplicate = Boolean(attempt) && active(previous, now) && sameDocument(attempt, input) &&
                attempt.formId === formId && attempt.kind === kind && (sameValue(previous) ||
                    (attempt.fromStep === true && !username.trim() && previous.password === password && sameSource(previous, input)));
            return { items: live, item: duplicate ? previous : null, duplicate };
        }

        // Never copy the old account list, confirmation or full URL.
        const attempt = { id, documentId, tabId, frameId, topOrigin, at: now, formId, kind, result: 'unconfirmed' };
        if (fromStep) {
            attempt.fromStep = true;
        }
        const existing = username.trim() && live.find(sameValue);
        if (existing) {
            const item = revise(existing, [ ...existing.attempts, attempt ], 'pending');
            return { items: live.map(entry => entry === existing ? item : entry), item, duplicate: false };
        }

        const item = {
            id, mode, origin, topOrigin, username, password, route,
            createdAt: now, expiresAt: now + lifetime, extended: false, reminded: false,
            attempts: [ attempt ], result: 'unconfirmed', phase: 'idle', rev: 1
        };
        return { items: [ ...live, item ], item, duplicate: false };
    }

    function bound(item, ctx, args, now) {
        if (!sameSource(item, ctx) || !active(item, now) || !args || Object.keys(args).length !== 3 ||
            !outcomes.includes(args.result) || !args.formId) {
            return;
        }
        return item.attempts.find(a => a.id === args.id && a.formId === args.formId && sameDocument(a, ctx) &&
            a.kind !== 'manual' && !a.ended && now >= a.at && now >= (a.reportedAt ?? a.at));
    }

    function evidence(items, ctx, args, now) {
        const item = items.find(candidate => bound(candidate, ctx, args, now));
        if (!item) {
            return items;
        }
        const attempt = bound(item, ctx, args, now);
        const old = attempt.result;
        let { result } = args;
        if (old === result || old === 'conflict' || (old === 'success' && result === 'unconfirmed')) {
            return items;
        }
        if (old === 'success' || (result === 'rejected' && (old === 'challenge' || attempt.kind !== 'login'))) {
            result = 'conflict';
        }
        if (result === 'rejected') {
            const rest = item.attempts.filter(a => a !== attempt);
            return rest.length ? items.map(x => x === item ? revise(item, rest) : x) : discard(items, item.id);
        }
        const attempts = item.attempts.map(a => a !== attempt ? a : { ...a, result, reportedAt: now });
        const route = result === 'success' ? item.route : 'pending';
        return items.map(x => x === item ? revise(item, attempts, route) : x);
    }

    function leave(items, { tabId, frameId, documentId }) {
        return items.map(item => {
            const attempts = item.attempts.map(a => {
                if (a.tabId !== tabId || (frameId > 0 && a.frameId !== frameId) ||
                    a.documentId === documentId || a.ended) {
                    return a;
                }
                return { ...a, ended: true, result: a.result === 'challenge' ? 'unconfirmed' : a.result };
            });
            return attempts.every((a, i) => a === item.attempts[i]) ? item : revise(item, attempts, 'pending');
        });
    }

    function correct(items, id, username, now) {
        const item = items.find(x => x.id === id);
        if (!active(item, now) || item.phase !== 'idle' || item.route !== 'pending' ||
            typeof username !== 'string' || !username.trim() || username === item.username ||
            items.some(x => sameSource(x, item) && x.username === username && x.password === item.password)) {
            return items;
        }
        // Site evidence was for the submitted account, not the edited one.
        const attempts = item.attempts.map(a => ({ ...a, ended: true, result: 'unconfirmed' }));
        return items.map(x => x === item ? { ...revise(item, attempts), username, corrected: true } : x);
    }

    return { active, clean, discard, extend, accept, evidence, bound, leave, current, ordered, correct,
        remember, consume, navigate, sameDocument };
})();
