'use strict';

// Bind a document on an isolated worker before reading any input. Discard
// URL credentials, queries and fragments. Keep paths for site exclusions.
self.onmessage = ({ data: sender }) => {
    try {
        const site = new URL(sender.url);
        const top = new URL(sender.tab.url);
        if (site.origin !== sender.origin || sender.documentLifecycle !== 'active' ||
            ![ site, top ].every(url => /^https?:$/.test(url.protocol))) {
            self.postMessage(null);
            return;
        }
        sender.url = site.origin + site.pathname;
        sender.tab.url = top.origin + top.pathname;
        self.postMessage(sender);
    } catch (_e) {
        self.postMessage(null);
    }
};
