'use strict';
const { check, hash, suites } = require('./policy.cjs');

// Hash of JSON.stringify(sorted test titles) in the protected baseline. Empty files,
// replacement tests, extra skip directives or a changed inventory require maintainer review.
const inventory = {
    m1: 'f3fdbe0525585d900b0c9b73a9e5d408058f04d51ef02eebe25a58c1b0d8e93d',
    m2: '63f9c0a9a31dfd15555417024507f46f9e4abeb2aeab098043a0912b04b7fd0f',
    m4: 'c3373a5aa5e4c04ecb279815282aac1abe4a1cf0cce1848599d8fee84a3ea67f'
};
const swift = 'Swift classifier requires consistent console records and the kernel confirms only a reaped test child';
function contracts(name, text, platform) {
    const count = suites[name];
    const excluded = name === 'm2' && platform === 'linux' ? 1 : 0;
    const rows = [ ...text.matchAll(/^ok (\d+) - (.+)$/gm) ];
    const names = rows.map(([ , n, title ], i) => {
        check(Number(n) === i + 1, 'test numbering');
        return excluded && title === swift + ' # SKIP' ? swift : title;
    });
    check(!/^not ok /m.test(text) && rows.length === count && hash(JSON.stringify(names.sort())) === inventory[name] &&
        (name !== 'm4' || (text.startsWith('TAP version 13\n') && !/ # (?:SKIP|TODO)\b/i.test(text) &&
            (text.match(/^1\.\./gm) || []).length === 1 && (text.match(/^# tests /gm) || []).length === 1 &&
            /\n# todo 0\n# duration_ms \d+(?:\.\d+)?\n$/.test(text))) &&
        (text.match(/ # SKIP/g) || []).length === excluded &&
        text.includes('\n1..' + count + '\n# tests ' + count + '\n# suites 0\n# pass ' + (count - excluded) +
            '\n# fail 0\n# cancelled 0\n# skipped ' + excluded + '\n# todo 0\n'), 'invalid ' + name + ' TAP results');
    return [ count - excluded, excluded ];
}

function upstream(report) {
    const expected = new Set();
    const names = {
        'content-scripts.spec.ts': [ 'Input field matching tests', 'Search field tests', 'TOTP field tests', 'Password change tests' ],
        'global.spec.ts': [ 'compareVersion', 'matchesWithNodeName', 'siteMatch', 'slashNeededForUrl',
            'trimURL', 'elementsOverlap', 'containsPlaceholder' ].map(fn => 'Test ' + fn + '()'),
        'page.spec.ts': [ 'Test getTopLevelDomainFromUrl()' ]
    };
    for (const browser of [ 'chromium', 'firefox' ]) {
        for (const [ file, titles ] of Object.entries(names)) {
            for (const title of titles) expected.add(JSON.stringify([ browser, file, title ]));
        }
    }
    let passed = 0, skipped = 0;
    function visit(suite) {
        for (const spec of suite.specs || []) {
            for (const t of spec.tests) {
                const skip = spec.file === 'page.spec.ts';
                const r = t.results[0];
                const status = skip ? 'skipped' : 'passed';
                check(expected.delete(JSON.stringify([ t.projectName, spec.file, spec.title ])) &&
                    t.projectName === t.projectId && t.results.length === 1 && t.expectedStatus === status &&
                    t.status === (skip ? 'skipped' : 'expected') && r.status === status && r.retry === 0 &&
                    !r.error && !r.errors.length && (skip ? t.annotations.some(a => a.type === 'skip') : r.workerIndex >= 0),
                'unexpected Playwright case');
                if (skip) skipped++;
                else passed++;
            }
        }
        for (const child of suite.suites || []) visit(child);
    }
    visit(report);
    const { stats } = report;
    check(!expected.size && !report.errors.length && stats.expected === passed && stats.skipped === skipped &&
        stats.unexpected === 0 && stats.flaky === 0, 'incomplete Playwright report');
    return [ passed, skipped ];
}

function whole(name, text) {
    const rows = text.trim().split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
    if (name === 'integration') {
        const groups = 'updates correction blocked readback withdrawal ordering privacy quiet throttle manual waiting recovery fallback'.split(' ');
        check(rows.length === groups.length && rows.every((r, i) => r.stage === groups[i] && r.pass === true &&
            r.errors === 0 && r.leaks === 0 && r.submissions === [ 2, 1, 1, 1, 4, 7, 2, 2, 6, 0, 1, 1, 1 ][i] &&
            r.writes === [ 1, 2, 0, 1, 0, 0, 0, 0, 0, 1, 1, 1, 0 ][i]), 'integration groups');
        return [ rows.length ];
    }
    if (name === 'chrome') {
        check(rows.length === 2 && rows.every((r, i) => r.cold === Boolean(i) && r.rounds === 30 &&
            r.original === 6 && r.writes === 28 && r.adds === 16) &&
            /^PASS \{ posts: 75, writes: 56, reads: \d+, entries: 32 \}$/m.test(text), 'cold/warm cycles');
        return [ rows[0].rounds + rows[1].rounds ];
    }
    if (name === 'privacy') {
        const runs = text.split(/^PASS \{/m).slice(1);
        check(runs.length === 2 && [ 'true', 'false' ].every(d => runs.some(s => s.includes('debug: ' + d + ',') &&
            /posts: 17,\s+writes: 0,\s+afterReload: 0,\s+consoleHits: 0,\s+lockedDOMHits: 0,/.test(s) &&
            (s.match(/remaining: 0,/g) || []).length === 3 && s.includes('versionChanged: true'))), 'privacy runs');
        return [ runs.length ];
    }
    check(name === 'forms' && /^PASS AC-019\/021\/022 \{ interactions: 30, candidates: 22, receipts: 6, frameSelections: 16, frameManual: 8, frameShortcuts: 8, writes: 0, consoleLeaks: 0, nativeMenuClick: false \}$/.test(text.trim().replace(/\s+/g, ' ')), 'form matrix');
    return [ 30 ];
}

module.exports = { contracts, upstream, whole };
