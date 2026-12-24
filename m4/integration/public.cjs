'use strict';

// Also preloaded by the independent watch process. The only mocked network
// boundary is the public GitHub response. Keep poll, persistence and C-008 real.
const { fixture, repository, branch } = require('../observer/fixture.cjs');
const { fetch: fixtureFetch } = fixture(Date.now() - 1000).faults();
if (process.argv[2] === 'watch') globalThis.fetch = fixtureFetch;
module.exports = { repository, branch, fixtureFetch };
