'use strict';

const keepassClient = {};
keepassClient.keySize = 24;
keepassClient.messageTimeout = 500; // Milliseconds
keepassClient.nativeHostName = 'org.keepassxc.registration_m1';
keepassClient.nativeDenied = false;
keepassClient.nativePort = null;
keepassClient.webSocket = null;
keepassClient.webSocketHeartBeat = -1;

const WEBSOCKET_PORT = 7580;

const kpErrors = {
    UNKNOWN_ERROR: 0,
    DATABASE_NOT_OPENED: 1,
    DATABASE_HASH_NOT_RECEIVED: 2,
    CLIENT_PUBLIC_KEY_NOT_RECEIVED: 3,
    CANNOT_DECRYPT_MESSAGE: 4,
    TIMEOUT_OR_NOT_CONNECTED: 5,
    ACTION_CANCELLED_OR_DENIED: 6,
    PUBLIC_KEY_NOT_FOUND: 7,
    ASSOCIATION_FAILED: 8,
    KEY_CHANGE_FAILED: 9,
    ENCRYPTION_KEY_UNRECOGNIZED: 10,
    NO_SAVED_DATABASES_FOUND: 11,
    INCORRECT_ACTION: 12,
    EMPTY_MESSAGE_RECEIVED: 13,
    NO_URL_PROVIDED: 14,
    NO_LOGINS_FOUND: 15,
    NO_GROUPS_FOUND: 16,
    CANNOT_CREATE_NEW_GROUP: 17,
    NO_VALID_UUID_PROVIDED: 18,
    ACCESS_TO_ALL_ENTRIES_DENIED: 19,
    PASSKEYS_ATTESTATION_NOT_SUPPORTED: 20,
    PASSKEYS_CREDENTIAL_IS_EXCLUDED: 21,
    PASSKEYS_REQUEST_CANCELED: 22,
    PASSKEYS_INVALID_USER_VERIFICATION: 23,
    PASSKEYS_EMPTY_PUBLIC_KEY: 24,
    PASSKEYS_INVALID_URL_PROVIDED: 25,
    PASSKEYS_ORIGIN_NOT_ALLOWED: 26,
    PASSKEYS_DOMAIN_IS_NOT_VALID: 27,
    PASSKEYS_DOMAIN_RPID_MISMATCH: 28,
    PASSKEYS_NO_SUPPORTED_ALGORITHMS: 29,
    PASSKEYS_WAIT_FOR_LIFETIMER: 30,
    PASSKEYS_UNKNOWN_ERROR: 31,
    PASSKEYS_INVALID_CHALLENGE: 32,
    PASSKEYS_INVALID_USER_ID: 33,
    CANNOT_USE_REFERENCES: 34,
    PASSKEYS_EVAL_BY_CREDENTIAL_NOT_SUPPORTED: 35,
    PASSKEYS_EVAL_BY_CREDENTIAL_NOT_EMPTY: 36,
    PASSKEYS_EVAL_BY_CREDENTIAL_NOT_FOUND: 37,

    errorMessages: {
        0: { msg: tr('errorMessageUnknown') },
        1: { msg: tr('errorMessageDatabaseNotOpened') },
        2: { msg: tr('errorMessageDatabaseHash') },
        3: { msg: tr('errorMessageClientPublicKey') },
        4: { msg: tr('errorMessageDecrypt') },
        5: { msg: tr('errorMessageTimeout') },
        6: { msg: tr('errorMessageCanceled') },
        7: { msg: tr('errorMessageEncrypt') },
        8: { msg: tr('errorMessageAssociate') },
        9: { msg: tr('errorMessageKeyExchange') },
        10: { msg: tr('errorMessageEncryptionKey') },
        11: { msg: tr('errorMessageSavedDatabases') },
        12: { msg: tr('errorMessageIncorrectAction') },
        13: { msg: tr('errorMessageEmptyMessage') },
        14: { msg: tr('errorMessageNoURL') },
        15: { msg: tr('errorMessageNoLogins') },
        16: { msg: tr('errorMessageNoGroupsFound') },
        17: { msg: tr('errorMessageCannotCreateNewGroup') },
        18: { msg: tr('errorMessageNoValidUuidProvided') },
        19: { msg: tr('errorMessageAccessToAllEntriesDenied') },
        20: { msg: tr('errorMessagePasskeysAttestationNotSupported') },
        21: { msg: tr('errorMessagePasskeysCredentialIsExcluded') },
        22: { msg: tr('errorMessagePasskeysRequestCanceled') },
        23: { msg: tr('errorMessagePasskeysInvalidUserVerification') },
        24: { msg: tr('errorMessagePasskeysEmptyPublicKey') },
        25: { msg: tr('errorMessagePasskeysInvalidUrlProvided') },
        26: { msg: tr('errorMessagePasskeysOriginNotAllowed') },
        27: { msg: tr('errorMessagePasskeysDomainNotValid') },
        28: { msg: tr('errorMessagePasskeysDomainRpIdMismatch') },
        29: { msg: tr('errorMessagePasskeysNoSupportedAlgorithms') },
        30: { msg: tr('errorMessagePasskeysWaitforLifeTimer') },
        31: { msg: tr('errorMessagePasskeysUnknownError') },
        32: { msg: tr('errorMessagePasskeysInvalidChallenge') },
        33: { msg: tr('errorMessagePasskeysInvalidUserId') },
        34: { msg: tr('errorMessageCannotUseReferences') },
        35: { msg: tr('errorMessagePasskeysEvalByCredentialNotSupported') },
        36: { msg: tr('errorMessagePasskeysEvalByCredentialNotEmpty') },
        37: { msg: tr('errorMessagePasskeysEvalByCredentialNotFound') }
    },

    getError(errorCode) {
        return this.errorMessages[errorCode].msg;
    }
};

