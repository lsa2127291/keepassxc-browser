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
        'init.js'
    );
} catch (e) {
    console.log('Cannot import background scripts: ', e);
}
