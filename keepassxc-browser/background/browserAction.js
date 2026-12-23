'use strict';

const browserActionWrapper = browser.action || browser.browserAction;
const browserAction = {};

// C-006. Keep the native popup and match badge independent of the overlay.
// No default icon, badge or tab information ever contains a pending count.
const toolbar = (() => {
    const renders = new Map();
    const bitmaps = new Map();
    const colors = { red: '#ef3535', orange: '#ff9618', blue: '#238bff' };
    let dot;

    // Five rows on a three-pixel grid stay crisp at the smallest action size
    // and do not depend on the worker having a particular font installed.
    const digits = {
        1: [ 2, 6, 2, 2, 7 ], 2: [ 7, 1, 7, 4, 7 ], 3: [ 7, 1, 7, 1, 7 ],
        4: [ 5, 5, 7, 1, 1 ], 5: [ 7, 4, 7, 1, 7 ], 6: [ 7, 4, 7, 5, 7 ],
        7: [ 7, 1, 2, 2, 2 ], 8: [ 7, 5, 7, 5, 7 ], 9: [ 7, 5, 7, 1, 7 ],
        '+': [ 0, 2, 7, 2, 0 ]
    };

    function paint(bitmap, label, color, shiftStatus) {
        const images = {};
        for (const size of [ 16, 20, 24, 32, 40, 48, 64 ]) {
            const ctx = new OffscreenCanvas(size, size).getContext('2d');
            const px = n => Math.round(n * size / 16);
            if (shiftStatus) {
                // A native count badge covers the lower right. Keep the
                // original lock / cross visible in the opposite corner.
                ctx.save();
                ctx.translate(size, 0);
                ctx.scale(-1, 1);
            }
            ctx.drawImage(bitmap, 0, 0, size, size);
            if (shiftStatus) {
                ctx.restore();
            }
            if (color) {
                ctx.fillStyle = color;
                ctx.strokeStyle = '#211e26';
                ctx.lineWidth = size / 16;
                ctx.beginPath();
                ctx.arc(px(3), px(3), size * 0.15, 0, Math.PI * 2);
                ctx.fill();
                ctx.stroke();
            }
            if (label) {
                const left = 16 - (label.length * 4 + 1);
                ctx.fillStyle = '#24212b';
                ctx.fillRect(px(left), 0, size - px(left), px(7));
                ctx.fillStyle = '#ffe236';
                for (let i = 0; i < label.length; ++i) {
                    const rows = digits[label[i]];
                    for (let y = 0; y < rows.length; ++y) {
                        for (let x = 0; x < 3; ++x) {
                            if (rows[y] & (4 >> x)) {
                                const pos = left + i * 4 + x + 1;
                                ctx.fillRect(px(pos), px(y + 1), px(pos + 1) - px(pos), px(y + 2) - px(y + 1));
                            }
                        }
                    }
                }
            }
            images[size] = ctx.getImageData(0, 0, size, size);
        }
        return images;
    }

    function base(path) {
        if (!bitmaps.has(path)) {
            const loading = fetch(chrome.runtime.getURL(path)).then(response => response.blob())
                .then(blob => createImageBitmap(blob)).catch(error => {
                    bitmaps.delete(path);
                    throw error;
                });
            bitmaps.set(path, loading);
        }
        return bitmaps.get(path);
    }

    const modeOf = tab => typeof tab.incognito === 'boolean' ? (tab.incognito ? 'incognito' : 'regular') : null;
    async function draw(tab, iconType, pathPromise, batch) {
        const tabId = tab?.id;
        if (!(tabId > 0)) {
            return;
        }
        const token = {};
        renders.set(tabId, token);
        try {
            // Official callers such as HTTP auth may only supply an ID.
            const current = modeOf(tab) ? tab : await browser.tabs.get?.(tabId).catch(() => tab);
            const mode = current?.id === tabId && modeOf(current);
            const path = await (pathPromise || browserAction.generateIconName(iconType));
            const num = () => mode && typeof pendingSession !== 'undefined' ? pendingSession.count(mode) : 0;
            const entry = tabs.getTabFromId(tabId);
            const shift = iconType !== 'normal' && Boolean(entry?.loginList?.length || entry?.basicAuthLogins?.loginList?.length);
            if ((num() || dot || shift) && typeof OffscreenCanvas !== 'undefined') {
                try {
                    const bitmap = await base(path);
                    if (renders.get(tabId) !== token) {
                        return;
                    }
                    const n = num();
                    const label = n > 9 ? '9+' : n ? String(n) : '';
                    const key = [ label, dot, shift ].join('/');
                    const imageData = batch?.get(key) || paint(bitmap, label, colors[dot], shift);
                    batch?.set(key, imageData);
                    await browserActionWrapper.setIcon({ tabId, imageData });
                    return;
                } catch (_unavailable) {
                    // Continue with the official artwork on unsupported hosts.
                }
            }
            if (renders.get(tabId) === token) {
                await browserActionWrapper.setIcon({ path, tabId });
            }
        } catch (_closed) {
            // A navigation can close a tab while artwork is loading.
        } finally {
            if (renders.get(tabId) === token) {
                renders.delete(tabId);
            }
        }
    }

    async function state() {
        const configured = await keepass.isConfigured().catch(() => false);
        if (!configured && !keepass.isKeePassXCAvailable) {
            return 'cross';
        }
        if (!keepass.isAssociated() && !keepass.isDatabaseClosed) {
            return 'bang';
        }
        return keepass.isKeePassXCAvailable && keepass.isDatabaseClosed ? 'locked' : 'normal';
    }

    async function refresh(mode) {
        const open = (await browser.tabs.query({})).filter(tab => tab.id > 0 && (!mode || modeOf(tab) === mode));
        if (!open.length) {
            return;
        }
        const iconType = await state();
        const path = browserAction.generateIconName(iconType);
        // One group of canvases per distinct appearance for this refresh.
        const batch = new Map();
        await Promise.all(open.map(tab => draw(tab, iconType, path, batch)));
    }

    function maintenance(flags = {}) {
        dot = Object.keys(colors).find(color => flags[color] === true);
        return refresh();
    }
    return { draw, state, refresh, maintenance, forget: id => renders.delete(id) };
})();

