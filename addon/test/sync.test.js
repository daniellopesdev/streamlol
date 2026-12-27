const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'streamlol-sync-'));
const { createApp } = require('../src/server');
const { createToken, emptyLibrary, load, update } = require('../src/store');
const actions = require('../src/library');
const { mergeStremio, stremioItems, syncInBackground } = require('../src/stremio');

const watched = (lastWatched = '2024-02-03T00:00:00Z') => stremioItems([
    { _id: 'tt0111161', type: 'movie', name: 'Shawshank', state: { timesWatched: 1, lastWatched } },
]);

test('a title removed here stays removed after the next sync', () => {
    const library = emptyLibrary();
    mergeStremio(library, watched());
    actions.removeFilm(library, 'tt0111161');
    const result = mergeStremio(library, watched());
    assert.equal(library.films.tt0111161, undefined);
    assert.equal(result.added, 0);
});

test('a title moved back to Library stays there after the next sync', () => {
    const library = emptyLibrary();
    mergeStremio(library, watched());
    actions.setStatus(library, 'tt0111161', 'library');
    mergeStremio(library, watched());
    assert.equal(library.status.tt0111161, 'library');
});

test('watching a title again in Stremio marks it viewed again', () => {
    const library = emptyLibrary();
    mergeStremio(library, watched());
    actions.setStatus(library, 'tt0111161', 'library');
    mergeStremio(library, watched(new Date(Date.now() + 60000).toISOString()));
    assert.equal(library.status.tt0111161, 'viewed');
});

test('adding a removed title back to Library is not undone by sync', () => {
    const library = emptyLibrary();
    mergeStremio(library, watched());
    actions.removeFilm(library, 'tt0111161');
    actions.upsertFilm(library, { imdbId: 'tt0111161', type: 'movie', title: 'Shawshank' }, 'library');
    mergeStremio(library, watched());
    assert.equal(library.status.tt0111161, 'library');
});

test('a title moved back to Library is kept when it later leaves Stremio', () => {
    const library = emptyLibrary();
    mergeStremio(library, watched());
    actions.setStatus(library, 'tt0111161', 'library');
    mergeStremio(library, []);
    mergeStremio(library, []);
    assert.ok(library.films.tt0111161);
});

test('Board rows answer from saved data while a stale library syncs in the background', async (t) => {
    const request = global.fetch;
    let release;
    let syncs = 0;
    const stremioReady = new Promise((resolve) => { release = resolve; });
    t.mock.method(global, 'fetch', async (input, options) => {
        const url = new URL(input);
        if (url.hostname === '127.0.0.1') return request(input, options);
        if (url.pathname.endsWith('/datastoreGet')) {
            syncs += 1;
            await stremioReady;
            return Response.json({ result: [{ _id: 'tt0068646', type: 'movie', name: 'The Godfather', state: {} }] });
        }
        return Response.json({ meta: null });
    });
    const token = createToken();
    await update(token, (library) => {
        actions.upsertFilm(library, { imdbId: 'tt0111161', type: 'movie', title: 'Shawshank' }, 'library');
        library.stremio = { authKey: 'test', email: '' };
    });
    const server = await new Promise((resolve) => {
        const listening = createApp().listen(0, '127.0.0.1', () => resolve(listening));
    });
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const url = `http://127.0.0.1:${server.address().port}/${token}/catalog/movie/library.json`;

    const early = await Promise.race([
        Promise.all([request(url), request(url)]).then(([response]) => response.json()),
        new Promise((resolve) => setTimeout(() => resolve('blocked by sync'), 1500)),
    ]);
    release();
    assert.deepEqual(early.metas?.map((meta) => meta.id), ['tt0111161'], String(early));
    assert.equal(syncs, 1, 'rows requested together share one sync');
    for (let i = 0; i < 100 && !(await load(token)).stremio.lastSync; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    const ids = (await (await request(url)).json()).metas.map((meta) => meta.id);
    assert.ok(ids.includes('tt0068646'), 'the next request shows synced titles');
});

test('a background sync is handed to Vercel so it outlives the response', async (t) => {
    const context = Symbol.for('@vercel/request-context');
    const handed = [];
    globalThis[context] = { get: () => ({ waitUntil: (promise) => handed.push(promise) }) };
    t.after(() => { delete globalThis[context]; });
    t.mock.method(global, 'fetch', async () => Response.json({ result: [] }));
    const token = createToken();
    await update(token, (library) => { library.stremio = { authKey: 'test', email: '' }; });
    syncInBackground(token, await load(token));
    assert.equal(handed.length, 1);
    await handed[0];
    assert.ok((await load(token)).stremio.lastSync);
});
