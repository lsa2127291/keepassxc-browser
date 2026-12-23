'use strict';

// Field selection is deliberately independent of savedForms and the fill
// cache. Both can refer to previous screens of the same document.
const kpxcForm = (() => {
    const gestures = new WeakMap();
    const formIds = new WeakMap();
    const observedRoots = new WeakSet();
    const api = {};
    let selection;
    let focusGesture;
    let handoffPort;
    let connecting;
    let preparedPath;
    let automaticFrameAllowed = false;

    // crypto.randomUUID is unavailable on insecure HTTP origins.
    const randomId = () => crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint8Array(16)),
        byte => byte.toString(16).padStart(2, '0')).join('');
    const normalize = text => text.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
        .replace(/[^a-z0-9\u3400-\u9fff]+/g, ' ').trim();

    function description(field) {
        const labels = Array.from(field.labels || [], label => label.textContent);
        for (const id of field.getAttribute('aria-labelledby')?.split(/\s+/) || []) {
            labels.push(field.getRootNode().getElementById(id)?.textContent);
        }
        return normalize([ field.name, field.id, field.placeholder, field.getAttribute('aria-label'),
            field.getAttribute('autocomplete'), ...labels ].join(' '));
    }

    function usable(field) {
        return field.isConnected && !field.matches(':disabled, [aria-disabled="true"]') &&
            !field.closest('[inert], [hidden], [aria-hidden="true"], [role="search"]') &&
            field.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
            field.offsetWidth > 1 && field.offsetHeight > 1;
    }

    function excluded(field, name) {
        return /\b(?:otp|totp|hotp|mfa|2fa|2fpin|twofa|captcha|passcode|pin|cc|cvv\d?|cvc\d?|csc|card|pay|payment|transaction|verification|challenge|token|code|search|q)\b/.test(name) ||
            /(?:one time|two factor|security number|credit card|银行卡|支付|付款|交易密码|验证码|动态码|动态密码|校验码|一次性|安全码|口令码|短信码)/.test(name) ||
            /(?:otp|captcha|authcode|verifycode|cardnumber|cardpin|paypassword|paypwd|passcode|pincode)/.test(name) ||
            field.getAttribute('kpxc-defined') === 'totp' ||
            ((field.type === 'password' || (field.maxLength > 0 && field.maxLength <= 10)) &&
                (field.inputMode === 'numeric' || field.inputMode === 'decimal')) ||
            kpxc.combinations?.some(c => c.totp === field);
    }

    function isPassword(field) {
        return field instanceof HTMLInputElement && (field.type === 'password' ||
            (field.type === 'text' && (/\b(?:current|new)-password\b/i.test(field.autocomplete) ||
                (kpxc.combinations?.some(c => c.password === field) && kpxcFields.isCustomLoginFieldsUsed()))));
    }

    function role(field) {
        const name = description(field);
        const old = /\b(?:old|previous|existing)(?:pass(?:word)?|pwd)?\b|(?:原|旧|原始)密码/.test(name);
        const current = old || /\bcurrent(?:pass(?:word)?|pwd)?\b|当前密码/.test(name);
        const fresh = /\bnew(?:pass(?:word)?|pwd)?\b|新密码/.test(name);
        const confirm = /\b(?:confirm|confirmation|repeat|retype|reenter|again|verify password|re enter)(?:pass(?:word)?|pwd)?\b|确认|重复|再次|再输/.test(name);
        return { field, old, current, fresh, confirm, excluded: excluded(field, name) };
    }

    // Old values are never read. A repeated value is checked only after the
    // new field has been selected by role, never to infer which value is old.
    function choosePassword(fields, intent, selected) {
        const roles = fields.map(role);
        const passwords = roles.filter(p => !p.excluded);
        if (!passwords.length) {
            return;
        }
        if (roles.some(p => (p.current && (p.fresh || p.confirm)) || (p.excluded && p.confirm))) {
            return { error: true };
        }

        const current = passwords.filter(p => p.current);
        const others = passwords.filter(p => !p.current);
        const copies = others.filter(p => p.confirm);
        const primary = others.filter(p => !p.confirm);
        const change = current.length === 1 && others.length > 0;
        if (current.length > 1 || copies.length > 1 || others.length > 2 ||
            (change && (intent === 'register' || intent === 'reset' || !others.some(p => p.fresh || p.confirm)))) {
            return { error: true };
        }

        let target;
        let kind;
        if (!others.length) {
            target = current[0];
            if (target.old || (intent && intent !== 'login')) {
                return { error: true };
            }
            kind = 'login';
        } else {
            if (!primary.length || (primary.length === 2 && !primary.every(p => p.fresh) &&
                ![ 'register', 'reset', 'change' ].includes(intent))) {
                return { error: true };
            }
            target = primary[0];
            if (primary.length === 2 && primary[0].fresh !== primary[1].fresh) {
                return { error: true };
            }
            if (change || intent === 'change') {
                kind = 'change';
            } else if (intent === 'reset' || intent === 'register') {
                kind = intent;
            } else if (target.fresh || copies.length) {
                if (intent === 'login') {
                    return { error: true };
                }
                kind = others.length === 2 ? 'register' : 'reset';
            } else {
                kind = 'login';
            }
        }

        if (selected && target.field !== selected) {
            return { error: true };
        }
        const password = target.field.value;
        const repeat = others.find(p => p !== target);
        if (repeat && repeat.field.value !== password) {
            return { error: true, mismatch: true };
        }
        return password ? { password, kind } : { error: true };
    }

    function account(inputs) {
        const possible = [];
        const explicit = [];
        const unnamed = [];
        for (const field of inputs) {
            if (![ 'text', 'email', 'tel' ].includes(field.type) || isPassword(field)) {
                continue;
            }
            const name = description(field);
            if (excluded(field, name) || /\b(?:password|pwd|first name|last name|full name|address line|postal|coupon)\b|密码|姓名/.test(name)) {
                continue;
            }
            if (/\busername\b/i.test(field.autocomplete) ||
                (kpxc.combinations?.some(c => c.username === field) && kpxcFields.isCustomLoginFieldsUsed())) {
                explicit.push(field);
            } else if (field.type === 'email' || /\b(?:user(?: ?name| ?id)?|uid|uname|account|identifier|login|email|e mail|mobile|phone)\b|用户|账号|帐号|手机|邮箱/.test(name)) {
                possible.push(field);
            } else if (field.type === 'text' && (!name || name === 'u')) {
                unnamed.push(field);
            }
        }
        const choices = explicit.length ? explicit : possible.length ? possible : unnamed;
        if (choices.length > 1) {
            return { error: true };
        }
        const username = choices[0]?.value || '';
        return { username: username.trim() ? username : '', explicit: explicit.length === 1,
            named: choices !== unnamed };
    }

    function actionOf(control, form) {
        const title = normalize([ control?.getAttribute('aria-label'), control?.textContent,
            control instanceof HTMLInputElement ? control.value : '', control?.id, control?.name ].join(' '));
        if (/\b(?:show|hide|copy|reveal|generate|cancel|forgot|toggle|payment|pay|search|passkey|webauthn|sso|oauth|google|apple|facebook)\b|显示|隐藏|复制|生成|忘记|支付|取消|通行密钥/.test(title)) {
            return { skip: true };
        }
        const action = normalize([ title, form?.id, form?.getAttribute?.('name'),
            form?.getAttribute?.('action')?.split(/[?#]/)[0] ].join(' '));
        if (/\b(?:payment|checkout|pay|pin|cvv|cvc|search|captcha)\b|信用卡|银行卡|支付|付款/.test(action)) {
            return { excluded: true };
        }
        const intent = text => {
            if (/\b(?:reset|recover|set password|set new password)\b|重置|找回密码|设置新密码/.test(text)) {
                return 'reset';
            }
            if (/\b(?:change|update|replace)(?:password|pwd)?\b|修改密码|更改密码|更新密码/.test(text)) {
                return 'change';
            }
            if (/\b(?:sign ?up|register|registration|create (?:an )?account|join)\b|注册|创建帐?号|创建账户/.test(text)) {
                return 'register';
            }
            if (/\b(?:sign ?in|log ?in|login|authenticate)\b|登录|登陆/.test(text)) {
                return 'login';
            }
        };
        const command = intent(title);
        const next = /\b(?:next|continue|proceed)\b|下一步|继续/.test(title);
        return { intent: command || intent(action), command, next };
    }

    function scopeOf(control) {
        if (control.form) {
            return control.form;
        }
        const group = control.closest('form, [role="form"], [role="dialog"], dialog, fieldset');
        if (group) {
            return group;
        }
        // Only consider a local group containing both the button and the
        // field. Never take a password from another form or the fill cache.
        for (let node = control.parentElement; node; node = node.parentElement) {
            if (node.querySelector('input[type="password"], input[autocomplete~="username"], input[autocomplete$="-password"]')) {
                return node;
            }
        }
        return control.getRootNode();
    }

    function inputsOf(scope) {
        const nativeForm = scope instanceof HTMLFormElement;
        const inputs = nativeForm ? scope.elements : scope.querySelectorAll('input');
        return Array.from(inputs).filter(field => {
            if (!(field instanceof HTMLInputElement)) {
                return false;
            }
            if (nativeForm) {
                return field.form === scope;
            }
            const owner = field.closest('form, [role="form"], [role="dialog"], dialog, fieldset');
            return !field.form && (!owner || owner === scope);
        });
    }

    // The only supported receipt protocol is the controlled accounts.kpxc.test
    // site's single-use POST endpoint. The site issues the transaction in the
    // action before the gesture and returns both an echo and an atomic verdict
    // in Server-Timing. We observe the browser's actual resource, never a DOM
    // event, alert text, navigation or status code alone. No extension IDs are
    // written into the form, request, URL or page.
    const receipts = (() => {
        const origin = 'https://accounts.kpxc.test';
        const live = new Map();
        const used = new Set();
        let observer;

        function send(binding, result) {
            if (binding.accepted) {
                const { id, formId } = binding;
                sendMessage('pending_result', { id, formId, result }).catch(() => {});
            } else {
                binding.result = result;
            }
        }

        function finish(binding, result) {
            live.delete(binding.transaction);
            clearTimeout(binding.timer);
            if (result) {
                send(binding, result);
            }
        }

        function observe(entries) {
            for (const entry of entries.getEntries()) {
                if (!(entry instanceof PerformanceResourceTiming) || entry.entryType !== 'resource' ||
                    entry.initiatorType !== 'fetch' || entry.workerStart || entry.redirectStart ||
                    entry.redirectEnd || entry.responseStatus !== 200 || !(entry.transferSize > 0) ||
                    !entry.name.startsWith(origin + '/session/')) {
                    continue;
                }
                const transaction = entry.name.split('/')[4];
                const binding = live.get(transaction);
                if (!binding || entry.name !== binding.url || entry.startTime < binding.start ||
                    entry.responseEnd < entry.startTime || !api.canRegister()) {
                    continue;
                }
                const metrics = name => entry.serverTiming.filter(metric => metric.name === name)
                    .map(metric => metric.description);
                const echo = metrics('auth-transaction');
                const verdict = metrics('auth-status');
                if (echo.length !== 1 || echo[0] !== transaction || !verdict.length) {
                    continue;
                }
                if (verdict.length !== 1) {
                    finish(binding, 'conflict');
                } else if (verdict[0] === 'authenticated') {
                    finish(binding, 'success');
                } else if (verdict[0] === 'password-rejected' && binding.login && !binding.challenge) {
                    finish(binding, 'rejected');
                } else if (verdict[0] === 'second-factor-required' && !binding.challenge) {
                    binding.challenge = true;
                    binding.start = entry.responseEnd;
                    binding.url = origin + '/session/' + transaction + '/verify';
                    send(binding, 'challenge');
                } else {
                    // Includes a failed second factor. It says nothing about
                    // whether the password in the original request was wrong.
                    finish(binding, 'unconfirmed');
                }
            }
        }

        function bind(form, control, kind, id, formId) {
            if (location.origin !== origin || !(form instanceof HTMLFormElement) ||
                form.method !== 'post' || control?.hasAttribute('formaction') ||
                control?.hasAttribute('formmethod') || typeof PerformanceObserver !== 'function') {
                return;
            }
            const match = /^https:\/\/accounts\.kpxc\.test\/session\/([a-f0-9]{32})\/(login|register|change|reset)$/.exec(form.action);
            if (!match || match[2] !== kind) {
                return;
            }
            const transaction = match[1];
            if (used.has(transaction)) {
                const previous = live.get(transaction);
                if (previous) {
                    finish(previous, 'conflict');
                }
                return;
            }
            used.add(transaction);
            setTimeout(() => used.delete(transaction), 600000);
            if (performance.getEntriesByName(form.action, 'resource').length) {
                return;
            }
            if (!observer) {
                observer = new PerformanceObserver(observe);
                observer.observe({ type: 'resource' });
            }
            const binding = { transaction, id, formId, login: kind === 'login', url: form.action,
                start: performance.now() };
            binding.timer = setTimeout(() => finish(binding, binding.challenge ? 'unconfirmed' : undefined), 600000);
            live.set(transaction, binding);
            return binding;
        }

        function resolve(binding, accepted) {
            if (!binding) {
                return;
            }
            if (!accepted) {
                finish(binding);
                return;
            }
            binding.accepted = true;
            if (binding.result) {
                send(binding, binding.result);
                delete binding.result;
            }
        }

        function leave() {
            observer?.disconnect();
            observer = undefined;
            used.clear();
            for (const binding of live.values()) {
                finish(binding, binding.challenge ? 'unconfirmed' : undefined);
            }
        }
        return { bind, resolve, leave };
    })();

    api.canRegister = function(manual = false) {
        if (!api.frameAllowed || typeof kpxc.settings.showLoginNotifications !== 'boolean' ||
            (!manual && (!automaticFrameAllowed || !kpxc.settings.showLoginNotifications)) ||
            ![ 'http:', 'https:' ].includes(location.protocol) || self.origin !== location.origin) {
            return false;
        }
        const urls = [ location.href ];
        try {
            if (window.top !== window) {
                urls.push(window.top.location.href);
            }
        } catch (_e) {
            // The worker checks both browser-supplied URLs across origins.
        }
        return !kpxc.settings.sitePreferences?.some(site =>
            (site.ignore === IGNORE_FULL || (!manual && site.ignore === IGNORE_NORMAL)) &&
            urls.some(url => site.url === url || siteMatch(site.url, url)));
    };

    function warn(mismatch = false) {
        const warning = mismatch ? '两次输入的密码不一致，请修正。' : '';
        kpxcUI.createNotification('warning', warning + '本次未暂存，请在原输入框仍有内容时重试', true);
    }

    // The offscreen port snapshots a document before its worker can go idle.
    // Never use that snapshot for a different same-document route.
    function currentPath() {
        let topPath = '';
        try {
            topPath = window.top.location.pathname;
        } catch (_e) {
            // A cross-origin embedding page can change its path invisibly.
            // Its permissions must be checked at dispatch.
            return;
        }
        return location.pathname + '\n' + topPath;
    }

    const waiting = new Map();
    function reply(id, result) {
        const operation = waiting.get(id);
        if (!operation) {
            return;
        }
        waiting.delete(id);
        clearTimeout(operation.timer);
        receipts.resolve(operation.binding, result?.accepted === true);
        if (result?.ignored || !api.canRegister(operation.manual)) {
            return;
        }
        if (result?.accepted !== true) {
            warn();
        } else if (result.banner === true) {
            if (operation.manual) {
                sendMessage('pending_banner', { id, choice: 'defer' }).catch(() => {});
            } else {
                kpxcBanner.offerRegistration(id);
            }
        }
    }

    function stepReply(result) {
        if (result?.accepted === false && !result.ignored && api.canRegister()) {
            warn();
        }
    }

    api.prepare = async function(field) {
        const path = currentPath();
        if (!browser.runtime.connect || !path || connecting || !api.canRegister() ||
            (handoffPort && path === preparedPath) ||
            (!field && !document.querySelector('input[type="password"], input[autocomplete~="username"], input[autocomplete$="-password"]'))) {
            return;
        }
        connecting = true;
        try {
            if (await sendMessage('pending_prepare') !== true || currentPath() !== path) {
                connecting = false;
                return;
            }
            const port = browser.runtime.connect({ name: 'registration-document' });
            port.onDisconnect.addListener(() => {
                if (handoffPort === port) {
                    handoffPort = undefined;
                }
                connecting = false;
            });
            port.onMessage.addListener(message => {
                if (message.ready) {
                    handoffPort?.disconnect();
                    handoffPort = port;
                    preparedPath = path;
                    connecting = false;
                } else if (message.id) {
                    reply(message.id, message.reply);
                } else if (message.action === 'pending_step') {
                    stepReply(message.reply);
                }
            });
        } catch (_e) {
            connecting = false;
        }
    };

    // postMessage clones immediately. Never retain inputs for a retry or send
    // them over both channels. Only an already-disconnected port can fall back.
    function dispatch(action, args) {
        if (handoffPort && preparedPath === currentPath()) {
            try {
                handoffPort.postMessage({ action, args });
                return;
            } catch (_e) {
                handoffPort = undefined;
            }
        }
        const response = sendMessage(action, args);
        if (action === 'pending_submit') {
            response.then(reply.bind(null, args.id), reply.bind(null, args.id, undefined));
        } else if (action === 'pending_step') {
            response.then(stepReply, () => warn());
        } else {
            response.catch(() => {});
        }
    }

    function failure(manual, mismatch = false) {
        const args = manual ? { kind: 'manual' } : undefined;
        if (!currentPath()) {
            // The top URL is private across origins. Do not display even an
            // anonymous warning if the embedding page is actually ignored.
            sendMessage('pending_error', args).then(response => {
                if (response && !response.ignored) {
                    warn(mismatch);
                }
            }).catch(() => {});
            return;
        }
        dispatch('pending_error', args);
        warn(mismatch);
    }

    function submit(scope, control, selected) {
        const manual = Boolean(selected);
        if (!api.canRegister(manual)) {
            return;
        }
        const action = actionOf(control, scope);
        if (action.excluded || (!manual && action.skip)) {
            if (manual) {
                failure(true);
            }
            return;
        }
        const fields = inputsOf(scope);
        const inputs = fields.filter(usable);
        const passwords = inputs.filter(isPassword);
        if (!passwords.length) {
            if (manual) {
                failure(true);
            } else if (!fields.some(isPassword) && (action.next || action.intent === 'login')) {
                const user = account(inputs);
                if (user.error) {
                    failure(false);
                } else if (user.username && (user.explicit || (user.named && action.intent === 'login') || kpxc.singleInputEnabledForPage)) {
                    dispatch('pending_step', { username: user.username });
                }
            }
            return;
        }
        const chosen = choosePassword(passwords, action.intent, selected);
        if (!chosen && !manual) {
            return;
        }
        const user = account(inputs);
        if (!chosen || chosen.error || user.error) {
            failure(manual, chosen?.mismatch);
            return;
        }

        if (!formIds.has(scope)) {
            formIds.set(scope, randomId());
        }
        const formId = formIds.get(scope);
        const id = randomId();
        const kind = manual ? 'manual' : chosen.kind;
        const operation = { manual };
        if (!manual) {
            try {
                operation.binding = receipts.bind(scope, control, kind, id, formId);
            } catch (_e) {
                // Resource timing is optional. An unsupported receipt must
                // never prevent or delay the submission itself.
            }
        }
        operation.timer = setTimeout(() => waiting.delete(id), 600000);
        waiting.set(id, operation);
        dispatch('pending_submit', { id, formId, kind, username: user.username, password: chosen.password });
    }

    function arm(form, control, event) {
        const root = form.getRootNode();
        // Native submit is not composed. Listen in an open shadow root too.
        if (root !== document && !observedRoots.has(root)) {
            root.addEventListener('submit', api.onSubmit, true);
            observedRoots.add(root);
        }
        const gesture = { control, event };
        gestures.set(form, gesture);
        setTimeout(() => {
            if (gestures.get(form) === gesture) {
                gestures.delete(form);
            }
        }, 0);
    }

    api.onSubmit = function(event) {
        if (event.type !== 'submit' || !event.isTrusted || !(event.target instanceof HTMLFormElement)) {
            return;
        }
        const form = event.target;
        const gesture = gestures.get(form);
        // requestSubmit() can dispatch a trusted submit nested in a click.
        // Only the native default action runs after dispatch of that gesture.
        if (!gesture || gesture.event.eventPhase !== Event.NONE || gesture.event.defaultPrevented ||
            gesture.control !== event.submitter || !form.isConnected) {
            return;
        }
        gestures.delete(form);
        submit(form, event.submitter);
    };

    function onClick(event) {
        if (!event.isTrusted || event.defaultPrevented || event.button !== 0 || !api.canRegister()) {
            return;
        }
        const control = event.composedPath().find(node => node instanceof HTMLButtonElement ||
            (node instanceof HTMLInputElement && [ 'submit', 'image', 'button' ].includes(node.type)) ||
            (node instanceof Element && !(node instanceof HTMLInputElement) && node.getAttribute('role') === 'button'));
        if (!control || !usable(control)) {
            return;
        }
        if (control.form && (control.type === 'submit' || control.type === 'image')) {
            arm(control.form, control, event);
            return;
        }
        if (control.type === 'reset') {
            return;
        }

        // A non-native button needs an explicit account action or the user's
        // custom submit mapping. Mere proximity to an input is insufficient.
        const custom = kpxc.combinations?.find(c => c.submitButton === control);
        const scope = custom?.password?.form || scopeOf(control);
        const action = actionOf(control, scope);
        if (action.skip || (!action.command && !action.next && !custom)) {
            return;
        }
        if (scope instanceof HTMLFormElement && !scope.noValidate && scope.matches(':invalid')) {
            return;
        }
        submit(scope, control);
    }

    function clearSelection() {
        selection?.observer?.disconnect();
        selection = undefined;
    }

    function focusFrom(event) {
        if (!event.isTrusted) {
            return;
        }
        clearSelection();
        if (event.type === 'keydown' && (event.isComposing || event.repeat ||
            (event.key !== 'Enter' && event.key !== 'Tab'))) {
            return;
        }
        if (!api.canRegister()) {
            return;
        }
        const field = event.composedPath()[0];
        if (event.type === 'keydown' && event.key === 'Enter') {
            if (field instanceof HTMLInputElement && field.form) {
                arm(field.form, null, event);
            }
            return;
        }
        const gesture = { target: event.type === 'keydown' ? null : (field.control || field) };
        focusGesture = gesture;
        setTimeout(() => {
            if (focusGesture === gesture) {
                focusGesture = undefined;
            }
        }, 0);
    }

    function onFocus(event) {
        if (!event.isTrusted) {
            return;
        }
        const field = event.composedPath()[0];
        if (selection && selection.field.deref() !== field) {
            clearSelection();
        }
        const gesture = focusGesture;
        focusGesture = undefined;
        if (!(field instanceof HTMLInputElement) || !api.canRegister()) {
            return;
        }
        if (isPassword(field) || /\busername\b/i.test(field.autocomplete)) {
            api.prepare(field);
        }
        if (gesture && (!gesture.target || gesture.target === field) &&
            isPassword(field) && usable(field) && !role(field).excluded) {
            sendMessage('pending_focus').catch(() => {});
        }
    }

    function rememberSelection(event) {
        if (!event.isTrusted) {
            return;
        }
        clearSelection();
        const field = event.composedPath()[0];
        if (!api.canRegister(true) || !(field instanceof HTMLInputElement) ||
            field.type !== 'password' || !usable(field) || role(field).excluded) {
            return;
        }
        // The right-click itself neither reads nor stores a password. Keep
        // only weak references so a removed input can be collected.
        const marker = { field: new WeakRef(field), parent: new WeakRef(field.parentNode),
            form: field.form && new WeakRef(field.form), at: performance.now() };
        selection = marker;
        if (typeof MutationObserver === 'function') {
            marker.observer = new MutationObserver(clearSelection);
            marker.observer.observe(field, { attributes: true, attributeFilter: [
                'type', 'name', 'id', 'form', 'disabled', 'hidden', 'autocomplete', 'value', 'aria-label', 'aria-labelledby'
            ] });
        }
        setTimeout(() => {
            if (selection === marker) {
                clearSelection();
            }
        }, 60000);
    }

    api.saveSelected = function(source) {
        if (!api.canRegister(true)) {
            return;
        }
        let field;
        if (source === 'shortcut') {
            field = document.activeElement;
            while (field?.shadowRoot?.activeElement) {
                field = field.shadowRoot.activeElement;
            }
            if (!document.hasFocus() || field instanceof HTMLIFrameElement) {
                return;
            }
        } else if (source === 'contextmenu') {
            const marked = selection;
            const changed = marked?.observer?.takeRecords().length;
            clearSelection();
            field = marked?.field.deref();
            if (!field || changed || performance.now() - marked.at > 60000 ||
                field.parentNode !== marked.parent.deref() || field.form !== (marked.form?.deref() ?? null)) {
                failure(true);
                return;
            }
        } else {
            return;
        }
        if (!(field instanceof HTMLInputElement) || field.type !== 'password' || !usable(field) ||
            field.ownerDocument !== document || role(field).excluded) {
            failure(true);
            return;
        }
        submit(scopeOf(field), null, field);
    };

    api.listenForRegistrations = async function() {
        // The fill cache can be stale in either direction. Ask the worker
        // about *this* child and its top-level sender before reading inputs.
        // The worker checks both URLs again on each handoff.
        api.frameAllowed = window === window.top;
        automaticFrameAllowed = api.frameAllowed;
        if (!api.frameAllowed && self.origin === location.origin && [ 'http:', 'https:' ].includes(location.protocol)) {
            try {
                const policy = await sendMessage('pending_frame_policy');
                if (policy?.manual === true && typeof policy.automatic === 'boolean' &&
                    Object.hasOwn(policy, 'manual') && Object.hasOwn(policy, 'automatic') && Object.keys(policy).length === 2) {
                    api.frameAllowed = true;
                    automaticFrameAllowed = policy.automatic;
                }
            } catch (_e) {
                // No registration permissions. Leave upstream filling alone.
            }
        }
        if (api.canRegister()) {
            api.prepare();
        }
        window.addEventListener('pointerdown', focusFrom, true);
        window.addEventListener('keydown', focusFrom, true);
        window.addEventListener('focusin', onFocus, true);
        window.addEventListener('contextmenu', rememberSelection, true);
        window.addEventListener('input', clearSelection, true);
        window.addEventListener('click', onClick, true);
        window.addEventListener('submit', api.onSubmit, true);
        window.addEventListener('pagehide', () => {
            clearSelection();
            receipts.leave();
        }, true);
    };

    // Kept for upstream password-change callers. Never fall back to the
    // second or last input just because of its position.
    api.getNewPassword = fields => choosePassword(Array.from(fields || []), 'change')?.password || '';
    return api;
})();

kpxcForm.formButtonQuery = 'button[type=button], button[type=submit], input[type=button], input[type=submit], button:not([type]), div[role=button]';
kpxcForm.savedForms = [];

// Returns true if form has been already saved
kpxcForm.formIdentified = function(form) {
    return kpxcForm.savedForms.some(f => f.form === form);
};

// Get the form submit button instead if action URL is same as the page itself
kpxcForm.getFormSubmitButton = function(form) {
    if (!form || !form.action || typeof form.action !== 'string') {
        return;
    }

    const hasPasswordClassOrId = (button) => button
        && (button?.classList.value?.toLowerCase()?.includes('password')
            || button?.id?.toLowerCase()?.includes('password'));
    const action = kpxc.submitUrl || form.action;

    // Check if the site needs a special handling for retrieving the form submit button
    const exceptionButton = kpxcSites.formSubmitButtonExceptionFound(form);
    if (exceptionButton) {
        return exceptionButton;
    }

    if (action.includes(document.location.origin + document.location.pathname)) {
        for (const i of form.elements) {
            if (i.type === 'submit') {
                return i;
            }
        }
    }

    // Try to find another button. Select the last one.
    // If any formaction overriding the default action is set, ignore those buttons.
    const buttons = Array.from(form.querySelectorAll(kpxcForm.formButtonQuery)).filter(
        b => !b.getAttribute('formAction')
    );
    if (buttons.length > 0) {
        const lastButton = buttons.at(-1);
        // Accept button if it has no indication for password
        if (!hasPasswordClassOrId(lastButton)) {
            return buttons.at(-1);
        }
    }

    // Try to find similar buttons outside the form which are added via 'form' property
    for (const e of form.elements) {
        const isSubmitButton = matchesWithNodeName(e, 'BUTTON')
            && (e.type === 'button' || e.type === 'submit' || e.type === '');
        const isInputButton = matchesWithNodeName(e, 'INPUT') && (e.type === 'button' || e.type === 'submit');
        if ((isSubmitButton || isInputButton) && !hasPasswordClassOrId(e)) {
            return e;
        }
    }

    logDebug('No form submit button found.');
    return undefined;
};

// Form metadata is used for normal fill and icons. Submission is captured
// once, independently of asynchronous detection or database readiness.
kpxcForm.initForm = function(form, credentialFields) {
    if (!kpxcForm.formIdentified(form) && (credentialFields.password || credentialFields.username)) {
        kpxcForm.saveForm(form, credentialFields);
        kpxcUI.pageObserver.observe(form, OBSERVER_OPTIONS);
    }
};

// Save form to Object array
kpxcForm.saveForm = function(form, combination) {
    kpxcForm.savedForms.push({
        form: form,
        username: combination.username,
        password: combination.password,
        totp: combination.totp,
        totpInputs: Array.from(form.elements).filter(
            e => matchesWithNodeName(e, 'INPUT') && kpxcTOTPIcons.isValid(e),
        ),
        passwordInputs: Array.from(form.elements).filter(
            e => matchesWithNodeName(e, 'INPUT') && e.type === 'password',
        )
    });
};
