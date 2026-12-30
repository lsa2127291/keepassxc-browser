'use strict';

(() => {
    const root = document.getElementById('recovery');
    const port = chrome.runtime.connect({ name: 'registration-panel' });
    let timer;
    let notice = '';
    let closed = false;
    const labels = {
        locked: [ '密码库已锁定。在 KeePassXC 中解锁后再核对。', '解锁', 'unlock' ],
        disconnected: [ '连接已断开。请启动 KeePassXC 后重连。', '重连', 'reconnect' ],
        unpaired: [ '请先为当前库建立浏览器关联。', '前往关联', 'associate' ],
        denied: [ '访问被拒绝。请检查本机消息权限和桌面端访问授权。', '重新检查', 'refresh' ],
        uncertain: [ '无法核实关联或条目，请先在桌面端核查。', '再核对', 'refresh' ],
        checking: [ '正在核对连接与条目，请留意 KeePassXC 弹窗。' ]
    };
    const notices = {
        matched: '当前库已查到匹配条目。文件保存和设备同步请在桌面端另行确认。',
        changed: '未执行操作。目标、授权或期限可能已变化，请重新核对。',
        account: '账号未更改。请检查输入或列表中是否已有相同记录。'
    };
    const kinds = { register: '注册', login: '登录', change: '修改密码', reset: '重置密码', manual: '主动保存' };
    const results = { success: '网站已确认成功', challenge: '等待二次验证', unconfirmed: '待确认' };
    const issues = {
        conflict: [ '合并冲突', '请在同步 PR 中解决冲突，再运行检查。' ],
        checks: [ '构建或检查未通过', '请查看检查结果，修复后重新运行。' ],
        sync: [ '同步失败', '请核对同步任务、上游版本和本机更新程序。' ],
        install: [ '安装失败', '请按本机恢复说明核对安装包和目录。' ],
        recovery: [ '待恢复', '请按本机恢复说明重启浏览器或重新加载扩展，再核实版本、关联和填充。' ],
        repair: [ '请检查桌面连接', '请启动 KeePassXC，检查浏览器集成和关联后重连。' ],
        stopped: [ '任务未运行', '超过 24 小时没有核实到计划检查，请查看 GitHub Actions。' ],
        unreachable: [ '更新源不可达／限流', '已连续 24 小时无法核实，请检查网络或等待限流解除。' ],
        offline: [ '待联网核对', '联网或限流解除后将自动重试。' ],
        approval: [ '待批准', '请在 GitHub 或本机核对变更和权限后再批准。' ],
        installable: [ '待安装', '新版已通过校验，浏览器正常退出后将自动安装。' ]
    };

    // Public maintenance text lives after both credential sections. Updates
    // never clear a form, steal focus or interrupt the recovery countdown.
    function maintenance(view) {
        const section = document.getElementById('maintenance');
        const header = element('header');
        header.append(element('h2', '扩展维护'), element('span', '本机版本 ' + chrome.runtime.getManifest().version));
        const checked = view?.checkedAt;
        const time = element('time', '最近检查　' + (Number.isSafeInteger(checked) ?
            new Date(checked).toLocaleString('zh-CN', { hour12: false }) : '尚未核实'));
        if (Number.isSafeInteger(checked)) {
            time.dateTime = new Date(checked).toISOString();
        }
        section.replaceChildren(header, time);
        if (!view) {
            section.append(element('p', '尚未收到维护状态，请检查本机更新程序和原生消息配置。'));
        }
        for (const { code, url } of view?.issues || []) {
            const [ title, hint ] = issues[code];
            const row = element('p');
            row.dataset.code = code;
            row.append(element('strong', title), element('span', hint));
            if (url) {
                const a = element('a', url.includes('/pull/') ? '查看 PR' : '查看运行详情');
                a.href = url;
                a.target = '_blank';
                a.rel = 'noopener noreferrer';
                row.append(a);
            }
            section.append(row);
        }
        section.hidden = false;
    }

    function element(tag, text, cls) {
        const node = document.createElement(tag);
        if (text) {
            node.textContent = text;
        }
        if (cls) {
            node.className = cls;
        }
        return node;
    }

    function button(text, action, primary = false) {
        const node = element('button', text, primary ? 'primary' : '');
        node.type = 'button';
        node.addEventListener('click', event => {
            if (event.isTrusted && node.isConnected && !node.disabled) {
                node.disabled = true;
                action();
            }
        });
        return node;
    }

    function clear() {
        clearInterval(timer);
        root.replaceChildren();
        root.hidden = true;
    }

    // A connection change also invalidates the ordinary login list in the
    // same popup. Late fill replies must not repopulate that old view.
    function revokeLogins() {
        root.dataset.revoked = 'true';
        for (const id of [ 'login-list', 'associated-identifier', 'unassociated-identifier' ]) {
            document.getElementById(id)?.replaceChildren();
        }
        const filter = document.getElementById('login-filter');
        if (filter) {
            filter.value = '';
        }
    }

    function unavailable() {
        clear();
        revokeLogins();
        root.hidden = false;
        root.append(element('p', '暂时无法核对，请重新打开工具栏面板。'));
    }

    function request(action, fields = {}) {
        if (closed) {
            return;
        }
        if (action === 'associate') {
            chrome.runtime.sendMessage({ action: 'associate' }).then(() => request('refresh'), unavailable);
        } else {
            try {
                port.postMessage({ action, ...fields });
            } catch (_closed) {
                unavailable();
            }
        }
    }

    function advice(item) {
        if (item.conflict) {
            return '网站反馈互相矛盾，请自行核实本次操作。';
        }
        if (item.corrected) {
            return '账号已修正，请重新核实账号和本次提交的密码。';
        }
        if (!item.username) {
            return '未能唯一确定账号。请补全账号或确认确实无需账号。';
        }
        if (item.manual) {
            return '已查到账密相符的条目。请在桌面端核实具体条目后再移除暂存。';
        }
        if (item.suggestion === 'add') {
            return '建议新增。网站已确认成功，当前库未查到可见的同名账号。';
        }
        if (item.suggestion === 'update') {
            return '建议更新。网站已确认成功，按原站查询返回一个同名账号，密码与本次不同。';
        }
        if (item.targets.length > 1) {
            return '有多个同名条目。请对照桌面端，按 UUID 选择目标。';
        }
        if (item.result === 'challenge') {
            return '验证仍在进行，倒计时继续。可先完成验证，也可在此自行核实。';
        }
        if (item.result !== 'success') {
            return '网站结果待确认。请先自行核实账号和密码。';
        }
        return '没有唯一的更新建议。请在桌面端核对原站和目标条目。';
    }

    function account(item, card, actions) {
        const line = element('div', null, 'account-line');
        line.append(element('bdi', item.username || '未填写账号', 'account'));
        if (item.canCorrect) {
            line.append(button(item.username ? '修改账号' : '补全账号', () => {
                request('select', { token: item.token, uuid: null });
                const field = element('input');
                field.type = 'text';
                field.autocomplete = 'off';
                field.spellcheck = false;
                field.autocapitalize = 'off';
                field.value = item.username;
                field.setAttribute('aria-label', '账号');
                const apply = button('应用并重新核对', () => {
                    if (Date.now() < item.expiresAt) {
                        request('correct', { token: item.token, username: field.value });
                    }
                }, true);
                apply.disabled = true;
                field.addEventListener('input', event => {
                    apply.disabled = !event.isTrusted || !field.value.trim() || field.value === item.username;
                });
                line.replaceChildren(field);
                actions.replaceChildren(apply, button('取消修改', () => request('refresh')));
                field.focus();
            }));
        }
        card.append(line);
        if (item.fromStep && !item.corrected) {
            card.append(element('div', '账号来自同一页面流程的上一步，请复核。', 'status'));
        }
    }

    function confirmation(item, target, container) {
        const { token, phase } = item;
        const action = target?.action || 'add';
        const uuid = target?.uuid ?? null;
        const fields = { token, uuid };
        const inputs = [];
        const names = { verify: '核实并移除', add: '确认新增', update: '确认更新' };
        const submit = button(names[action], () => {
            if (Date.now() < item.expiresAt && inputs.every(input => input.checked)) {
                for (const control of container.querySelectorAll('input, button')) {
                    control.disabled = true;
                }
                request(action, fields);
            }
        }, true);
        submit.disabled = true;
        function check(key, text) {
            const label = element('label');
            const input = element('input');
            input.type = 'checkbox';
            input.autocomplete = 'off';
            input.dataset.check = key;
            inputs.push(input);
            input.addEventListener('change', event => {
                if (input.isConnected && event.isTrusted) {
                    fields[key] = input.checked;
                }
                submit.disabled = !event.isTrusted || !inputs.every(box => box.checked && fields[box.dataset.check]);
            });
            label.append(input, element('span', text));
            container.append(label);
        }

        if (action === 'verify') {
            check('checked', '我已在桌面核实所选 UUID、所属库、原站和端口、账号与密码均相符，且没有引用');
            container.append(element('p', '仅重新查询并移除匹配的暂存，不会写入。', 'status'));
        } else {
            if (action === 'update') {
                check('checked', '我已核实本次新密码，并已核对所选条目的 UUID');
            } else if (item.kind === 'register') {
                check('checked', '我已核实注册成功，并在桌面核对了目标库、原站账号和重复条目');
            } else {
                check('checked', '我已核实本次账号和密码，并在桌面核对了目标库、原站和重复条目');
            }
            if (item.canSeparate && action === 'add') {
                check('separate', '我已检查同名条目，仍要新增独立条目');
            }
            if (!item.username) {
                check('blankChecked', '我确认这个条目的账号应为空');
            }
            if (target?.needsCheck || (action === 'add' && item.needsCheck)) {
                check('desktopChecked', action === 'update' ?
                    '我已在桌面核实所选 UUID、所属库、原站和端口、账号及写权限，用户名和密码均无引用' :
                    '我已在桌面核实原站和端口、所属库及写权限，已排除引用和重复条目');
            }
            if (phase === 'failed') {
                check('resolved', '我已排除故障');
                check('notWritten', '我已核实上次没有写入');
            }
        }
        if (item.multiple) {
            check('databaseChecked', '我已核实上述关联库。如弹出选库框，我会再次核对目标库');
        }
        container.append(submit);
    }

    function choices(item, actions) {
        const confirm = element('div', null, 'confirmation');
        if (item.canAdd) {
            actions.append(element('p', '可见结果可能不完整。请检查桌面端，避免重复新增。', 'status'), confirm);
            confirmation(item, null, confirm);
            return;
        }
        const group = element('fieldset');
        group.append(element('legend', '选择一个目标'));
        let available = false;
        const option = (choice, text) => {
            available = true;
            const label = element('label', null, 'choice');
            const radio = element('input');
            radio.type = 'radio';
            radio.autocomplete = 'off';
            radio.name = 'choice-' + item.token;
            radio.value = choice.uuid || '';
            radio.addEventListener('change', event => {
                if (!event.isTrusted || !radio.isConnected || !radio.checked) {
                    return;
                }
                confirm.replaceChildren();
                request('select', { token: item.token, uuid: choice.uuid ?? null });
                confirmation(item, choice, confirm);
            });
            label.append(radio, text);
            group.append(label);
        };

        for (const target of item.targets) {
            const text = element('span');
            const label = target.action === 'verify' ? '核实匹配' : target.action === 'update' ? '更新' : '不可选';
            text.append(element('bdi', [ label, target.group, target.name || '未命名条目' ].filter(Boolean).join(' · ')),
                element('bdi', 'UUID ' + target.uuid, 'identifier'));
            if (target.action) {
                option(target, text);
            } else {
                group.append(text);
            }
        }
        if (item.canSeparate) {
            option({ action: 'add' }, element('span', '另行新增独立条目'));
        }
        if (item.targets.length) {
            actions.append(group, confirm);
        }
        if (!available && item.uuid) {
            actions.append(element('p', '未核实原 UUID 的目标条目。请检查是否被删除或更改，不能转为新增。', 'notice'));
        }
    }

    function row(item) {
        const { token, phase } = item;
        const card = element('article');
        card.dataset.kind = item.kind;
        card.dataset.result = item.result;
        card.dataset.phase = phase;
        const details = element('div', null, 'details');
        const clock = element('time');
        clock.dataset.deadline = item.expiresAt;
        details.append(element('span', kinds[item.kind], 'kind'), element('span', results[item.result], 'result'),
            new Date(item.at).toLocaleTimeString(), clock);
        card.append(details, element('strong', item.origin));
        for (const origin of item.topOrigins) {
            if (origin !== item.origin) {
                card.append(element('div', '外层页面 ' + origin, 'status'));
            }
        }
        if (item.attemptCount > 1) {
            card.append(element('div', '相同内容共 ' + item.attemptCount + ' 次，首次暂存于 ' +
                new Date(item.createdAt).toLocaleTimeString(), 'status'));
        }
        const actions = element('div', null, 'actions');
        account(item, card, actions);
        if (item.uuid) {
            card.append(element('bdi', '原目标 UUID ' + item.uuid, 'identifier'));
        }
        if (phase === 'unknown') {
            card.append(element('p', '写入待核实。请先检查桌面弹窗，再核对。不会重复发送。', 'notice'));
        } else if (phase === 'failed') {
            card.append(element('p', 'KeePassXC 明确报告写入失败。请先在桌面端检查写权限和目标库。', 'notice'));
        }
        if (phase === 'waiting' || phase === 'intent') {
            card.append(element('p', '等待 KeePassXC 确认，请先查看桌面弹窗。', 'notice'));
        } else if (item.wrongDatabase) {
            card.append(element('p', '当前库已改变。请切回原库，再核对上次写入。', 'notice'));
        } else if (item.blocked) {
            card.append(element('p', '无法核实条目。请在桌面端检查访问授权、引用关系、网址与所属库，再核对。', 'notice'));
        } else {
            if (phase !== 'unknown' || item.manual) {
                card.append(element('p', advice(item), 'notice'));
            }
            if (item.needsCheck) {
                card.append(element('p', '桌面端未提供完整网址、所属库或引用信息。请在 KeePassXC 中逐项核查。', 'status'));
            }
            choices(item, actions);
        }
        card.append(actions);
        const footer = element('footer');
        if (!item.extended) {
            footer.append(button('延长 10 分钟', () => request('extend', { token })));
        } else {
            footer.append(element('span', '已延长一次', 'status'));
        }
        const inFlight = [ 'waiting', 'unknown', 'intent' ].includes(phase);
        if (inFlight) {
            card.append(element('p', '移除暂存无法撤回已交给桌面端的请求。', 'status'));
        }
        footer.append(button(inFlight ? '已核查，移除暂存' : '放弃', () => request('discard', { token })));
        card.append(footer);
        return card;
    }

    function render(view) {
        clear();
        if (view.expires?.some(end => end <= Date.now())) {
            request('sync');
            return;
        }
        root.hidden = !view.count && !view.failed && !notice;
        if (root.hidden) {
            return;
        }
        if (notice) {
            root.append(element('p', notice, 'notice'));
        }
        if (view.failed) {
            root.append(element('p', '本次未暂存，请在原输入框仍有内容时重试。', 'notice'),
                button('关闭提示', () => request('dismiss')));
        }
        if (!view.count) {
            return;
        }
        const header = element('header');
        header.append(element('h2', '待保存 · ' + view.count));
        root.append(header);
        if (view.status === 'ready') {
            header.append(button('再核对', () => {
                clear();
                request('refresh');
            }));
            const database = element('div', null, 'database');
            database.append(element('bdi', '关联库 ' + view.name), element('bdi', view.fingerprint, 'identifier'));
            root.append(database, element('p', (view.multiple ? '检测到多个关联。' : '') +
                '关联名不代表文件名，也不能指定写入库。请核对桌面选库框。密码已隐藏。', 'status'));
            for (const item of view.rows) {
                root.append(row(item));
            }
            const tools = element('footer', null, 'clear-mode');
            tools.append(button('清空本模式', () => {
                tools.replaceChildren(element('p', '将移除本模式列表中的全部暂存。已交给桌面端的操作仍可能完成。'),
                    button('确认清空本模式', () => request('clear', { token: view.clearToken, checked: true })),
                    button('取消清空', () => request('refresh')));
            }));
            root.append(tools);
        } else {
            const clock = element('time');
            clock.dataset.deadline = Math.min(...view.expires);
            header.append(clock);
            const [ text, label, action ] = labels[view.status] || labels.uncertain;
            if (view.status === 'checking' && (view.waiting || view.unknown)) {
                if (view.waiting) {
                    root.append(element('p', '等待 KeePassXC 确认，请先查看桌面弹窗。', 'notice'));
                }
                if (view.unknown) {
                    root.append(element('p', '写入待核实。请先检查桌面弹窗，再核对。不会重复发送。', 'notice'));
                }
            } else {
                root.append(element('p', text));
            }
            if (action) {
                root.append(button(label, () => request(action), true));
            }
        }
        function tick() {
            for (const clock of root.querySelectorAll('time')) {
                const left = Math.ceil((Number(clock.dataset.deadline) - Date.now()) / 1000);
                if (left <= 0) {
                    clear();
                    request('sync');
                    return;
                }
                clock.textContent = '剩余 ' + Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0');
            }
        }
        timer = setInterval(tick, 250);
        tick();
    }

    function closeView() {
        closed = true;
        clear();
        revokeLogins();
    }

    port.onDisconnect.addListener(closeView);
    window.addEventListener('pagehide', () => {
        closeView();
        port.disconnect();
    });
    port.onMessage.addListener(async msg => {
        if (closed) {
            return;
        }
        if (msg.event === 'bind') {
            const { id } = await chrome.windows.getCurrent();
            history.replaceState(null, '', '?view=' + msg.challenge + '&window=' + id);
            request('open', { windowId: id });
        } else if (msg.event === 'maintenance') {
            maintenance(msg.view);
        } else if (msg.event === 'refresh') {
            clear();
            if (msg.result === 'connection') {
                revokeLogins();
            }
            notice = notices[msg.result] || '';
            request('sync');
        } else if (msg.event === 'view') {
            if ([ 'locked', 'unpaired', 'disconnected', 'denied', 'uncertain' ].includes(msg.status)) {
                revokeLogins();
            }
            render(msg);
        } else {
            unavailable();
        }
    });
})();
