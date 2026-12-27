const test = require('node:test');
const assert = require('node:assert/strict');
const { emptyLibrary } = require('../src/store');
const { details, suggestions, imdbLookup } = require('../src/details');

function library() {
    const value = emptyLibrary();
    value.settings.tmdbToken = 'test';
    return value;
}

const film = (id) => ({ id, title: `Film ${id}`, poster_path: `/${id}.jpg`, vote_count: 10 });
let requests = [];
function upstream(input) {
    const url = new URL(input);
    requests.push(url.pathname);
    if (url.hostname === 'v3-cinemeta.strem.io') return { meta: { name: 'Film', genres: ['Drama'] } };
    if (url.pathname.includes('/find/')) return { movie_results: [{ id: 500 }] };
    if (url.pathname.endsWith('/external_ids')) return { imdb_id: `tt${url.pathname.split('/')[3].padStart(7, '0')}` };
    if (url.pathname.includes('/discover/')) return { results: [film(500), film(501)] };
    return {
        title: 'Film', genres: [{ id: 18, name: 'Drama' }],
        credits: { cast: [], crew: [] },
        recommendations: { results: [film(500), film(502), film(503)] },
        similar: { results: [] },
    };
}

test('deferred suggestions skip the per-title IMDb lookups and leave out the open film', async (t) => {
    requests = [];
    t.mock.method(global, 'fetch', async (input) => Response.json(upstream(input)));
    const { rows } = await suggestions(library(), 'movie', 'tt0000500', { deferIds: true });
    assert.deepEqual(rows[0].films.map((item) => [item.tmdbId, item.imdbId]), [[502, null], [503, null]]);
    assert.equal(requests.filter((path) => path.endsWith('/external_ids')).length, 0);
    assert.equal(await imdbLookup(library(), 'movie', 502), 'tt0000502');
});

test('suggestions still include IMDb ids by default', async (t) => {
    t.mock.method(global, 'fetch', async (input) => Response.json(upstream(input)));
    const { rows } = await suggestions(library(), 'movie', 'tt0000500');
    assert.deepEqual(rows[0].films.map((item) => item.imdbId), ['tt0000502', 'tt0000503']);
});

test('film details ask Cinemeta and TMDB at the same time', async (t) => {
    let releaseCinemeta;
    const started = [];
    t.mock.method(global, 'fetch', async (input) => {
        const url = new URL(input);
        started.push(url.hostname);
        if (url.hostname === 'v3-cinemeta.strem.io') await new Promise((resolve) => { releaseCinemeta = resolve; });
        return Response.json(upstream(input));
    });
    const pending = details(library(), 'movie', 'tt0000777');
    await new Promise((resolve) => setTimeout(resolve, 20));
    const startedTogether = [...started];
    releaseCinemeta();
    await pending;
    assert.deepEqual(startedTogether.sort(), ['api.themoviedb.org', 'v3-cinemeta.strem.io']);
});
