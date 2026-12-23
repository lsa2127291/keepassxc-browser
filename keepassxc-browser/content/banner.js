'use strict';

const kpxcBanner = {};

// The original document can act only on its own live prompt. The worker
// owns the candidate, expiry, target snapshot and exclusive right to send.
kpxcBanner.closeRegistration = function(id, choice) {
    const prompt = kpxcBanner.registration;
    if (!prompt || prompt.id !== id) {
        return;
    }
    kpxcBanner.registration = undefined;
    prompt.observer?.disconnect();
    prompt.wrapper?.remove();
    window.removeEventListener('pagehide', prompt.defer);
    if (choice) {
        sendMessage('pending_banner', { id, choice }).catch(() => {});
    }
};

kpxcBanner.offerRegistration = async function(id) {
    if (window !== window.top || !document.body || document.hidden ||
        kpxcBanner.registration || !kpxcForm.canRegister()) {
        await sendMessage('pending_banner', { id, choice: 'defer' }).catch(() => {});
        return;
    }

    const defer = () => kpxcBanner.closeRegistration(id, 'defer');
    const prompt = { id, defer };
    kpxcBanner.registration = prompt;
    window.addEventListener('pagehide', defer);
    try {
        const target = await sendMessage('pending_banner', { id, choice: 'shown' });
        if (prompt !== kpxcBanner.registration) {
            return;
        }
        if (target?.ok === false) {
            // The worker may already have verified a match or transferred
            // this attempt. It no longer needs a second handoff.
            kpxcBanner.closeRegistration(id);
            return;
        }
        if (!target?.ok || !target.name || !target.fingerprint || document.hidden || !kpxcForm.canRegister()) {
            defer();
            return;
        }

        const position = kpxc.settings.bannerPosition === BannerPosition.BOTTOM ? 'bottom' : 'top';
        const banner = kpxcUI.createElement('div', 'kpxc-banner kpxc-banner-on-' + position,
            { id: 'kpxc-banner-container', role: 'region', 'aria-label': 'KeePassXC 保存凭据' });
        initColorTheme(banner);
        banner.style.zIndex = '2147483646';
        const info = kpxcUI.createElement('div', 'banner-info');
        const icon = kpxcUI.createElement('span', getIconClass('kpxc-banner-icon'));
        const site = kpxcUI.createElement('span', 'banner-info-text', {}, location.origin);
        const database = kpxcUI.createElement('span', 'small', {},
            '关联库 ' + target.name + ' · ' + target.fingerprint);
        info.append(icon, site, database);

        const buttons = kpxcUI.createElement('div', 'banner-buttons');
        const label = kpxcUI.createElement('label', 'kpxc-checkbox-label');
        const check = kpxcUI.createElement('input', 'kpxc-checkbox', { type: 'checkbox' });
        label.append(check, '已核实本次操作成功、只开此库且无重复条目');
        const button = (color, title, choice) => kpxcUI.createButton(color, title, event => {
            if (!event.isTrusted || document.hidden || !prompt.wrapper.isConnected ||
                (choice === 'add' && (!check.checked || add.disabled))) {
                return;
            }
            kpxcBanner.closeRegistration(id, choice);
        });
        const add = button(GREEN_BUTTON, '确认新增', 'add');
        add.disabled = true;
        check.addEventListener('change', e => {
            add.disabled = !e.isTrusted || !check.checked;
        });
        buttons.append(label, add, button(BLUE_BUTTON, '稍后核对', 'defer'), button(RED_BUTTON, '放弃', 'discard'));
        banner.append(info, buttons);
        kpxcUI.makeBannerDraggable(banner);

        const wrapper = document.createElement('div');
        prompt.wrapper = wrapper;
        wrapper.style.all = 'unset';
        const root = wrapper.attachShadow({ mode: 'closed' });
        const styles = [ 'colors', 'banner', 'button' ].map(name => createStylesheet('css/' + name + '.css'));
        for (const sheet of styles) {
            sheet.addEventListener('error', defer);
        }
        root.append(...styles, banner);
        document.body.append(wrapper);
        kpxcUI.observeWrapper(wrapper);

        // Page replacement in a single-page app may remove the prompt without
        // a navigation. Hand it over and reject any detached button callbacks.
        prompt.observer = new MutationObserver(() => {
            if (!wrapper.isConnected || wrapper.parentNode !== document.body) {
                defer();
            }
        });
        for (const parent of [ document, document.documentElement, document.body ]) {
            prompt.observer.observe(parent, { childList: true });
        }
    } catch (_e) {
        defer();
    }
};
