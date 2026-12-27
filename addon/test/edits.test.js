const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'streamlol-edits-'));
const { createApp } = require('../src/server');
const { createToken, update } = require('../src/store');
const actions = require('../src/library');

async function setup(t) {
    const token = createToken();
    await update(token, (library) => {
        for (let i = 0; i < 500; i += 1) actions.upsertFilm(library, { imdbId: `tt${2000000 + i}`, title: `Film ${i}`, description: 'x'.repeat(200) }, 'library');
    });
    const server = await new Promise((resolve) => {
        const listening = createApp().listen(0, '127.0.0.1', () => resolve(listening));
    });
    t.after(() => new Promise((resolve) => server.close(resolve)));
    return async (method, route, body) => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/${token}${route}`, {
            method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
        });
        const text = await response.text();
        return { bytes: text.length, json: JSON.parse(text) };
    };
}

test('an edit can return just what it changed', async (t) => {
    const send = await setup(t);
    const viewed = await send('POST', '/films/tt2000001/status?patch=1', { status: 'viewed' });
    assert.ok(viewed.bytes < 2000, `${viewed.bytes} bytes`);
    assert.equal(viewed.json.title.imdbId, 'tt2000001');
    assert.equal(viewed.json.title.status, 'viewed');
    assert.ok(viewed.json.title.film.viewedAt);

    const reviewed = await send('POST', '/films/tt2000001/review?patch=1', { score: 8 });
    assert.equal(reviewed.json.title.review.score, 8);

    const list = await send('POST', '/lists?patch=1', { name: 'Mine' });
    assert.equal(list.json.result.name, 'Mine');
    const added = await send('POST', `/lists/${list.json.result.id}/films?patch=1`, { film: { imdbId: 'tt9000001', title: 'New' } });
    assert.deepEqual(added.json.lists[0].filmIds, ['tt9000001']);
    assert.equal(added.json.title.status, 'library');

    const removed = await send('DELETE', '/films/tt9000001?patch=1');
    assert.deepEqual(removed.json.title, { imdbId: 'tt9000001', film: null, status: null, review: null });
    assert.deepEqual(removed.json.lists[0].filmIds, []);
});

test('edits keep their original responses for other clients', async (t) => {
    const send = await setup(t);
    assert.equal((await send('POST', '/films/tt2000001/status', { status: 'viewed' })).json.imdbId, 'tt2000001');
    assert.equal((await send('POST', '/films/tt2000001/review', { score: 8 })).json.score, 8);
    assert.deepEqual((await send('DELETE', '/films/tt2000001')).json, { ok: true });
});
