const test = require('node:test');
const assert = require('node:assert/strict');
const { emptyLibrary } = require('../src/store');
const { discover } = require('../src/discover');

// Ratings fall with the id, so the expected order is simply 1, 2, 3…
function mockUpstream(t, { totalPages = 50 } = {}) {
    const seen = { pagesTogether: 0, tmdbPeak: 0 };
    let pages = 0;
    let tmdb = 0;
    t.mock.method(global, 'fetch', async (input) => {
        const url = new URL(input);
        const isTmdb = url.hostname === 'api.themoviedb.org';
        const isPage = /top_rated|discover/.test(url.pathname);
        if (isTmdb) seen.tmdbPeak = Math.max(seen.tmdbPeak, ++tmdb);
        if (isPage) seen.pagesTogether = Math.max(seen.pagesTogether, ++pages);
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (isTmdb) tmdb -= 1;
        if (isPage) pages -= 1;
        const id = Number((url.pathname.match(/(\d+)(?:\.json)?$/) || [])[1]);
        if (!isTmdb) return Response.json({ meta: { imdbRating: String(10 - (id % 100000) / 1000) } });
        if (isPage) {
            const page = Number(url.searchParams.get('page'));
            const base = Number(t.base);
            const results = page > totalPages ? [] : Array.from({ length: 20 }, (_, i) => ({ id: base + (page - 1) * 20 + i + 1, title: 'Film', release_date: '2000-01-01', genre_ids: [18] }));
            return Response.json({ total_pages: totalPages, results });
        }
        if (url.pathname.endsWith('/list')) return Response.json({ genres: [{ id: 18, name: 'Drama' }] });
        if (url.pathname.includes('/watch/providers/')) return Response.json({ results: [] });
        return Response.json({ external_ids: { imdb_id: `tt${id}` } });
    });
    return seen;
}

function library() {
    const value = emptyLibrary();
    value.settings.tmdbToken = 'test';
    return value;
}

test('Top rated loads its source pages together, in order, within the TMDB limit', async (t) => {
    t.base = 1100000;
    const seen = mockUpstream(t);
    const first = await discover(library(), { sort: 'rating', country: 'US' }, null);
    assert.equal(seen.pagesTogether, 3);
    assert.ok(seen.tmdbPeak <= 10, `${seen.tmdbPeak} TMDB requests at once`);
    assert.deepEqual(first.results.map((film) => film.tmdbId - t.base), Array.from({ length: 20 }, (_, i) => i + 1));
    const second = await discover(library(), { sort: 'rating', country: 'US' }, first.nextCursor);
    assert.deepEqual(second.results.map((film) => film.tmdbId - t.base), Array.from({ length: 20 }, (_, i) => i + 21));
});

test('Top rated ends cleanly when there are fewer pages than it asks for', async (t) => {
    t.base = 1200000;
    mockUpstream(t, { totalPages: 1 });
    const only = await discover(library(), { sort: 'rating', country: 'US', genres: 'Drama' }, null);
    assert.equal(only.results.length, 20);
    assert.equal(only.nextCursor, null);
});
