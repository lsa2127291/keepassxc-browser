'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual: same } = require('node:util');
const { check, gitId, publicOnly, sha256 } = require('./archive.cjs');

const ROOT = path.resolve(__dirname, '../..');
const LAB = 'm3-lab/keepassxc-browser';
const BRANCH = 'master';
const WORKFLOW = '.github/workflows/m3-release.yml';
const OID = /^[0-9a-f]{40}$/;
const FORMAT = 'C-007/m3-rehearsal/v1';
const encode = data => Buffer.from(JSON.stringify(data) + '\n');

function read(file, max = 65536) {
    const stat = fs.lstatSync(file);
    check(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= max, 'invalid-file');
    return fs.readFileSync(file);
}

function contains(dir, file) {
    const relative = path.relative(dir, file);
    return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

function delivery(merge, release, stage) {
    return {
        lab: { merge, release, stage },
        production: { merge: 'disabled', distribution: 'disabled' },
        devices: ['MacBook', 'Windows-PC', 'Windows-HC'].map(device => ({
            device, installation: 'not-installed', verification: 'not-verified'
        }))
    };
}

// The lab is always synthetic. A GitHub run also has a separately pinned
// controller identity. Local runs never claim GitHub protection or approval.
function controller(repository, repositoryId, commit, branch) {
    const workflowSha256 = sha256(read(path.join(ROOT, WORKFLOW)));
    if (repository === LAB) return { kind: 'local', repository: LAB, branch: BRANCH, workflow: WORKFLOW, workflowSha256 };
    const id = typeof repositoryId === 'string' && /^[1-9]\d*$/.test(repositoryId) ? Number(repositoryId) : repositoryId;
    check(/^[\w.-]+\/[\w.-]+$/.test(repository) && Number.isSafeInteger(id) && id > 0 &&
        typeof branch === 'string' && /^(?!m3\/)[\w.-]+(?:\/[\w.-]+)*$/.test(branch) && !branch.includes('..') &&
        OID.test(commit) && repository !== 'keepassxreboot/keepassxc-browser', 'controller');
    return { kind: 'github', repository, repositoryId: String(id), branch, commit,
        workflow: WORKFLOW, workflowSha256, event: 'workflow_dispatch', environment: 'm3-rehearsal' };
}

function evidence(e) {
    require('../gate.cjs').assertEvidence(e);
    check(e.repository === LAB && e.branch === BRANCH && e.head === e.upstream &&
        [e.base, e.head, e.commit, e.tree].every(x => OID.test(x)) && e.sensitive.length === 0 && e.approval === null,
    'lab-only');
}

// Rebuild the Git root and commit using only a synthetic merge object,
// the root's sibling object IDs and the extension tree computed from ZIP bytes.
function sourceProof(e, git, bundle) {
    const { merge, root } = git;
    check(same(Object.keys(git).sort(), ['merge', 'root']) &&
        root.every(item => Array.isArray(item) && item.length === 3), 'source-schema');
    const prefix = 'tree ' + e.tree + '\nparent ' + e.base + '\nparent ' + e.head + '\n';
    const tail = merge.slice(prefix.length).split('\n');
    check(merge.startsWith(prefix) && gitId('commit', Buffer.from(merge)) === e.commit &&
        tail.length === 5 && tail[0].startsWith('author ') && tail[1].startsWith('committer ') &&
        tail.slice(0, 2).every(line => /^\w+ M3 trial <gate@example\.invalid> \d+ [+-]\d{4}$/.test(line)) &&
        !tail[2] && tail[3] === 'M3 isolated trial' && !tail[4], 'merge-object');
    const records = root.map(([mode, name, hash]) => {
        check(['40000', '100644', '100755'].includes(mode) && /^[.\w-]+$/.test(name) && OID.test(hash), 'root-record');
        return Buffer.concat([Buffer.from(mode + ' ' + name + '\0'), Buffer.from(hash, 'hex')]);
    });
    const ext = root.filter(([, name]) => name === 'keepassxc-browser');
    check(gitId('tree', Buffer.concat(records)) === e.tree &&
        same(ext, [['40000', 'keepassxc-browser', bundle.extensionTree]]), 'source-tree');
    check(bundle.archiveSha256 === e.archiveSha256, 'tested-archive');
    publicOnly(encode(git));
}

function anchorFor(proof, publicKey) {
    const { serial, issuer, evidence: e } = proof;
    return { format: FORMAT, serial, issuer, repository: e.repository, branch: e.branch,
        version: e.version, upstream: e.upstream, commit: e.commit, tree: e.tree,
        archiveSha256: e.archiveSha256, evidenceSha256: sha256(encode(e)), publicKey };
}

module.exports = { ROOT, LAB, BRANCH, WORKFLOW, FORMAT, OID, read, contains, encode,
    delivery, controller, evidence, sourceProof, anchorFor };
