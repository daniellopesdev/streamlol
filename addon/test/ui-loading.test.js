const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Optional browser regression: set NODE_PATH to a Playwright installation.
let chromium;
try { ({ chromium } = require('playwright')); } catch { /* Regular addon tests need no browser dependency. */ }
const options = { skip: !chromium && 'Playwright is required for the browser regression' };

const origin = 'http://streamlol.test';
const token = 'a'.repeat(24);
const root = path.join(__dirname, '..', 'public', 'shelves');
const film = { imdbId: 'tt1234567', title: 'Test title', type: 'movie', genres: [] };

// `held` endpoints never answer until released, so tests can prove what does not wait for them.
async function open(t, { held = [], failed = [] } = {}) {
    const browser = await chromium.launch({ headless: true, ...(process.env.UI_BROWSER_CHANNEL ? { channel: process.env.UI_BROWSER_CHANNEL } : {}) });
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const requests = [];
    const errors = [];
    const releases = {};
    page.on('pageerror', (error) => errors.push(error.message));
    const library = { films: { [film.imdbId]: film }, status: { [film.imdbId]: 'library' }, reviews: {}, lists: [], views: [], settings: { tmdb: 'user', country: 'PT' } };
    const boot = { token, origin, apiBase: `${origin}/api/${token}`, tmdb: 'user', country: 'PT', ads: {}, manifestUrl: `${origin}/${token}/manifest.json` };
    const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8').replace('/*__STREAMLOL_BOOT__*/', `window.__STREAMLOL__ = ${JSON.stringify(boot)};`);
    await page.route('**/*', async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) return route.abort();
        if (url.pathname === `/${token}/`) return route.fulfill({ contentType: 'text/html', body: html });
        if (url.pathname.startsWith('/shelves/')) {
            const file = path.basename(url.pathname);
            return route.fulfill({ path: path.join(root, file), contentType: file.endsWith('.js') ? 'text/javascript' : 'text/css' });
        }
        const endpoint = url.pathname.replace(`/api/${token}`, '') || '/';
        requests.push({ endpoint, params: Object.fromEntries(url.searchParams) });
        const name = held.find((item) => endpoint.startsWith(item) && (item !== '/' || endpoint === '/'));
        if (name) await new Promise((resolve) => { releases[name] = resolve; });
        if (failed.some((item) => endpoint.startsWith(item))) return route.fulfill({ status: 502, json: { err: 'TMDB is down' } });
        const payloads = {
            '/': library,
            '/stremio/device': { saved: false },
            '/reference': { countries: [], genres: [], providers: [] },
            '/discover': { results: [film], nextCursor: null },
        };
        if (payloads[endpoint]) return route.fulfill({ json: payloads[endpoint] });
        if (endpoint.startsWith('/details/')) return route.fulfill({ json: { ...film, imdbId: endpoint.split('/').pop(), title: endpoint.endsWith(film.imdbId) ? film.title : 'Next film', description: 'Full plot', runtime: '90 min' } });
        if (endpoint.startsWith('/suggestions/')) {
            return route.fulfill({ json: { rows: [{ id: 'similar', title: 'More like this', films: [{ ...film, imdbId: null, tmdbId: 77, title: 'Next film' }] }] } });
        }
        if (endpoint === '/imdb/movie/77') return route.fulfill({ json: { imdbId: 'tt7777777' } });
        throw new Error(`Unexpected UI request: ${endpoint}`);
    });
    await page.goto(`${origin}/${token}/`);
    return { page, requests, errors, releases };
}

test('startup shows titles without waiting for Stremio or the filter reference', options, async (t) => {
    const { page, errors } = await open(t, { held: ['/stremio/device', '/reference'] });
    await page.locator('.card:not(.skeleton)').first().waitFor();
    assert.deepEqual(errors, []);
});

test('startup requests the library, reference and titles together', options, async (t) => {
    const { page, requests, releases, errors } = await open(t, { held: ['/'] });
    for (let i = 0; i < 50 && requests.length < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    const endpoints = requests.map((item) => item.endpoint);
    assert.ok(endpoints.includes('/reference') && endpoints.includes('/discover'), endpoints.join());
    assert.equal(requests.find((item) => item.endpoint === '/discover').params.country, 'PT');
    releases['/']();
    await page.locator('.card:not(.skeleton)').first().waitFor();
    assert.deepEqual(errors, []);
});

test('the saved library stays usable when TMDB is down at startup', options, async (t) => {
    const { page, errors } = await open(t, { failed: ['/reference', '/discover'] });
    await page.getByRole('button', { name: 'Library', exact: true }).click();
    await page.locator('.card').first().waitFor();
    assert.deepEqual(errors, []);
});

test('the film panel is usable before suggestions arrive', options, async (t) => {
    const { page, requests, releases, errors } = await open(t, { held: ['/suggestions/'] });
    await page.locator('.card:not(.skeleton)').first().click();
    await page.getByText('Full plot').waitFor();
    await page.locator('.scores .score').first().waitFor();
    await page.getByRole('button', { name: 'Remove', exact: true }).waitFor();
    releases['/suggestions/']();
    await page.locator('.suggest').click();
    await page.locator('.hero-main h2', { hasText: 'Next film' }).waitFor();
    await page.getByRole('button', { name: '+ Library', exact: true }).waitFor();
    assert.ok(requests.some((item) => item.endpoint === '/details/movie/tt7777777'));
    assert.deepEqual(errors, []);
});