// KeePassXC 2.8.0 error replies carry an action but no nonce. Serialize
// reads of the same kind on this port (including normal fill requests).
// Writes never queue here: the caller checks its grant just before posting.
const messageBuffer = new Map();
const readQueue = new Map();
const timedOutReads = new Set();
keepassClient.needsNewPort = () => timedOutReads.size > 0;
keepassClient.awaitingUnlock = () => Array.from(messageBuffer.values()).some(message => message.unlocking);
keepassClient.awaitingLock = () => Array.from(messageBuffer.values()).some(message => message.action === kpActions.LOCK_DATABASE);
const serialRead = action => [ kpActions.GET_DATABASE_HASH, kpActions.TEST_ASSOCIATE, kpActions.GET_LOGINS ].includes(action);
const connection = () => page?.settings?.connectionMethod === ConnectionMethod.WEBSOCKET ?
    keepassClient.webSocket : keepassClient.nativePort;

function unavailable(action) {
    return {
        action, error: kpErrors.getError(kpErrors.TIMEOUT_OR_NOT_CONNECTED),
        errorCode: kpErrors.TIMEOUT_OR_NOT_CONNECTED
    };
}

function cancelOutstanding() {
    for (const message of messageBuffer.values()) {
        message.finish(unavailable(message.action));
    }
    readQueue.clear();
    timedOutReads.clear();
}

// Keep only routing data while waiting for a response. Do not retain the
// request body, post from a Promise reaction, or log late responses.
keepassClient.postNow = function(request, timeout, valid = () => true) {
    const port = connection();
    const { action } = request;
    const nonce = keepassClient.incrementedNonce(request.nonce);
    let resolve;
    const result = new Promise(done => {
        resolve = done;
    });
    let timer;
    const finish = response => {
        clearTimeout(timer);
        messageBuffer.delete(nonce);
        resolve(response);
    };

    if (!port || request.clientID !== keepass.clientID || !valid()) {
        throw new Error('Native request invalidated before dispatch');
    }
    // Only a bounded, explicitly confirmed save can hold up a status read.
    // Its completion signal carries no native reply or credential data.
    const saveDone = action === kpActions.SET_LOGIN && timeout === 30000 ? result.then(() => {}) : null;
    messageBuffer.set(nonce, { action, finish, saveDone,
        unlocking: request.triggerUnlock === 'true' && action === kpActions.GET_DATABASE_HASH });
    try {
        if (port === keepassClient.webSocket) {
            port.send(JSON.stringify(request));
        } else {
            port.postMessage(request);
        }
    } catch (err) {
        messageBuffer.delete(nonce);
        throw err;
    }
    if (timeout && messageBuffer.has(nonce)) {
        const expire = () => {
            // A delayed untagged error could otherwise resolve the next read.
            // Require a fresh connection before reusing the affected action.
            if (serialRead(action)) {
                timedOutReads.add(action);
            }
            if (action !== kpActions.SET_LOGIN) {
                keepass.isKeePassXCAvailable = false;
                keepassClient.invalidatePending?.();
            }
            finish(unavailable(action));
        };
        timer = setTimeout(() => {
            // A modal KeePassXC update can stall the database probe issued by
            // a popup refresh. Give that read one normal response window after
            // the outstanding saves settle. Never extend a write or retry it.
            if (timeout === 5000 && (action === kpActions.GET_DATABASE_HASH || action === kpActions.TEST_ASSOCIATE)) {
                const saves = Array.from(messageBuffer.values(), entry => entry.saveDone).filter(Boolean);
                if (saves.length) {
                    Promise.all(saves).then(() => {
                        // Real port loss (or an intervening reply) already
                        // settled this request. Do not poison a new connection.
                        if (messageBuffer.get(nonce)?.finish === finish) {
                            timer = setTimeout(expire, timeout);
                        }
                    });
                    return;
                }
            }
            expire();
        }, timeout);
    }
    return result;
};

