const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const TOKEN_RE = /^[a-f0-9]{24}$/;
const queues = new Map();
const MAX_SAVE_ATTEMPTS = 12;

// Saves only if nobody else saved since we read. KEYS: library, revision. ARGV: expected revision, library JSON.
const SAVE_IF_UNCHANGED = `
if (redis.call('GET', KEYS[2]) or '') ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2])
redis.call('INCR', KEYS[2])
return 1
`;

let redisClient = null;

function emptyLibrary() {
    return {
        films: {},
        status: {},
        reviews: {},
        lists: [],
        views: [],
        overrides: {},
        settings: { country: 'US', hideViewed: true },
    };
}

function assertToken(token) {
    if (!TOKEN_RE.test(token)) {
        const error = new Error('Invalid token');
        error.status = 404;
        throw error;
    }
}

function fileFor(token) {
    assertToken(token);
    return path.join(DATA_DIR, `${token}.json`);
}

function normalize(parsed) {
    return {
        ...emptyLibrary(),
        ...parsed,
        films: parsed.films || {},
        status: parsed.status || {},
        reviews: parsed.reviews || {},
        lists: parsed.lists || [],
        views: parsed.views || [],
        overrides: parsed.overrides || {},
        settings: { ...emptyLibrary().settings, ...(parsed.settings || {}) },
    };
}

function redisCredentials() {
    const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '';
    const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '';
    if (!url || !token) return null;
    return { url, token };
}

function redisEnabled() {
    return Boolean(redisCredentials());
}

function onVercel() {
    return Boolean(process.env.VERCEL || process.env.VERCEL_ENV);
}

function assertWritableStorage() {
    if (redisEnabled()) return;
    if (!onVercel()) return;
    const error = new Error(
        'Vercel has no writable disk. Add Upstash Redis to this project '
        + '(UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN), then redeploy. '
        + 'See addon/DEPLOY.md'
    );
    error.status = 503;
    error.code = 'storage_missing';
    throw error;
}

function redis() {
    const credentials = redisCredentials();
    if (!credentials) return null;
    if (!redisClient) {
        const { Redis } = require('@upstash/redis');
        redisClient = new Redis(credentials);
    }
    return redisClient;
}

function redisKey(token) {
    return `streamlol:library:${token}`;
}

function revisionKey(token) {
    return `${redisKey(token)}:revision`;
}

function fromStored(stored) {
    return normalize(typeof stored === 'string' ? JSON.parse(stored) : stored);
}

async function load(token, { required = false } = {}) {
    assertToken(token);
    function missing() {
        if (required) throw Object.assign(new Error('Library not found'), { status: 404 });
        return emptyLibrary();
    }
    const client = redis();
    if (client) {
        const stored = await client.get(redisKey(token));
        return stored ? fromStored(stored) : missing();
    }
    assertWritableStorage();
    const file = fileFor(token);
    if (!fs.existsSync(file)) return missing();
    return normalize(JSON.parse(fs.readFileSync(file, 'utf8')));
}

function saveFile(token, library) {
    assertWritableStorage();
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const file = fileFor(token);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(library, null, 2));
    fs.renameSync(tmp, file);
}

// Other server instances can save between our read and write, so re-apply the edit on their version.
async function updateRedis(client, token, mutator) {
    const keys = [redisKey(token), revisionKey(token)];
    for (let attempt = 1; attempt <= MAX_SAVE_ATTEMPTS; attempt += 1) {
        const [stored, revision] = await client.mget(...keys);
        const library = stored ? fromStored(stored) : emptyLibrary();
        const result = await mutator(library);
        const saved = await client.eval(SAVE_IF_UNCHANGED, keys, [String(revision ?? ''), JSON.stringify(library)]);
        if (Number(saved) === 1) return result === undefined ? library : result;
        await new Promise((resolve) => setTimeout(resolve, Math.random() * 25 * attempt));
    }
    throw Object.assign(new Error('Your library is being updated elsewhere. Try again in a moment.'), { status: 503 });
}

// The mutator may run more than once; it must only change the library it is given.
function update(token, mutator) {
    const prev = queues.get(token) || Promise.resolve();
    const next = prev.then(async () => {
        assertToken(token);
        const client = redis();
        if (client) return updateRedis(client, token, mutator);
        const library = await load(token);
        const result = await mutator(library);
        saveFile(token, library);
        return result === undefined ? library : result;
    });
    const settled = next.then(() => {}, () => {});
    queues.set(token, settled);
    settled.then(() => {
        if (queues.get(token) === settled) queues.delete(token);
    });
    return next;
}

// True for the first server instance to ask within `ttlMs`. A single process always wins its own claim.
async function claim(name, ttlMs) {
    const client = redis();
    if (!client) return true;
    return Boolean(await client.set(`streamlol:claim:${name}`, 1, { nx: true, px: ttlMs }));
}

function createToken() {
    return crypto.randomBytes(12).toString('hex');
}

function createId() {
    return crypto.randomBytes(4).toString('hex');
}

function storageMode() {
    return redisEnabled() ? 'redis' : (onVercel() ? 'missing' : 'file');
}

module.exports = {
    DATA_DIR,
    TOKEN_RE,
    emptyLibrary,
    assertToken,
    load,
    update,
    claim,
    createToken,
    createId,
    storageMode,
    redisEnabled,
    redis,
};
