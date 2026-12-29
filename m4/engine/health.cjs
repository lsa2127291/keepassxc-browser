'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { check } = require('../../m3/release/archive.cjs');
const { exists, replace } = require('./store.cjs');
const { view: validate } = require('../host.cjs');

const timeout = 60000;

// A timed-out candidate is quarantined once. Its known-good predecessor
// remains pending until actual reload and attestation. A delayed manual
// reload must never cause a cascade through the backup history.
const candidate = state => !state.confirmed && !!state.current &&
    !state.verified.some(item => item.serial === state.current.serial);

function phase(state) {
    if (state.rollback) return 'rollback-pending';
    if (state.recovery) return 'recovery';
    if (!state.current) return 'empty';
    if (state.confirmed) return 'verified';
    return state.runs.some(run => run.ready) ? 'awaiting-verification' : 'awaiting-load';
}

function view(state) {
    const issues = [];
    function add(code) {
        if (!issues.some(i => i.code === code)) issues.push({ code });
    }
    if (state.installError) add('install');
    if (state.recovery) add('recovery');
    if (state.repair) add('repair');
    if (state.pending) add(state.pending.reviewKey === state.approval ? 'installable' : 'approval');
    for (const issue of state.observer?.issues || []) {
        if (issues.length < 128 && !issues.some(i => i.code === issue.code && i.url === issue.url)) issues.push(issue);
    }
    return validate({ issues, checkedAt: state.observer?.checkedAt ?? null });
}

function summary(state) {
    return {
        phase: phase(state), current: state.current, pending: state.pending?.item || null,
        verified: state.verified, quarantined: state.quarantined, view: view(state),
        reviewKey: state.pending?.reviewKey || null, sensitive: state.pending?.sensitive || [],
        ready: !state.unknown && state.runs.some(run => run.ready), waiting: state.runs.some(run => !run.ready),
        rollbacks: state.rollbacks, switches: state.switches, lastFailure: state.lastFailure,
        installedAt: state.installedAt, verifiedAt: state.verifiedAt, unknown: state.unknown
    };
}

function instructions(state) {
    const name = 'RECOVERY.md', file = path.join(state.root, name);
    if (!state.recovery && !state.installError) {
        if (exists(file)) fs.unlinkSync(file);
        return;
    }
    if (!exists(file)) replace(state.root, name, [
        '# 本机维护需要处理',
        '',
        '请从可信的本机更新程序运行 status 查看阶段。请先处理未完成的保存，再正常退出使用此目录的全部 Chrome 配置。',
        '让 watch 保持运行。若已回退文件，请在原配置重启 Chrome，在扩展管理页核对定制 ID、启用状态和稳定目录。',
        '若重启后仍未就绪，请先在所有共享配置中处理完待保存和处理中记录。确认没有待办后，在原配置的扩展管理页找到定制版，点击「重新加载」。',
        '等待 KeePassXC 桌面端通信和原有关联就绪，再新开活动标签页访问隔离测试登录站点，核对实际填充后提交本次启动的复验证据。',
        '若安装包校验失败，请核对独立锚与发布来源。不得复装已隔离的包。未验证前保留此记录。', ''
    ].join('\n'));
}

function fail(state, reason) {
    if (!state.current || state.quarantined.some(item => item.serial === state.current.serial)) return;
    state.quarantined.push(state.current);
    state.verified = state.verified.filter(item => item.serial !== state.current.serial);
    state.rollback = state.verified[0] || null;
    state.lastFailure = reason;
    state.recovery = true;
    state.confirmed = false;
    state.verifiedAt = null;
    state.pending = state.approval = state.ticket = null;
    state.runs = [];
    state.repair = false;
}

// An interval belongs to a real process lifetime and one installed generation.
// It never begins at copy time. Missing/disabled loading conditions break the
// interval. A launch failure is recorded once even if multiple monitors race.
function observe(state, snapshot, report) {
    state.guests = snapshot.guests;
    state.unknown = !!snapshot.unknown;
    if (!state.current || state.rollback || state.quarantined.some(q => q.serial === state.current.serial)) return;
    if (snapshot.unknown) {
        state.runs = state.runs.filter(run => run.ready);
        return;
    }
    if (snapshot.users.some(user => user.disabled)) {
        state.recovery = true;
        state.confirmed = false;
        state.verifiedAt = null;
        state.ticket = null;
    }
    const runs = [];
    for (const user of snapshot.users) {
        if (!user.eligible) continue;
        const run = state.runs.find(r => r.key === user.key && r.start <= snapshot.at) ||
            { key: user.key, start: snapshot.at, ready: false };
        if (candidate(state) && !run.ready && snapshot.at - run.start >= timeout) {
            return fail(state, 'timeout');
        }
        if (report?.type === 'health' && user.sender && report.version === state.current.version) {
            if (!report.ready) return fail(state, 'startup');
            run.ready = true;
            run.desktop = report.desktop;
            if (report.desktop !== 'ok') state.ticket = null;
        }
        runs.push(run);
    }
    state.runs = runs;
    if (state.ticket && !runs.some(run => run.key === state.ticket.key && run.ready)) state.ticket = null;
    if (runs.some(run => run.ready)) state.repair = runs.some(run => run.ready && run.desktop !== 'ok');
}

function verified(state, key, snapshot) {
    const run = state.runs.find(run => run.key === key);
    check(!state.unknown && !state.intent && !state.rollback && run?.ready && !state.quarantined.some(q =>
        q.serial === state.current.serial) && !snapshot.users.some(user => user.disabled) &&
        state.runs.every(other => other.ready && (other === run || other.desktop === 'ok')), 'health');
    run.desktop = 'ok';
    state.verified = [state.current, ...state.verified.filter(q => q.serial !== state.current.serial)].slice(0, 2);
    state.confirmed = true;
    state.recovery = state.repair = false;
    state.verifiedAt = Date.now();
    state.ticket = null;
}

function delay(state, steady) {
    const base = process.platform === 'win32' ? 2500 : 750;
    if (!candidate(state)) return base;
    return Math.min(base, ...state.runs.filter(run => !run.ready).map(run => Math.max(1, run.start + timeout - steady)));
}

module.exports = { observe, fail, verified, view, summary, instructions, delay };
