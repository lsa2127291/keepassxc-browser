'use strict';

// C-004. Only the background sees these short-lived read results. Never put
// a proof (in particular its entries) into session storage or a UI message.
const pendingHost = (() => {
    const subscribers = new Set();
    let epoch = crypto.randomUUID();
    let binding;

    keepassClient.invalidatePending = () => {
        epoch = crypto.randomUUID();
        binding = undefined;
        for (const notify of subscribers) {
            notify();
        }
    };

    function onChange(notify) {
        subscribers.add(notify);
        return () => subscribers.delete(notify);
    }

    const connected = () => page.settings?.connectionMethod === ConnectionMethod.NATIVE_MESSAGING &&
        keepassClient.nativePort && !keepassClient.needsNewPort() && keepass.isConnected && keepass.isKeePassXCAvailable &&
        keepass.clientID && keepass.serverPublicKey;

    // The key ring counts associations, not open files. Even a single
    // association cannot guarantee the destination of the desktop picker.
    const multiple = () => Object.keys(keepass.keyRing).length > 1;
    const placeholder = value => containsPlaceholder(value) || /\{ref:/i.test(value);

    function exactURL(url, origin) {
        const parsed = new URL(url);
        return /^https?:$/.test(parsed.protocol) && !parsed.username && !parsed.password && parsed.origin === origin;
    }

    function isCurrent(proof) {
        return Boolean(binding && connected() && !keepassClient.awaitingLock() && proof?.status === 'ready' && proof.epoch === epoch &&
            binding.port === keepassClient.nativePort && binding.clientID === keepass.clientID &&
            !keepass.isDatabaseClosed && keepass.databaseHash === proof.hash && binding.hash === proof.hash &&
            binding.name === proof.name && proof.multiple === multiple() &&
            keepass.keyRing[proof.hash]?.id === proof.name &&
            keepass.keyRing[proof.hash]?.key === binding.key);
    }

    function blocked(status) {
        if (status === 'locked' && !keepass.isDatabaseClosed) {
            keepass.isDatabaseClosed = true;
            keepass.databaseHash = '';
            keepass.associated = { value: false, hash: null };
            page.clearAllLogins();
        }
        if (binding) {
            keepassClient.invalidatePending();
        }
        return { status };
    }

    const offline = () => keepassClient.nativeDenied ? 'denied' : 'disconnected';

    function errorStatus(code, action) {
        if (code === kpErrors.DATABASE_NOT_OPENED) {
            return 'locked';
        }
        if (code === kpErrors.TIMEOUT_OR_NOT_CONNECTED) {
            return offline();
        }
        if ([ kpErrors.ASSOCIATION_FAILED, kpErrors.ENCRYPTION_KEY_UNRECOGNIZED, kpErrors.NO_SAVED_DATABASES_FOUND ].includes(code)) {
            return 'unpaired';
        }
        if ([ kpErrors.ACTION_CANCELLED_OR_DENIED, kpErrors.ACCESS_TO_ALL_ENTRIES_DENIED ].includes(code)) {
            return 'denied';
        }
        if (action === kpActions.GET_LOGINS && code === kpErrors.NO_LOGINS_FOUND) {
            return 'no-visible';
        }
        return 'uncertain';
    }

    function request(data, unlock = false) {
        const nonce = keepassClient.getNonce();
        const encrypted = keepassClient.encrypt(data, nonce);
        if (!encrypted) {
            throw new Error('Native request unavailable');
        }
        return keepassClient.buildRequest(data.action, encrypted, nonce, keepass.clientID, unlock);
    }

    // Verify both nonces before changing any shared association state.
    function verified(response, action, nonce) {
        if (response?.action !== action || response.nonce !== nonce || response.errorCode || !response.message) {
            return null;
        }
        const raw = keepassClient.decrypt(response.message, nonce);
        if (!raw) {
            return null;
        }
        const reply = JSON.parse(nacl.util.encodeUTF8(raw));
        return reply?.nonce === nonce && reply.success === 'true' && !reply.errorCode ? reply : null;
    }

    async function read(data, unlock = false) {
        const sequence = epoch;
        const message = request(data, unlock);
        const timeout = data.action === kpActions.GET_LOGINS ? 30000 : 5000;
        const response = await keepassClient.sendNativeMessage(message, true, timeout);
        if (!connected()) {
            return { status: offline() };
        }
        if (sequence !== epoch || response?.action !== data.action) {
            return { status: 'uncertain' };
        }
        if (!response.nonce && response.error && !response.message) {
            // The client serializes these actions. A timeout invalidates this
            // channel before the next request can accept an untagged error.
            return { status: errorStatus(Number(response.errorCode), data.action) };
        }
        const reply = verified(response, data.action, keepassClient.incrementedNonce(message.nonce));
        return reply && !reply.error ? { reply } : { status: 'uncertain' };
    }

    async function status({ reconnect = false, unlock = false } = {}) {
        try {
            if (page.settings?.connectionMethod !== ConnectionMethod.NATIVE_MESSAGING) {
                return blocked('disconnected');
            }
            await keepass.keyRingReady;
            if (keepassClient.refreshingDatabase) {
                await keepassClient.refreshingDatabase;
            } else if (keepass.reconnecting) {
                await keepass.reconnecting;
            } else if ((reconnect || unlock) && !connected()) {
                await keepass.reconnect();
            }
            if (!connected()) {
                return blocked(offline());
            }
            // A popup refresh must not queue a second prompt or make a site
            // lookup wait behind an in-progress interactive unlock.
            if (keepassClient.awaitingLock() || keepassClient.awaitingUnlock()) {
                return { status: 'locked' };
            }

            let sequence = epoch;
            const database = await read({ action: kpActions.GET_DATABASE_HASH }, unlock);
            if (sequence !== epoch) {
                return { status: connected() ? 'uncertain' : offline() };
            }
            if (!database.reply) {
                return blocked(database.status);
            }
            const { hash } = database.reply;
            if (typeof hash !== 'string' || !hash) {
                return blocked('uncertain');
            }
            const { id, key } = keepass.keyRing[hash] || {};
            // A missed desktop broadcast must not pin the previous cache.
            // Revoke old grants now. Adopt the new identity only after a
            // second authenticated response for this exact association.
            const changed = keepass.databaseHash !== hash || keepass.isDatabaseClosed;
            if ((changed && keepass.databaseHash) || (binding &&
                (changed || binding.hash !== hash || binding.name !== id || binding.key !== key))) {
                keepass.databaseHash = '';
                keepass.isDatabaseClosed = true;
                keepass.associated = { value: false, hash: null };
                page.clearAllLogins();
                keepassClient.invalidatePending();
                sequence = epoch;
            }
            if (!id || !key) {
                return blocked('unpaired');
            }
            const pair = await read({ action: kpActions.TEST_ASSOCIATE, id, key });
            if (sequence !== epoch) {
                return { status: connected() ? 'uncertain' : offline() };
            }
            if (!pair.reply) {
                return blocked(pair.status);
            }
            if (pair.reply.hash !== hash || pair.reply.id !== id ||
                keepass.keyRing[hash]?.id !== id || keepass.keyRing[hash]?.key !== key ||
                (keepass.databaseHash && keepass.databaseHash !== hash)) {
                return blocked('uncertain');
            }
            keepass.databaseHash = hash;
            keepass.isDatabaseClosed = false;
            keepass.associated = { value: true, hash };
            keepass.isEncryptionKeyUnrecognized = false;
            if (changed) {
                keepass.updatePopup();
                keepass.updateDatabaseHashToContent();
            }
            binding = { port: keepassClient.nativePort, clientID: keepass.clientID, hash, name: id, key };
            const proof = { status: 'ready', hash, name: id, epoch, multiple: multiple() };
            return isCurrent(proof) ? proof : blocked('uncertain');
        } catch (_err) {
            return blocked(connected() ? 'uncertain' : offline());
        }
    }

    function classify(proof, origin, lookup) {
        if (lookup.status === 'no-visible') {
            // Error 15 can also mean a filtered entry. It is not proof of
            // absence. A new entry still requires explicit manual confirmation.
            return { ...proof, origin, entries: [], visible: false, needsCheck: false };
        }
        const { reply } = lookup;
        if (reply.hash !== proof.hash || reply.id !== proof.name || !Array.isArray(reply.entries) ||
            Number(reply.count) !== reply.entries.length) {
            return { status: 'uncertain' };
        }
        if (reply.entries.length === 0) {
            // 2.8.0 may return a successful empty array after access is denied.
            return { status: 'denied' };
        }

        let needsCheck = false;
        const entries = [];
        const seen = new Set();
        const details = [];
        for (const entry of reply.entries) {
            const { login, password, uuid, url, hash, reference } = entry;
            if (typeof login !== 'string' || typeof password !== 'string' || typeof uuid !== 'string' ||
                !/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(uuid) ||
                !/[1-9a-f]/i.test(uuid) || seen.has(uuid.toLowerCase().replaceAll('-', '')) ||
                placeholder(login) || placeholder(password) ||
                (entry.origin !== undefined && entry.origin !== origin) ||
                (entry.databaseHash !== undefined && entry.databaseHash !== proof.hash) ||
                (hash !== undefined && hash !== proof.hash) || (url !== undefined && !exactURL(url, origin)) ||
                (reference !== undefined && reference !== false) || entry.expired === 'true' || entry.expired === true ||
                (entry.isReference !== undefined && entry.isReference !== false) || entry.hasReferences ||
                entry.passwordReference || entry.usernameReference || entry.readOnly === true || entry.writable === false) {
                return { status: 'uncertain' };
            }
            // BrowserService::prepareEntry in 2.8.0 resolves placeholders and
            // omits the entry's URL, database and reference flag. Do not turn
            // a broad site match into proof of an exact, non-reference entry.
            const incomplete = !url || !hash || reference !== false;
            needsCheck ||= incomplete;
            seen.add(uuid.toLowerCase().replaceAll('-', ''));
            // Compare the complete visible target, including a path or revision
            // change. Neither the raw URL nor any old secret goes into a grant.
            const version = nacl.util.encodeBase64(nacl.hash(nacl.util.decodeUTF8(JSON.stringify([
                epoch, uuid, login, password, url, hash, reference, entry.name, entry.group,
                entry.title, entry.version, entry.revision, entry.modified, entry.lastModified, entry.expired
            ]))));
            details.push({ uuid, version, incomplete,
                name: typeof entry.name === 'string' ? entry.name : '',
                group: typeof entry.group === 'string' ? entry.group : '' });
            entries.push({ username: login, password, uuid });
        }
        return { ...proof, origin, entries, details, visible: true, needsCheck };
    }

    async function query(origin) {
        try {
            if (!/^https?:\/\//.test(origin) || new URL(origin).origin !== origin) {
                return { status: 'uncertain' };
            }
            const proof = await status();
            if (!isCurrent(proof)) {
                return proof.status === 'ready' ? { status: 'uncertain' } : proof;
            }
            const id = proof.name;
            const lookup = await read({
                action: kpActions.GET_LOGINS, id, url: origin, submitUrl: origin,
                keys: [ { id, key: binding.key } ]
            });
            if (lookup.status && lookup.status !== 'no-visible') {
                return [ 'locked', 'disconnected', 'unpaired' ].includes(lookup.status) ?
                    blocked(lookup.status) : { status: lookup.status };
            }
            // A desktop prompt may have been open for some time. Revalidate
            // the active association even after an unencrypted no-result reply.
            const current = await status();
            if (current.status !== 'ready') {
                return current;
            }
            return isCurrent(proof) ? classify(proof, origin, lookup) : { status: 'uncertain' };
        } catch (_err) {
            return { status: connected() ? 'uncertain' : offline() };
        }
    }

    function receipt(response, nonce, hash, name, sequence) {
        if (sequence === epoch) {
            const reply = verified(response, kpActions.SET_LOGIN, nonce);
            if (reply && reply.hash === hash && (reply.id === undefined || reply.id === name)) {
                if (reply.error === 'success') {
                    return 'success';
                }
                if (reply.error === 'error') {
                    return 'failed';
                }
            }
        }
        return 'unknown';
    }

    // No await or Web Lock between caller's authorization and postMessage.
    // An exception means no handoff. Once handed off, any ambiguity is unknown.
    function send(proof, item, uuid = null, valid = () => true, review = {}) {
        const selected = proof?.entries?.filter(entry => entry.uuid === uuid);
        const detail = proof?.details?.find(entry => entry.uuid === uuid);
        if (!isCurrent(proof) || proof.origin !== item.origin || !Array.isArray(proof.entries) ||
            placeholder(item.username) || placeholder(item.password) ||
            (item.hash && item.hash !== proof.hash) || (item.phase && (item.phase !== 'intent' || item.uuid !== uuid)) ||
            (item.phase && proof.multiple && review.databaseChecked !== true) ||
            (uuid === null && proof.needsCheck && review.desktopChecked !== true) ||
            (uuid !== null && (!uuid || item.phase !== 'intent' || selected.length !== 1 ||
                selected[0].username !== item.username || selected[0].password === item.password ||
                !detail?.version || detail.version !== review.version ||
                (detail.incomplete && review.desktopChecked !== true)))) {
            throw new Error('Invalid native target');
        }
        const message = request({
            action: kpActions.SET_LOGIN, id: proof.name, login: item.username, password: item.password,
            url: item.origin, submitUrl: item.origin, ...(uuid ? { uuid } : {})
        });
        const nonce = keepassClient.incrementedNonce(message.nonce);
        const { hash, name, epoch: sequence } = proof;
        const result = keepassClient.postNow(message, 30000, () => valid() && isCurrent(proof) &&
            (item.expiresAt === undefined || Date.now() < item.expiresAt));
        return result.then(response => receipt(response, nonce, hash, name, sequence)).catch(() => 'unknown');
    }

    return { status, query, isCurrent, send, onChange };
})();
