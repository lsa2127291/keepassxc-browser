'use strict';
const { createHash } = require('node:crypto');
const path = require('node:path');
const identity = require('./identity.json');

function extensionId(key) {
    const digest = createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex');
    return digest.slice(0, 32).replace(/./g, c => String.fromCharCode(97 + parseInt(c, 16)));
}

// A preflight may only decline an install. Never change managed settings.
function canLoad(policy) {
    return policy.developerMode === true && policy.unpackedAllowed === true &&
        policy.nativeAllowed === true && policy.officialEnabled === false;
}
function nativeManifest(proxy) {
    if (!path.isAbsolute(proxy)) throw new Error('Expected the absolute path of keepassxc-proxy');
    return {
        name: identity.host,
        description: 'KeePassXC registration recovery (isolated M1)',
        path: proxy,
        type: 'stdio',
        allowed_origins: [`chrome-extension://${identity.id}/`]
    };
}
module.exports = { extensionId, canLoad, nativeManifest, ...identity };
if (require.main === module) {
    process.stdout.write(JSON.stringify(nativeManifest(process.argv[2]), null, 2) + '\n');
}
