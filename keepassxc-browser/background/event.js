'use strict';

const kpxcEvent = {};

// A worker starting with several windows can initialize currentTabId from a
// different window. Bind the official chooser to the browser-owned popup and
// its actual active tab. Opening an extension page in a tab is insufficient.
async function chooserTab(sender, id, basic) {
    const popup = chrome.runtime.getURL(basic ? 'popups/popup_httpauth.html' : 'popups/popup_login.html');
    if (sender.tab || !Number.isInteger(id) || id < 1 || sender.url?.split('?')[0] !== popup ||
        sender.origin !== 'chrome-extension://' + chrome.runtime.id) {
        return null;
    }
    try {
        const tab = await chrome.tabs.get(id);
        const [ win, popups ] = await Promise.all([
            chrome.windows.get(tab.windowId), chrome.runtime.getContexts({ contextTypes: [ 'POPUP' ] })
        ]);
        // As in C-006, the browser may focus the action bubble itself. On
        // window switches getLastFocused can also lag a focused window.
        const front = win.focused ? win : await chrome.windows.getLastFocused();
        const live = popups.filter(ctx => ctx.contextType === 'POPUP' && ctx.documentId &&
            ctx.documentUrl?.split('?')[0] === popup &&
            ctx.documentOrigin === sender.origin && ctx.tabId === -1 && ctx.frameId === 0 &&
            (!sender.documentId || ctx.documentId === sender.documentId) &&
            (ctx.windowId === -1 || ctx.windowId === win.id) && (!ctx.incognito || win.incognito));
        return live.length === 1 && tab.id === id && tab.active && tab.windowId === win.id && front.id === win.id &&
            typeof tab.incognito === 'boolean' && tab.incognito === win.incognito ? tab : null;
    } catch (_closed) {
        return null;
    }
}

kpxcEvent.onMessage = async function(request, sender) {
    if (typeof request?.action !== 'string' || sender.id !== chrome.runtime.id) {
        return;
    }
    if (request.action.startsWith('pending_')) {
        return pendingController.message(request, sender);
    }
    // The pre-M1 tab handoff and direct writes cannot authorize M1 operations.
    if (request.action === 'page_get_submitted') {
        return {};
    }
    if (request.action === 'add_credentials' || request.action === 'update_credentials') {
        return CreationError.GENERAL;
    }
    if (Object.hasOwn(kpxcEvent.messageHandlers, request.action)) {
        await backgroundReady;
        if (request.action === 'get_login_list' || request.action === 'fill_http_auth') {
            const fill = request.action === 'fill_http_auth';
            const basic = fill || request.args === true;
            const tab = await chooserTab(sender, request.tabId, basic);
            if (!tab) {
                return fill ? undefined : basic ? { loginList: [] } : [];
            }
            return kpxcEvent.messageHandlers[request.action](tab, fill ? request.args : basic);
        }
        if (!Object.hasOwn(sender, 'tab') || sender?.tab?.id < 1) {
            sender.tab = {};
            sender.tab.id = tabs.currentTabId;
        }

        return await kpxcEvent.messageHandlers[request.action](sender.tab, request.args);
    }
};

kpxcEvent.showStatus = async function(tab, configured, internalPoll, forceShowDefault = false) {
    let keyId = null;
    if (configured && keepass.databaseHash !== ''
        && Object.hasOwn(keepass.keyRing, keepass.databaseHash)) {
        keyId = keepass.keyRing[keepass.databaseHash].id;
    }

    if (!internalPoll || forceShowDefault) {
        browserAction.showDefault(tab);
    }

    const currentTab = tabs.getTabFromId(tab.id);
    const errorMessage = currentTab?.errorMessage ?? undefined;
    const usernameFieldDetected = currentTab?.usernameFieldDetected ?? false;
    const iframeDetected = currentTab?.iframeDetected ?? false;

    return {
        associated: keepass.isAssociated(),

        configured: configured,
        databaseClosed: keepass.isDatabaseClosed,
        encryptionKeyUnrecognized: keepass.isEncryptionKeyUnrecognized,
        error: errorMessage,
        iframeDetected: iframeDetected,
        identifier: keyId,
        keePassXCAvailable: keepass.isKeePassXCAvailable,
        showGettingStartedGuideAlert: page.settings.showGettingStartedGuideAlert,
        showTroubleshootingGuideAlert: page.settings.showTroubleshootingGuideAlert,
        usernameFieldDetected: usernameFieldDetected
    };
};

kpxcEvent.onLoadSettings = async function() {
    return await page.initSettings().catch((err) => {
        logError('onLoadSettings error: ' + err);
        return Promise.reject();
    });
};

kpxcEvent.onLoadKeyRing = async function() {
    const item = await browser.storage.local.get({ 'keyRing': {} }).catch((err) => {
        logError('kpxcEvent.onLoadKeyRing error: ' + err);
        return Promise.reject();
    });

    keepass.keyRing = item.keyRing;
    if (keepass.isAssociated() && !keepass.keyRing[keepass.associated.hash]) {
        keepass.associated = {
            value: false,
            hash: null
        };
    }

    return item.keyRing;
};

