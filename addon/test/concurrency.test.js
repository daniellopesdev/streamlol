const test = require('node:test');
const assert = require('node:assert/strict');

process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
process.env.UPSTASH_REDIS_REST_TOKEN = 'test';

// In-memory stand-in for Upstash: every command is asynchronous, each one is atomic.
const memory = new Map();
const tick = () => new Promise((resolve) => setTimeout(resolve, 2));
class Redis {
    async get(key) { await tick(); return structuredClone(memory.get(key) ?? null); }
    async mget(...keys) { await tick(); return keys.map((key) => structuredClone(memory.get(key) ?? null)); }
    async set(key, value, options = {}) {
        await tick();
        if (options.nx && memory.has(key)) return null;
        memory.set(key, structuredClone(value));
        return 'OK';
    }
    async eval(script, [libraryKey, revisionKey], [expected, value]) {
        await tick();
        if (String(memory.get(revisionKey) ?? '') !== String(expected)) return 0;
        memory.set(libraryKey, JSON.parse(value));
        memory.set(revisionKey, (memory.get(revisionKey) || 0) + 1);
        return 1;
    }
}
const upstash = require.resolve('@upstash/redis');
require.cache[upstash] = { id: upstash, filename: upstash, loaded: true, exports: { Redis } };

function serverInstance() {
    delete require.cache[require.resolve('../src/store')];
    return require('../src/store');
}

test('edits saved at the same time by several server instances are all kept', async () => {
    const instances = Array.from({ length: 4 }, serverInstance);
    const token = instances[0].createToken();
    await instances[0].update(token, () => {});
    await Promise.all(instances.map((store, index) => store.update(token, (library) => {
        library.films[`tt000${index}`] = { imdbId: `tt000${index}` };
    })));
    assert.equal(Object.keys((await instances[0].load(token)).films).length, 4);
});

test('libraries saved before revisions existed can still be edited', async () => {
    const store = serverInstance();
    const token = store.createToken();
    memory.set(`streamlol:library:${token}`, { films: { tt0001: { imdbId: 'tt0001' } } });
    await store.update(token, (library) => { library.films.tt0002 = { imdbId: 'tt0002' }; });
    assert.deepEqual(Object.keys((await store.load(token)).films), ['tt0001', 'tt0002']);
});

test('only one server instance claims a background job', async () => {
    const [first, second] = [serverInstance(), serverInstance()];
    const claims = await Promise.all([first.claim('sync:a', 1000), second.claim('sync:a', 1000)]);
    assert.deepEqual(claims.sort(), [false, true]);
});
