'use strict';

let creatingOffscreen;
async function ensureOffscreen() {
    if (!creatingOffscreen) {
        creatingOffscreen = (async () => {
            const url = chrome.runtime.getURL('offscreen/offscreen.html');
            const contexts = await chrome.runtime.getContexts({
                contextTypes: [ 'OFFSCREEN_DOCUMENT' ], documentUrls: [ url ]
            });
            if (!contexts.length) {
                await chrome.offscreen.createDocument({
                    url, reasons: [ 'MATCH_MEDIA', 'WORKERS' ],
                    justification: 'Read color scheme and run a handoff worker for credential forms during navigation.'
                });
            }
        })().finally(() => {
            creatingOffscreen = undefined;
        });
    }
    return creatingOffscreen;
}

async function retrieveColorScheme() {
    if (typeof window !== 'undefined') {
        return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }
    await ensureOffscreen();
    const style = await browser.runtime.sendMessage({
        target: 'offscreen',
        action: 'retrieve_color_scheme',
    });
    return style || 'light';
}