keepassClient.sendNativeMessage = async function(request, enableTimeout = false, timeoutValue) {
    const port = connection();
    const { action } = request;
    let timeout = enableTimeout ? timeoutValue || keepassClient.messageTimeout : 0;
    // A user typing a master password is not a failed transport. Bound both
    // the normal and recovery paths, but allow time for interactive unlock.
    if (action === kpActions.GET_DATABASE_HASH || action === kpActions.TEST_ASSOCIATE) {
        timeout = request.triggerUnlock === 'true' ? 120000 : 5000;
    }
    if (!port) {
        return unavailable(action);
    }

    if (!serialRead(action)) {
        return keepassClient.postNow(request, timeout);
    }

    const dispatch = () => {
        if (port !== connection() || request.clientID !== keepass.clientID || timedOutReads.has(action)) {
            return unavailable(action);
        }
        return keepassClient.postNow(request, timeout);
    };
    const previous = readQueue.get(action);
    const result = previous ? previous.then(dispatch, dispatch) : Promise.resolve(dispatch());
    readQueue.set(action, result);
    try {
        return await result;
    } finally {
        if (readQueue.get(action) === result) {
            readQueue.delete(action);
        }
    }
};

keepassClient.handleNativeMessage = function(response) {
    if (response.nonce) {
        messageBuffer.get(response.nonce)?.finish(response);
    } else if (response.error && response.errorCode) {
        const matches = Array.from(messageBuffer.values()).filter(message => message.action === response.action);
        for (const message of matches) {
            // Never attribute an ambiguous failure to the first writer.
            message.finish(matches.length === 1 ? response : unavailable(message.action));
        }
    }
};

keepassClient.handleResponse = function(response, incrementedNonce, tab) {
    if (response.message && response.nonce) {
        const res = keepassClient.decrypt(response.message, response.nonce);
        if (!res) {
            keepass.handleError(tab, kpErrors.CANNOT_DECRYPT_MESSAGE);
            return undefined;
        }

        const message = nacl.util.encodeUTF8(res);
        const parsed = JSON.parse(message);

        if (keepassClient.verifyResponse(parsed, incrementedNonce)) {
            return parsed;
        }
    } else if (response.error && response.errorCode) {
        keepass.handleError(tab, response.errorCode, response.error);
    }

    return undefined;
};

keepassClient.buildRequest = function(action, encrypted, nonce, clientID, triggerUnlock = false) {
    const request = {
        action: action,
        message: encrypted,
        nonce: nonce,
        clientID: clientID
    };

    if (triggerUnlock) {
        request.triggerUnlock = 'true';
    }

    return request;
};

keepassClient.sendMessage = async function(kpAction, tab, messageData, nonce, enableTimeout = false, triggerUnlock = false) {
    const request = keepassClient.buildRequest(kpAction, keepassClient.encrypt(messageData, nonce), nonce, keepass.clientID, triggerUnlock);
    if (messageData.requestID) {
        request['requestID'] = messageData.requestID;
    }

    const response = await keepassClient.sendNativeMessage(request, enableTimeout);
    const incrementedNonce = keepassClient.incrementedNonce(nonce);

    return keepassClient.handleResponse(response, incrementedNonce, tab);
};