kpxcEvent.onSaveSettings = async function(tab, settings) {
    browser.storage.local.set({ 'settings': settings });
    kpxcEvent.onLoadSettings(tab);
};

kpxcEvent.onGetStatus = async function(tab, args = []) {
    // When internalPoll is true the event is triggered from content script in intervals -> don't poll KeePassXC
    try {
        const [ internalPoll = false, triggerUnlock = false, forceShowDefault ] = args;
        if (!internalPoll) {
            const response = await keepass.testAssociation(tab, [ true, triggerUnlock ]);
            if (!response) {
                return kpxcEvent.showStatus(tab, false);
            }
        }

        const configured = await keepass.isConfigured();
        return kpxcEvent.showStatus(tab, configured, internalPoll, forceShowDefault);
    } catch (err) {
        logError('No status shown: ' + err);
        return Promise.reject();
    }
};

kpxcEvent.onReconnect = async function(tab) {
    const configured = await keepass.reconnect(tab);
    if (configured) {
        browser.tabs.sendMessage(tab?.id, {
            action: 'redetect_fields'
        }).catch((err) => {
            logError(err);
            return;
        });
    }

    return kpxcEvent.showStatus(tab, configured);
};

kpxcEvent.lockDatabase = async function(tab) {
    try {
        await keepass.lockDatabase(tab);
        return kpxcEvent.showStatus(tab, false);
    } catch (err) {
        logError('kpxcEvent.lockDatabase error: ' + err);
        return false;
    }
};

kpxcEvent.onGetTabInformation = async function(tab) {
    const id = tab?.id || tabs.currentTabId;
    return tabs.getTabFromId(id);
};

kpxcEvent.onGetConnectedDatabase = async function() {
    return Promise.resolve({
        count: Object.keys(keepass.keyRing).length,
        identifier: (keepass.keyRing[keepass.associated.hash]) ? keepass.keyRing[keepass.associated.hash].id : null
    });
};

kpxcEvent.onGetKeePassXCVersions = async function(tab) {
    if (keepass.currentKeePassXC === '') {
        await keepass.getDatabaseHash(tab);
        return { 'current': keepass.currentKeePassXC, 'latest': keepass.latestKeePassXC.version };
    }

    return { 'current': keepass.currentKeePassXC, 'latest': keepass.latestKeePassXC.version };
};

kpxcEvent.onCheckUpdateKeePassXC = async function() {
    await keepass.checkForNewKeePassXCVersion();
    return { current: keepass.currentKeePassXC, latest: keepass.latestKeePassXC.version };
};

kpxcEvent.onUpdateAvailableKeePassXC = async function() {
    return (Number(page.settings.checkUpdateKeePassXC) !== CHECK_UPDATE_NEVER) ? await keepass.keePassXCUpdateAvailable() : false;
};

kpxcEvent.onRemoveCredentialsFromTabInformation = async function(tab) {
    const id = tab?.id || tabs.currentTabId;
    page.clearCredentials(id);
    await credentials.clearSubmittedCredentials(id);
};

kpxcEvent.onLoginPopup = async function(tab, logins) {
    const popupData = {
        iconType: 'normal',
        popup: 'popup_login'
    };

    if (tab?.id) {
        tabs.updateTabValues(tab?.id, { loginList: logins });
        await browserAction.show(tab, popupData);
    }
};

kpxcEvent.initHttpAuth = async function() {
    httpAuth.init();
};

kpxcEvent.onHTTPAuthPopup = async function(tab, data) {
    const popupData = {
        iconType: 'normal',
        popup: 'popup_httpauth'
    };

    tabs.updateTabValues(tab?.id, { basicAuthLogins: data });
    await browserAction.show(tab, popupData);
};

kpxcEvent.onUsernameFieldDetected = async function(tab, detected) {
    tabs.updateTabValues(tab?.id, { usernameFieldDetected: detected });
};

kpxcEvent.onIframeDetected = async function(tab, detected) {
    tabs.updateTabValues(tab?.id, { iframeDetected: detected });
};

kpxcEvent.passwordGetFilled = async function() {
    return page.passwordFilled;
};

kpxcEvent.passwordSetFilled = async function(tab, state) {
    page.passwordFilled = state;
};

kpxcEvent.getColorTheme = async function(tab) {
    return page.settings.colorTheme;
};

kpxcEvent.pageGetRedirectCount = async function(tab) {
    return await credentials.getRedirectCount(tab?.id);
};

kpxcEvent.pageClearLogins = async function(tab, alreadyCalled) {
    if (!alreadyCalled && tab?.id) {
        page.clearLogins(tab.id);
    }
};

