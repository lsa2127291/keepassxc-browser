'use strict';

const { OFFICIAL, check, isId, isSha, SyncError } = require('./github.cjs');
const history = require('./history.json');

const tagPattern = /^v?(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){1,3}$/;
const version = tag => tag.replace(/^v/, '');
const validTag = tag => typeof tag === 'string' && tagPattern.test(tag) &&
    version(tag).split('.').every(part => Number(part) < 65536);
const headRef = tag => 'm3/upstream-' + version(tag);
const key = tag => version(tag).split('.').concat('0', '0').slice(0, 4).map(Number);

function compare(a, b) {
    const x = key(a);
    const y = key(b);
    for (let i = 0; i < 4; i++) {
        if (x[i] !== y[i]) return x[i] - y[i];
    }
    return 0;
}

class TagChanged extends SyncError {
    constructor(tag, expected, observed) {
        super('upstream-tag-changed');
        this.evidence = { tag, expected, observed };
    }
}

function stable(value) {
    return value?.draft === false && value.prerelease === false && isId(value.id) &&
        validTag(value.tag_name) && typeof value.published_at === 'string' &&
        Number.isFinite(Date.parse(value.published_at));
}

// Release.target_commitish can be a moving branch. Only a peeled git commit is usable.
async function peel(api, tag) {
    check(validTag(tag), 'invalid-release-tag');
    const ref = await api.call(OFFICIAL + '/git/ref/tags/' + tag);
    check(ref?.ref === 'refs/tags/' + tag, 'wrong-tag-ref');
    let object = ref.object;
    const seen = new Set();
    while (object?.type === 'tag') {
        check(isSha(object.sha) && !seen.has(object.sha) && seen.size < 8, 'invalid-annotated-tag');
        seen.add(object.sha);
        const next = await api.call(OFFICIAL + '/git/tags/' + object.sha);
        check(next?.sha === object.sha, 'wrong-tag-object');
        object = next.object;
    }
    check(object?.type === 'commit' && isSha(object.sha), 'not-a-tagged-commit');
    return object.sha;
}

async function confirm(api, entry) {
    const item = await api.call(OFFICIAL + '/releases/tags/' + entry.tag);
    check(stable(item) && item.tag_name === entry.tag, 'release-not-stable');
    const observed = await peel(api, entry.tag);
    if (observed !== entry.commit) throw new TagChanged(entry.tag, entry.commit, observed);
}

async function inspectReleases(api, entries) {
    const releases = await api.pages(OFFICIAL + '/releases');
    const tags = new Map();
    // The tags endpoint returns peeled commit SHAs, including for annotated tags.
    // Audit every pinned tag even if its release was removed, hidden or demoted.
    for (const row of await api.pages(OFFICIAL + '/tags')) {
        if (!validTag(row?.name)) continue;
        check(isSha(row.commit?.sha), 'invalid-tag-list');
        const previous = tags.get(row.name);
        if (previous && previous !== row.commit.sha) throw new TagChanged(row.name, previous, row.commit.sha);
        tags.set(row.name, row.commit.sha);
    }
    const known = new Map(Object.entries(history));
    const commits = new Set(known.values());
    for (const entry of entries) {
        known.set(entry.tag, entry.commit);
        // A reservation or a skipped alias pins the tag for drift detection,
        // but neither proves that its commit was submitted. A pending POST might have succeeded.
        if (entry.status !== 'reserved' && entry.status !== 'skipped') commits.add(entry.commit);
    }
    const byVersion = new Map();
    let highest = '1.10.5.1';
    for (const [ tag, expected ] of known) {
        const observed = tags.get(tag) || null;
        if (expected !== observed) throw new TagChanged(tag, expected, observed);
        if (compare(tag, highest) > 0) highest = tag;
        const id = key(tag).join('.');
        const previous = byVersion.get(id);
        if (previous && previous !== expected) throw new TagChanged(tag, previous, expected);
        byVersion.set(id, expected);
    }

    const additions = [];
    const stableTags = [ ...new Set(releases.filter(stable).map(r => r.tag_name)) ];
    stableTags.sort((a, b) => compare(b, a) || a.localeCompare(b, 'en'));
    for (const tag of stableTags) {
        if (known.has(tag)) continue;
        const commit = await peel(api, tag);
        if (commit !== tags.get(tag)) throw new TagChanged(tag, tags.get(tag) || null, commit);
        const id = key(tag).join('.');
        const previous = byVersion.get(id);
        if (previous && previous !== commit) throw new TagChanged(tag, previous, commit);
        byVersion.set(id, commit);
        const newer = compare(tag, highest) > 0;
        if (newer) highest = tag;
        // Observe all versions, but only propose the greatest new numeric version.
        const status = newer && !commits.has(commit) ? 'candidate' : 'skipped';
        additions.push({ tag, version: version(tag), commit, status });
        commits.add(commit);
    }
    return { highest, additions };
}

module.exports = { TagChanged, validTag, version, headRef, compare, inspectReleases, confirm };