//--------------------------------------------------------------------------
// Utils
//--------------------------------------------------------------------------

keepassClient.getNonce = function() {
    return nacl.util.encodeBase64(nacl.randomBytes(keepassClient.keySize));
};

// Creates a random 8 character string for Request ID
keepassClient.getRequestId = function() {
    return Math.random().toString(16).substring(2, 10);
};

keepassClient.incrementedNonce = function(nonce) {
    const oldNonce = nacl.util.decodeBase64(nonce);
    const newNonce = oldNonce.slice(0);

    // from libsodium/utils.c
    let i = 0;
    let c = 1;
    for (; i < newNonce.length; ++i) {
        c += newNonce[i];
        newNonce[i] = c;
        c >>= 8;
    }

    return nacl.util.encodeBase64(newNonce);
};

keepassClient.getNonces = function() {
    const nonce = keepassClient.getNonce();
    const incrementedNonce = keepassClient.incrementedNonce(nonce);
    return [ nonce, incrementedNonce ];
};

keepassClient.verifyKeyResponse = function(response, key, nonce) {
    if (!response.success || !response.publicKey) {
        keepass.associated.hash = null;
        return false;
    }

    if (!keepassClient.checkNonceLength(response.nonce)) {
        logError('Invalid nonce length.');
        return false;
    }

    const reply = (response.nonce === nonce);
    if (response.publicKey && reply) {
        keepass.serverPublicKey = nacl.util.decodeBase64(response.publicKey);
        return true;
    }

    return reply;
};

keepassClient.verifyResponse = function(response, nonce, id) {
    keepass.associated.value = response.success;
    if (response.success !== 'true') {
        keepass.associated.hash = null;
        return false;
    }

    keepass.associated.hash = keepass.databaseHash;

    if (!keepassClient.checkNonceLength(response.nonce)) {
        return false;
    }

    keepass.associated.value = (response.nonce === nonce);
    if (keepass.associated.value === false) {
        logError('Nonce compare failed');
        return false;
    }

    if (id) {
        keepass.associated.value = (keepass.associated.value && id === response.id);
    }

    keepass.associated.hash = (keepass.associated.value) ? keepass.databaseHash : null;
    return keepass.isAssociated();
};

keepassClient.verifyDatabaseResponse = function(response, nonce) {
    if (response.success !== 'true') {
        keepass.associated.hash = null;
        return false;
    }

    if (!keepassClient.checkNonceLength(response.nonce)) {
        logError('Invalid nonce length.');
        return false;
    }

    if (response.nonce !== nonce) {
        logError('Nonce compare failed.');
        return false;
    }

    keepass.associated.hash = response.hash;
    return response.hash !== '' && response.success === 'true';
};

keepassClient.checkNonceLength = function(nonce) {
    return nacl.util.decodeBase64(nonce).length === nacl.secretbox.nonceLength;
};

keepassClient.encrypt = function(input, nonce) {
    const messageData = nacl.util.decodeUTF8(JSON.stringify(input));
    const messageNonce = nacl.util.decodeBase64(nonce);

    if (keepass.serverPublicKey) {
        const message = nacl.box(messageData, messageNonce, keepass.serverPublicKey, keepass.keyPair.secretKey);
        if (message) {
            return nacl.util.encodeBase64(message);
        }
    }

    return '';
};

keepassClient.decrypt = function(input, nonce) {
    const m = nacl.util.decodeBase64(input);
    const n = nacl.util.decodeBase64(nonce);
    const res = nacl.box.open(m, n, keepass.serverPublicKey, keepass.keyPair.secretKey);
    return res;
};

//--------------------------------------------------------------------------
// Native Messaging related
//--------------------------------------------------------------------------

keepassClient.connectToNative = function() {
    cancelOutstanding();
    keepassClient.nativePort?.disconnect();
    keepassClient.nativePort = null;
    keepassClient.nativeDenied = false;
    keepassClient.invalidatePending?.();
    keepassClient.nativeConnect();
};

