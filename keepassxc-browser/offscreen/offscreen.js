chrome.runtime.onMessage.addListener(({ target, action }, sender, sendResponse) => {
    if (target !== 'offscreen') {
        return;
    }
    if (action === 'retrieve_color_scheme') {
        const style = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
        sendResponse(style);
    }
});

// Opening a port *during* submit can lose the source frame while Chrome
// starts the background. Bind this channel in advance and dispatch once
// from this trusted document. No credentials are stored here or retried.
chrome.runtime.onConnect.addListener(port => {
    if (port.name !== 'registration-document' || port.sender?.id !== chrome.runtime.id || !port.sender.tab) {
        return;
    }
    const worker = new Worker('dispatch.js');
    let alive = true;
    port.onDisconnect.addListener(() => {
        alive = false;
        worker.terminate();
    });
    worker.onerror = () => {
        worker.terminate();
        port.disconnect();
    };
    worker.onmessage = ({ data: sender }) => {
        worker.terminate();
        if (!sender || !alive) {
            port.disconnect();
            return;
        }
        port.onMessage.addListener(({ action, args }) => {
            if (![ 'pending_submit', 'pending_step', 'pending_error' ].includes(action)) {
                return;
            }
            const id = args?.id;
            const reply = result => {
                if (alive && action !== 'pending_error') {
                    port.postMessage({ action, id, reply: result });
                }
            };
            chrome.runtime.sendMessage({ action: 'pending_relay', args: { action, args, sender } })
                .then(reply, () => reply({ accepted: false }));
        });
        port.postMessage({ ready: true });
    };
    const { id, documentId, documentLifecycle, frameId, origin, url, tab } = port.sender;
    worker.postMessage({ id, documentId, documentLifecycle, frameId, origin, url,
        tab: { id: tab.id, windowId: tab.windowId, incognito: tab.incognito, url: tab.url } });
});