kpxcEvent.compareMultipleVersions = async function(tab, args = []) {
    return keepass.compareMultipleVersions(args[0], args[1]);
};

kpxcEvent.getIsKeePassXCAvailable = async function() {
    return keepass.isKeePassXCAvailable;
};

kpxcEvent.hideGettingStartedGuideAlert = async function(tab) {
    const settings = await kpxcEvent.onLoadSettings();
    settings.showGettingStartedGuideAlert = false;

    await kpxcEvent.onSaveSettings(tab, settings);
};

kpxcEvent.hideTroubleshootingGuideAlert = async function(tab) {
    const settings = await kpxcEvent.onLoadSettings();
    settings.showTroubleshootingGuideAlert = false;

    await kpxcEvent.onSaveSettings(tab, settings);
};

// Bounce message back to all frames
kpxcEvent.sendBackToTabs = async function(tab, args = []) {
    if (tab?.id) {
        await browser.tabs.sendMessage(tab.id, { action: 'frame_message', args: args });
    }
};

kpxcEvent.getFeaturesList = async function() {
    return keepass.featuresList;
};

// All methods named in this object have to be declared BEFORE this!
kpxcEvent.messageHandlers = {
    'associate': keepass.associate,
    'banner_get_position': page.getBannerPosition,
    'banner_set_position': page.setBannerPosition,
    'check_database_hash': keepass.checkDatabaseHash,
    'check_update_keepassxc': kpxcEvent.onCheckUpdateKeePassXC,
    'create_new_group': keepass.createNewGroup,
    'enable_automatic_reconnect': keepass.enableAutomaticReconnect,
    'disable_automatic_reconnect': keepass.disableAutomaticReconnect,
    'fill_http_auth': page.fillHttpAuth,
    'frame_message': kpxcEvent.sendBackToTabs,
    'generate_password': keepass.generatePassword,
    'get_color_theme': kpxcEvent.getColorTheme,
    'get_connected_database': kpxcEvent.onGetConnectedDatabase,
    'get_database_hash': keepass.getDatabaseHash,
    'get_database_groups': keepass.getDatabaseGroups,
    'get_error_message': keepass.getErrorMessage,
    'get_features_list': kpxcEvent.getFeaturesList,
    'get_keepassxc_versions': kpxcEvent.onGetKeePassXCVersions,
    'get_login_list': page.getLoginList,
    'get_status': kpxcEvent.onGetStatus,
    'get_tab_information': kpxcEvent.onGetTabInformation,
    'get_totp': keepass.getTotp,
    'hide_getting_started_guide_alert': kpxcEvent.hideGettingStartedGuideAlert,
    'hide_troubleshooting_guide_alert': kpxcEvent.hideTroubleshootingGuideAlert,
    'iframe_detected': kpxcEvent.onIframeDetected,
    'init_http_auth': kpxcEvent.initHttpAuth,
    'is_connected': kpxcEvent.getIsKeePassXCAvailable,
    'is_firefox': () => Boolean(page.isFirefox),
    'is_iframe_allowed': page.isIframeAllowed,
    'is_site_ignored': page.isSiteIgnored,
    'load_keyring': kpxcEvent.onLoadKeyRing,
    'load_settings': kpxcEvent.onLoadSettings,
    'lock_database': kpxcEvent.lockDatabase,
    'page_clear_logins': kpxcEvent.pageClearLogins,
    'page_clear_submitted': credentials.clearSubmittedCredentials,
    'page_get_autosubmit_performed': page.getAutoSubmitPerformed,
    'page_get_login_id': page.getLoginId,
    'page_get_manual_fill': page.getManualFill,
    'page_get_redirect_count': kpxcEvent.pageGetRedirectCount,
    'page_set_allow_iframes': page.setAllowIframes,
    'page_set_autosubmit_performed': page.setAutoSubmitPerformed,
    'page_set_login_id': page.setLoginId,
    'page_set_manual_fill': page.setManualFill,
    'passkeys_get': keepass.passkeysGet,
    'passkeys_register': keepass.passkeysRegister,
    'password_get_filled': kpxcEvent.passwordGetFilled,
    'password_set_filled': kpxcEvent.passwordSetFilled,
    'popup_login': kpxcEvent.onLoginPopup,
    'reconnect': kpxcEvent.onReconnect,
    'remove_credentials_from_tab_information': kpxcEvent.onRemoveCredentialsFromTabInformation,
    'request_autotype': keepass.requestAutotype,
    'reset_all_settings': page.resetAllSettings,
    'retrieve_credentials': page.retrieveCredentials,
    'show_default_browseraction': browserAction.showDefault,
    'username_field_detected': kpxcEvent.onUsernameFieldDetected,
    'save_settings': kpxcEvent.onSaveSettings,
    'update_available_keepassxc': kpxcEvent.onUpdateAvailableKeePassXC,
    'update_context_menu': page.updateContextMenu,
    'update_popup': page.updatePopup
};