keepassClient.nativeConnect = function() {
    console.log(`${EXTENSION_NAME}: Connecting to native messaging host ${keepassClient.nativeHostName}`);
    const port = browser.runtime.connectNative(keepassClient.nativeHostName);
    keepassClient.nativePort = port;
    port.onMessage.addListener(response => {
        if (port === keepassClient.nativePort && port === connection()) {
            keepassClient.onNativeMessage(response);
        }
    });
    port.onDisconnect.addListener(() => {
        const detail = browser.runtime.lastError?.message || '';
        if (port === keepassClient.nativePort) {
            keepassClient.nativeDenied = /forbidden|denied|not allowed|blocked by policy|禁止|拒绝|不允许/i.test(detail);
            onDisconnected();
        }
    });
    keepass.isConnected = true;
    return keepassClient.nativePort;
};

function onDisconnected() {
    cancelOutstanding();
    keepassClient.nativePort = null;
    keepass.isConnected = false;
    keepass.isDatabaseClosed = true;
    keepass.isKeePassXCAvailable = false;
    keepass.associated.value = false;
    keepass.associated.hash = null;
    keepass.databaseHash = '';
    keepassClient.invalidatePending?.();

    page.clearAllLogins();
    keepass.updatePopup('cross');
    keepass.updateDatabaseHashToContent();
    logError(`Failed to connect: ${(browser.runtime.lastError === null ? 'Unknown error' : browser.runtime.lastError?.message)}`);
}

keepassClient.onNativeMessage = function(response) {
    // Handle database lock/unlock status
    if (response.action === kpActions.DATABASE_LOCKED || response.action === kpActions.DATABASE_UNLOCKED) {
        const port = keepassClient.nativePort;
        const rotate = port && response.action === kpActions.DATABASE_UNLOCKED &&
            (keepassClient.needsNewPort() || keepassClient.awaitingUnlock());
        // A broadcast may precede the original interactive reply, or arrive
        // after its timeout. Never reuse an ambiguous action on the same port.
        // Share one refresh with all open panels, never replaying a write.
        const refresh = Promise.resolve(keepass.reconnecting).then(() => {
            if (port === keepassClient.nativePort) {
                return rotate ? keepass.reconnect() : keepass.updateDatabase();
            }
        }).catch(() => false).finally(() => {
            if (keepassClient.refreshingDatabase === refresh) {
                keepassClient.refreshingDatabase = null;
            }
        });
        keepassClient.refreshingDatabase = refresh;
        keepassClient.invalidatePending?.();
        return;
    }

    // Generic response handling
    keepassClient.handleNativeMessage(response);
};

//--------------------------------------------------------------------------
// WebSocket related
//--------------------------------------------------------------------------

keepassClient.sendWebSocketHeartBeat = function() {
    keepassClient.webSocket.send(JSON.stringify({ type: 'ping' }));
};

keepassClient.connectToWebSocket = async function() {
    return new Promise((resolve, reject) => {
        if (keepassClient.webSocket) {
            keepassClient.webSocket.close();
        }
    
        console.log(`${EXTENSION_NAME}: Connecting to WebSocket`);
    
        try {
            const webSocketPort = page?.settings?.webSocketPort || WEBSOCKET_PORT;
            keepassClient.webSocket = new WebSocket(`ws://localhost:${webSocketPort}`);

            keepassClient.webSocket.addEventListener('close', (event) => {
                logError('Close WebSocket:', event);
                onDisconnected();
                clearInterval(keepassClient.webSocketHeartBeat);
                reject();
            });

            keepassClient.webSocket.addEventListener('error', (event) => {
                logError('WebSocket error:', event);
                onDisconnected();
                reject();
            });

            keepassClient.webSocket.addEventListener('message', (event) => {
                if (event.target === connection()) {
                    keepassClient.onNativeMessage(JSON.parse(event?.data));
                }
            });

            keepassClient.webSocket.addEventListener('open', (event) => {
                console.log(`${EXTENSION_NAME}: WebSocket connected`);
                keepass.isConnected = true;
                clearInterval(keepassClient.webSocketHeartBeat);
                keepassClient.webSocketHeartBeat = setInterval(keepassClient.sendWebSocketHeartBeat, 25000);
                resolve();
            });
        } catch (_e) {
            keepassClient.webSocket = null;
            onDisconnected();
        }
    });
};
