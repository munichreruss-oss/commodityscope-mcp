import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PublicDataError, openCatalog, resolveDataDir, windowLimit } from '../data.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(TEST_DIR, 'fixtures', 'data');
const catalog = openCatalog(FIXTURE);

test('resolveDataDir accepts an explicit projection', () => {
  const resolved = resolveDataDir(FIXTURE);
  assert.equal(resolved.dir, FIXTURE);
  assert.equal(resolved.origin, '--data');
});

test('resolveDataDir explains how to point the server at data', () => {
  assert.throws(
    () => resolveDataDir(undefined, { root: path.join(TEST_DIR, 'missing-root'), env: {} }),
    (error) =>
      error instanceof PublicDataError &&
      error.code === 'data_dir' &&
      error.message.includes('CS_MCP_DATA_DIR'),
  );
});

test('search returns metadata and never levels', () => {
  const results = catalog.search({ query: 'urea' });
  assert.equal(results.length, 2);
  for (const result of results) {
    assert.equal(typeof result.slug, 'string');
    assert.ok(result.url.startsWith('https://commodityscope.com/'), 'absolute canonical url');
    assert.ok(result.path.startsWith('/markets/'), 'site path is preserved');
    assert.equal(result.points, undefined);
    assert.equal(result.mid, undefined);
  }
});

test('search ranks a specific name first', () => {
  const [first] = catalog.search({ query: 'granular' });
  assert.equal(first.slug, 'granular-urea-nola');
  assert.equal(first.family, 'fertilizers');
  assert.equal(first.code, 'CS-FERT-UREA-NOLA');
});

test('search filters by publication family and rejects an unknown one', () => {
  const fertilizers = catalog.search({ family: 'fertilizers', limit: 10 });
  assert.equal(fertilizers.length, 1);
  assert.equal(fertilizers[0].slug, 'granular-urea-nola');
  assert.equal(fertilizers[0].family, 'fertilizers');

  assert.throws(
    () => catalog.search({ family: 'nope' }),
    (error) => error instanceof PublicDataError && error.code === 'unknown_family',
  );
  assert.deepEqual(catalog.families(), ['fertilizers']);
});

test('search matches the basis, not only the name', () => {
  const results = catalog.search({ query: 'baltic' });
  assert.deepEqual(
    results.map((result) => result.slug).sort(),
    ['uan-fob-baltic', 'urea-fob-baltic'],
  );
});

test('search filters by sector and rejects an unknown one', () => {
  const energy = catalog.search({ sector: 'energy' });
  assert.deepEqual(energy.map((result) => result.slug), ['naphtha-mops-strip-fob-singapore-usd-bbl']);

  assert.throws(
    () => catalog.search({ sector: 'nope' }),
    (error) => error instanceof PublicDataError && error.code === 'unknown_sector',
  );
});

test('search needs a query or a sector', () => {
  assert.throws(
    () => catalog.search({}),
    (error) => error instanceof PublicDataError && error.code === 'query_required',
  );
});

test('one series returns its published daily window', () => {
  const series = catalog.series('urea-fob-baltic');
  assert.equal(series.window.points, 30);
  assert.equal(series.window.limit, 30);
  assert.equal(series.window.first, '2026-10-01');
  assert.equal(series.window.last, '2026-10-30');
  assert.equal(series.points.length, 30);
  assert.equal(series.points[0].mid, 300);
  assert.equal(series.url, 'https://commodityscope.com/markets/urea-fob-baltic?series=CS-FERT-UREA-BALTIC');
});

test('weekly series use the six point window', () => {
  const series = catalog.series('granular-urea-nola');
  assert.equal(series.window.points, 6);
  assert.equal(series.window.limit, 6);
  assert.equal(series.window.first, '2026-09-07');
  assert.equal(series.window.last, '2026-10-12');
  assert.equal(series.code, 'CS-FERT-UREA-NOLA');
  assert.equal(series.family, 'fertilizers');
  assert.equal(series.path, '/markets/granular-urea-nola');
});

test('a window wider than the public rule is refused, not trimmed', () => {
  assert.throws(
    () => catalog.series('overlong-weekly'),
    (error) => error instanceof PublicDataError && error.code === 'window_overflow',
  );
});

test('unknown and unsafe slugs are rejected', () => {
  assert.throws(
    () => catalog.series('no-such-series'),
    (error) => error instanceof PublicDataError && error.code === 'not_found',
  );
  assert.throws(
    () => catalog.series('../manifest'),
    (error) => error instanceof PublicDataError && error.code === 'invalid_slug',
  );
  assert.throws(
    () => catalog.series('..\\manifest'),
    (error) => error instanceof PublicDataError && error.code === 'invalid_slug',
  );
});

test('sector summary counts published series', () => {
  const summary = catalog.sectorSummary();
  assert.equal(summary.total, 4);
  assert.equal(summary.unassigned, 0);
  assert.deepEqual(summary.sectors, [
    { id: 'fertilizers', count: 3 },
    { id: 'energy', count: 1 },
  ]);
  assert.deepEqual(catalog.sectors(), ['energy', 'fertilizers']);
});

test('windowLimit follows the public history rule', () => {
  assert.equal(windowLimit('daily'), 30);
  assert.equal(windowLimit('weekly'), 6);
  assert.equal(windowLimit('monthly'), 6);
  assert.equal(windowLimit('Weekly'), 6);
  assert.equal(windowLimit('Daily'), 30);
  assert.equal(windowLimit(null), 6);
});
