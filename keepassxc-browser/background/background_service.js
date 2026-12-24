'use strict';

try {
    importScripts(
        '../common/browser-polyfill.min.js',
        '../common/global.js',
        '../common/sites.js',
        'nacl.min.js',
        'nacl-util.min.js',
        'client.js',
        'keepass.js',
        'httpauth.js',
        'offscreen.js',
        'browserAction.js',
        'tabs.js',
        'credentials.js',
        'page.js',
        'submissionContext.js',
        'pendingState.js',
        'saveDecision.js',
        'pendingHost.js',
        'pendingRecovery.js',
        'pendingSession.js',
        'pendingController.js',
        'event.js',
        'init.js',
        'maintenance.js'
    );
} catch (_startupFailure) {
    // This is an explicit script initialization failure. Desktop transport,
    // lock and pairing errors are reported separately by the live worker.
    const manifest = chrome.runtime.getManifest();
    if (self.location.pathname === '/' + manifest.background.service_worker) {
        chrome.runtime.sendNativeMessage('org.keepassxc.browser_maintenance', {
            type: 'health', ready: false, version: manifest.version, desktop: 'unavailable'
        }).catch(() => {});
    }
}
