'use strict';

// C-002. Read the MessageSender captured at dispatch. Querying the active tab
// (or re-fetching a frame after an await) loses a submission on navigation.
const submissionContext = (() => {
    const modeOf = incognito => incognito ? 'incognito' : 'regular';
    const idPattern = /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;
    function content(sender, settings, manual = false) {
        const { tab, documentId, documentLifecycle, frameId } = sender || {};
        if (sender?.id !== chrome.runtime.id || typeof documentId !== 'string' || !documentId ||
            documentLifecycle !== 'active' || !Number.isInteger(frameId) || frameId < 0 ||
            !Number.isInteger(tab?.id) || tab.id < 1 || !Number.isInteger(tab.windowId) || tab.windowId < 1 ||
            typeof tab.incognito !== 'boolean' || typeof settings?.showLoginNotifications !== 'boolean' ||
            (!settings.showLoginNotifications && manual !== true)) {
            return null;
        }

        try {
            const site = new URL(sender.url);
            const top = new URL(tab.url);
            if (sender.origin !== site.origin || ![ site, top ].every(url => /^https?:$/.test(url.protocol)) ||
                (frameId === 0 && site.origin !== top.origin)) {
                return null;
            }
            const prefs = settings.sitePreferences || [];
            const match = (pref, url) => pref.url === url.href || siteMatch(pref.url, url.href);
            if (prefs.some(pref => (pref.ignore === IGNORE_FULL || (manual !== true && pref.ignore === IGNORE_NORMAL)) &&
                (match(pref, site) || match(pref, top)))) {
                return null;
            }
            if (site.origin !== top.origin && !prefs.some(pref => {
                if (pref.allowIframes !== true || !match(pref, top)) {
                    return false;
                }
                // A wildcard grant on *.example.test must not grant a frame on
                // example.test.attacker.test, even if a substring matches.
                const host = new URL(pref.url).hostname;
                return host === '*' || host === top.hostname || (host.startsWith('*.') &&
                    (top.hostname === host.slice(2) || top.hostname.endsWith(host.slice(1))));
            })) {
                return null;
            }
            return { mode: modeOf(tab.incognito), documentId, tabId: tab.id, frameId,
                origin: site.origin, topOrigin: top.origin };
        } catch (_e) {
            return null;
        }
    }

    function input(args) {
        if (!args || ![ 'id', 'username', 'password' ].every(key => Object.hasOwn(args, key)) ||
            typeof args.id !== 'string' || !idPattern.test(args.id) ||
            typeof args.username !== 'string' || typeof args.password !== 'string' || !args.password) {
            return false;
        }
        const size = Object.keys(args).length;
        if (size === 3) {
            return args.username.trim().length > 0;
        }
        return size === 5 && Object.hasOwn(args, 'kind') && Object.hasOwn(args, 'formId') &&
            [ 'register', 'login', 'change', 'reset', 'manual' ].includes(args.kind) &&
            typeof args.formId === 'string' && idPattern.test(args.formId) && args.formId !== args.id &&
            (!args.username || args.username.trim().length > 0);
    }

    function owns(item, ctx) {
        const first = item?.attempts[0];
        return item?.route === 'banner' && item.mode === ctx.mode && item.origin === ctx.origin &&
            item.topOrigin === ctx.topOrigin && first.documentId === ctx.documentId &&
            first.frameId === ctx.frameId && first.tabId === ctx.tabId;
    }

    const popups = [ 'popup', 'popup_login', 'popup_httpauth' ].map(name =>
        chrome.runtime.getURL('popups/' + name + '.html'));
    function panelSender(sender) {
        return sender?.id === chrome.runtime.id && !sender.tab && (!sender.documentLifecycle || sender.documentLifecycle === 'active') && popups.includes(sender.url) &&
            sender.origin === 'chrome-extension://' + chrome.runtime.id;
    }

    // Chrome can omit sender.documentId for an action port, and return -1
    // for the popup windowId. Bind a random per-port challenge to the live
    // POPUP's URL and verify its own window against the focused Chrome window.
    async function panel(sender, challenge, windowId) {
        if (!panelSender(sender) || !Number.isInteger(windowId) || windowId < 1 || !challenge) {
            return null;
        }
        const url = sender.url + '?view=' + challenge + '&window=' + windowId;
        const [ contexts, win ] = await Promise.all([
            chrome.runtime.getContexts({ contextTypes: [ 'POPUP' ], documentUrls: [ url ] }),
            chrome.windows.get(windowId)
        ]);
        // macOS can give focus to the action bubble itself. The popup must
        // still belong to the same browser window as the last focused one.
        const front = win.focused ? win : await chrome.windows.getLastFocused?.();
        const ctx = contexts[0];
        if (contexts.length !== 1 || ctx.contextType !== 'POPUP' || ctx.documentUrl !== url || !ctx.documentId ||
            ctx.documentOrigin !== sender.origin || ctx.frameId !== 0 || ctx.tabId !== -1 ||
            (sender.documentId && ctx.documentId !== sender.documentId) ||
            (ctx.windowId !== -1 && ctx.windowId !== windowId) || win.id !== windowId ||
            front?.id !== win.id || front.incognito !== win.incognito || typeof win.incognito !== 'boolean' || (ctx.incognito && !win.incognito)) {
            return null;
        }
        // With spanning incognito, the extension process itself is regular.
        return { mode: modeOf(win.incognito), documentId: ctx.documentId };
    }
    return { content, input, owns, panelSender, panel };
})();
