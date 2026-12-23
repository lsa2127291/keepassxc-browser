'use strict';

// C-005. Only the worker creates a grant. A target version exists solely
// while its view is live. Intent records contain neither the version nor
// the pre-existing login from the desktop.
const saveDecision = (() => {
    const waitingMs = 30000;
    const nonempty = value => typeof value === 'string' && value.trim().length > 0;
    const detail = (proof, entry) => proof.details?.find(d => d.uuid === entry.uuid);
    const incomplete = (proof, entry) => Boolean(detail(proof, entry)?.incomplete ?? proof.needsCheck);

    function ready(item, proof) {
        if (!item || proof?.status !== 'ready' || proof.origin !== item.origin ||
            !nonempty(proof.hash) || !nonempty(proof.name) || proof.epoch === undefined || proof.epoch === null ||
            !Array.isArray(proof.entries)) {
            return false;
        }
        const seen = new Set();
        for (const entry of proof.entries) {
            if (!nonempty(entry?.uuid) || seen.has(entry.uuid.toLowerCase()) ||
                typeof entry.username !== 'string' || typeof entry.password !== 'string' ||
                (entry.reference !== undefined && entry.reference !== false) ||
                (entry.hash !== undefined && entry.hash !== proof.hash) ||
                (entry.origin !== undefined && entry.origin !== proof.origin)) {
                return false;
            }
            seen.add(entry.uuid.toLowerCase());
        }
        return true;
    }

    function matches(item, proof, uuid = null) {
        if (!ready(item, proof) || ((item.hash || item.phase !== 'idle') && proof.hash !== item.hash) ||
            (!item.username.trim() && proof.checked !== true && !item.uuid)) {
            return false;
        }
        return proof.entries.some(entry => entry.username === item.username && entry.password === item.password &&
            (!item.uuid || entry.uuid === item.uuid) && (!uuid || entry.uuid === uuid) &&
            (proof.checked === true || !incomplete(proof, entry)));
    }

    function snapshot(proof, entry) {
        // Older adapters may only supply the three fields in C-004.
        const version = detail(proof, entry)?.version || nacl.util.encodeBase64(nacl.hash(
            nacl.util.decodeUTF8(JSON.stringify([ proof.epoch, entry, proof.needsCheck ]))));
        return { uuid: entry.uuid, version, needsCheck: incomplete(proof, entry) };
    }

    function unchanged(target, proof) {
        const selected = proof.entries.filter(entry => entry.uuid === target?.uuid);
        if (selected.length !== 1) {
            return false;
        }
        const [ entry ] = selected;
        if (nonempty(target.version)) {
            const fresh = snapshot(proof, entry);
            return fresh.version === target.version && fresh.needsCheck === target.needsCheck;
        }
        // A caller comparing two immediate, full in-memory reads (C-005).
        return !proof.details && !proof.needsCheck && Object.keys(entry).length === 3 &&
            Object.keys(target).length === 3 && entry.username === target.username &&
            entry.password === target.password;
    }

    function authorize(item, grant, proof, now) {
        if (!pendingState.active(item, now) || !ready(item, proof) || !nonempty(grant?.intentId) ||
            grant.confirmed !== true || grant.checked !== true || grant.intentId === item.intentId ||
            grant.id !== item.id || grant.rev !== item.rev || grant.route !== item.route ||
            grant.mode !== item.mode || grant.origin !== item.origin || grant.username !== item.username ||
            grant.hash !== proof.hash || grant.name !== proof.name || grant.epoch !== proof.epoch ||
            Boolean(grant.multiple) !== Boolean(proof.multiple) || (proof.multiple && grant.databaseChecked !== true) ||
            (!item.username.trim() && grant.blankChecked !== true)) {
            return null;
        }

        const same = proof.entries.filter(entry => entry.username === item.username);
        if (same.some(entry => entry.password === item.password && (!item.uuid || entry.uuid === item.uuid))) {
            return null;
        }
        let uuid = null;
        if (grant.action === 'add') {
            if (grant.target || (proof.needsCheck && grant.desktopChecked !== true) ||
                (same.length && (grant.separate !== true || grant.route !== 'pending' ||
                    grant.targets?.length !== same.length || !grant.targets.every(t => unchanged(t, proof)))) ||
                (grant.targets?.length && !same.length)) {
                return null;
            }
        } else if (grant.action === 'update') {
            if (grant.route !== 'pending' || !nonempty(grant.target?.uuid) || !unchanged(grant.target, proof) ||
                !same.some(entry => entry.uuid === grant.target.uuid) ||
                (grant.target.needsCheck && grant.desktopChecked !== true)) {
                return null;
            }
            uuid = grant.target.uuid;
        } else {
            return null;
        }

        if (item.phase === 'failed') {
            if (grant.resolved !== true || grant.notWritten !== true || item.hash !== proof.hash || item.uuid !== uuid) {
                return null;
            }
        } else if (item.phase !== 'idle') {
            return null;
        }

        return {
            ...item, phase: 'intent', rev: item.rev + 1, intentId: grant.intentId,
            hash: proof.hash, uuid, sentAt: null, acknowledged: false
        };
    }

    function sent(item, now) {
        if (!pendingState.active(item, now) || item.phase !== 'intent') {
            return item;
        }
        return { ...item, phase: 'waiting', sentAt: now, rev: item.rev + 1 };
    }

    function receipt(item, intentId, result, now) {
        if (!pendingState.active(item, now) || item.intentId !== intentId || item.acknowledged ||
            (item.phase !== 'waiting' && item.phase !== 'unknown')) {
            return item;
        }

        // A success reply alone is not proof. A fresh read is still required.
        const phase = result === 'failed' ? 'failed' : 'unknown';
        const acknowledged = result === 'failed' || result === 'success';
        return { ...item, phase, acknowledged, rev: item.rev + 1 };
    }

    function tick(item, now, disconnected = false) {
        if (pendingState.active(item, now) && (item.phase === 'intent' ||
            (item.phase === 'waiting' && (disconnected || now - item.sentAt >= waitingMs)))) {
            return { ...item, phase: 'unknown', rev: item.rev + 1 };
        }
        return item;
    }

    // An intent still in storage at the next serialized operation means a
    // crash or failed post-dispatch storage write. Never replay either case.
    const restore = (item, now) => tick(item, now, true);
    return { ready, authorize, sent, receipt, matches, snapshot, unchanged, tick, restore };
})();