browserAction.refreshPending = toolbar.refresh;
browserAction.refreshTab = async tab => toolbar.draw(tab, await toolbar.state());
browserAction.setMaintenance = toolbar.maintenance;
browserAction.forget = toolbar.forget;

browserAction.show = async function(tab, popupData) {
    if (!(tab?.id > 0)) {
        return;
    }
    popupData ??= page.popupData;
    page.popupData = popupData;
    if (popupData.popup) {
        browserActionWrapper.setPopup({
            popup: `popups/${popupData.popup}.html`,
            tabId: tab.id
        }).catch(() => {});

        let badgeText = '';
        const currentTab = tabs.getTabFromId(tab.id);
        if (popupData.popup === 'popup_login') {
            badgeText = currentTab?.loginList?.length || '';
        } else if (popupData.popup === 'popup_httpauth') {
            badgeText = currentTab?.basicAuthLogins?.loginList?.length || '';
        }
        browserAction.setBadgeText(tab.id, badgeText);
    }
    await toolbar.draw(tab, popupData.iconType);
};

browserAction.showDefault = async function(tab) {
    tab ??= await getCurrentTab();
    if (!(tab?.id > 0)) {
        return;
    }
    const iconType = await toolbar.state();
    const current = tabs.getTabFromId(tab.id);
    const popup = current?.loginList?.length ? 'popup_login' : 'popup';
    await browserAction.show(tab, { iconType, popup });
};

browserAction.setBadgeText = function(tabId, badgeText) {
    if (!(tabId > 0)) {
        return;
    }
    browserActionWrapper.setBadgeBackgroundColor({ color: '#666666', tabId }).catch(() => {});
    browserActionWrapper.setBadgeText({ text: String(badgeText), tabId }).catch(() => {});
};

browserAction.generateIconName = async function(iconType) {
    let name = 'icon_';
    name += (await keepass.keePassXCUpdateAvailable()) ? 'new_' : '';
    name += (!iconType || iconType === 'normal') ? 'normal' : iconType;

    let style = 'colored';
    if (page?.settings?.useMonochromeToolbarIcon) {
        if (page.settings.colorTheme === 'system') {
            style = await retrieveColorScheme();
        } else {
            style = page.settings.colorTheme;
        }
    }
    const filetype = (page.isFirefox || page.isSafari) ? 'svg' : 'png';
    return `/icons/toolbar/${style}/${name}.${filetype}`;
};

browserAction.ignoreSite = async function(url) {
    await browser.windows.getCurrent();
    const tab = await getCurrentTab();

    // Send the message to the current tab's content script
    if (tab?.id) {
        browser.tabs.sendMessage(tab.id, {
            action: 'ignore_site',
            args: [ url ]
        });
    }
};
