'use strict';

const contextMenuItems = [
    { title: tr('contextMenuFillUsernameAndPassword'), action: 'fill_username_password' },
    { title: tr('contextMenuFillPassword'), action: 'fill_password' },
    { title: tr('contextMenuFillTOTP'), action: 'fill_totp' },
    { title: tr('contextMenuFillAttribute'), id: 'fill_attribute', visible: false },
    { title: tr('contextMenuShowPasswordGenerator'), action: 'show_password_generator' },
    { title: tr('contextMenuSaveCredentials'), action: 'save_credentials' },
    { title: tr('contextMenuRequestGlobalAutoType'), action: 'request_autotype' }
];

const initListeners = function() {
    /**
     * Detects page redirects and increases the count. Count is reset after a normal navigation event.
     * Form submit is counted as one.
     * @param {object} details
     */
    browser.webNavigation.onCommitted.addListener(async (details) => {
        if (details.transitionQualifiers?.[0] === 'client_redirect' || details.transitionType === 'form_submit') {
            await credentials.incrementRedirectCount(details.tabId);
            return;
        }

        // Clear credentials on reload so a new retrieval can be made
        if (details.transitionType === 'reload') {
            page.clearLogins(details.tabId);
        }

        await credentials.clearRedirectCount(details.tabId);
    });


    // Listen for keyboard shortcuts specified by user
    browser.commands.onCommand.addListener(async (command, sourceTab) => {
        if (command === 'save_credentials') {
            // Chrome supplies the tab in which the shortcut was pressed.
            // Only the focused leaf document may use its active input.
            if (sourceTab?.id > 0) {
                await browser.tabs.sendMessage(sourceTab.id, {
                    action: command, args: { source: 'shortcut' }
                }).catch(() => {});
            }
            return;
        }
        if (contextMenuItems.some(e => e.action === command)
            || command === 'redetect_fields'
            || command === 'choose_credential_fields'
            || command === 'retrieve_credentials_forced'
            || command === 'reopen_database'
            || command === 'lock_database'
            || command === 'reload_extension') {
            const tab = await getCurrentTab();
            if (tab?.id) {
                browser.tabs.sendMessage(tab.id, { action: command });
            }
        }
    });

    browser.contextMenus.onClicked.addListener(async (item, tab) => {
        if (!tab?.id) {
            return;
        }

        if (item?.menuItemId === 'save_credentials') {
            // Never broadcast a context-menu selection to other frames.
            const frameId = item.frameId ?? (item.frameUrl ? undefined : 0);
            if (item.editable && Number.isInteger(frameId) && frameId >= 0) {
                await browser.tabs.sendMessage(tab.id, {
                    action: 'save_credentials', args: { source: 'contextmenu' }
                }, { frameId }).catch(() => {});
            }
            return;
        }

        if (item?.menuItemId?.startsWith('fill_attribute')) {
            const menuItem = page.attributeMenuItems.find(i => i?.action === item?.menuItemId);
            if (menuItem) {
                browser.tabs.sendMessage(tab.id, {
                    action: 'fill_attribute',
                    args: menuItem?.args
                }, {
                    frameId: item.frameId
                }).catch((err) => {
                    logError(err);
                });
            }

            return;
        }

        browser.tabs.sendMessage(tab.id, {
            action: item.menuItemId
        }, {
            frameId: item.frameId
        }).catch((err) => {
            logError(err);
        });
    });

    // Chrome can report "install" again on a command-line load of the same
    // unpacked version. Snapshot presence before initSettings writes defaults.
    // Reopening onboarding would take the active tab away from a restored site
    // and prevent the official active-tab-only fill and database broadcasts.
    const fresh = chrome.storage?.local?.getBytesInUse('settings').then(bytes => bytes === 0, () => false);
    browser.runtime.onInstalled.addListener(async (details) => {
        if (details?.reason === 'install' && await fresh) {
            browser.tabs.create({
                url: 'options/getting_started.html',
            });
        }
    });
};

const initContextMenuItems = async function() {
    page.menuContexts = [ 'editable' ];
    if (page.isFirefox) {
        page.menuContexts.push('password');
    }

    // Create context menu items
    await browser.contextMenus.removeAll();
    for (const item of contextMenuItems) {
        try {
            await browser.contextMenus.create({
                title: item.title,
                contexts: page.menuContexts,
                visible: item.visible,
                id: item.id || item.action
            });
        } catch (e) {
            logError(e);
        }
    }
};

// MV3 dispatches cold-start events before asynchronous initialization finishes.
browser.runtime.onMessage.addListener(kpxcEvent.onMessage);
initListeners();
tabs.initListeners();
const backgroundReady = (async () => {
    await keepass.keyRingReady;
    await keepass.migrateKeyRing();
    await page.initBrowser();
    await page.initSettings();
    await page.initSitePreferences();
    await tabs.initOpenedTabs();
})();
pendingController.start(backgroundReady);

(async () => {
    try {
        await backgroundReady;
        await initContextMenuItems();
        await httpAuth.init();
        await keepass.reconnect(null, 5000); // 5 second timeout for the first connect
        await keepass.enableAutomaticReconnect();
        await keepass.updateDatabase();
    } catch (e) {
        logError(`init.js failed: ${e}`);
    }
})();
