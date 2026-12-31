/**
 * Read-only access to the published public projection.
 *
 * The MCP server never opens SQLite and never parses `dist/`: it serves the same
 * files the site's data gateway serves, one series per call. The projection is
 * already sanitised (`src/lib/publicDataContract.ts`) and already windowed to the
 * public 30 daily / 6 weekly-or-monthly points, so nothing here can widen it.
 *
 * Paths are the ones `scripts/publicData.ts` writes:
 *   manifest.json, list.json, series/<slug>.json
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const SOURCE = 'CommodityScope';
export const SITE_URL = (process.env.CS_SITE_URL ?? 'https://commodityscope.com').replace(/\/+$/, '');

export const DEFAULT_LIMIT = 10;
export const MAX_LIMIT = 25;
export const MAX_QUERY_LENGTH = 200;

/** Public window: 30 daily points, 6 points for every other cadence. */
const DAILY_WINDOW = 30;
const OTHER_WINDOW = 6;
const MAX_SERIES_BYTES = 64 * 1024;
const SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export class PublicDataError extends Error {
  /**
   * @param {string} code stable machine code, e.g. `data_dir`, `not_found`
   * @param {string} message text safe to show to an agent
   */
  constructor(code, message) {
    super(message);
    this.name = 'PublicDataError';
    this.code = code;
  }
}

function isProjectionDir(dir) {
  return existsSync(path.join(dir, 'manifest.json')) && existsSync(path.join(dir, 'list.json'));
}

function readJson(file, code) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    throw new PublicDataError(code, `Cannot read ${file}: ${error.message}`);
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new PublicDataError(code, `Invalid JSON in ${file}: ${error.message}`);
  }
}

/**
 * Finds the projection the server should serve.
 *
 * Order: explicit `--data`, `CS_MCP_DATA_DIR`, the build named by `dist/release.json`
 * in `private-data/` (production layout), then the newest local `tmp/public-data/<buildId>`.
 * Only the first two are authoritative; the last is a development fallback.
 *
 * @param {string | undefined} explicit
 * @param {{ root?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {{ dir: string, origin: string }}
 */
export function resolveDataDir(explicit, options = {}) {
  const root = options.root ?? REPO_ROOT;
  const env = options.env ?? process.env;
  /** @type {{ dir: string, origin: string, strict: boolean }[]} */
  const candidates = [];

  if (explicit) {
    candidates.push({ dir: path.resolve(explicit), origin: '--data', strict: true });
  }
  if (env.CS_MCP_DATA_DIR) {
    candidates.push({ dir: path.resolve(env.CS_MCP_DATA_DIR), origin: 'CS_MCP_DATA_DIR', strict: true });
  }

  const releaseFile = path.join(root, 'dist', 'release.json');
  if (existsSync(releaseFile)) {
    try {
      const release = JSON.parse(readFileSync(releaseFile, 'utf8'));
      if (typeof release.buildId === 'string' && release.buildId) {
        candidates.push({
          dir: path.join(root, 'private-data', release.buildId),
          origin: 'private-data',
          strict: false,
        });
      }
    } catch {
      // A stale or partial release.json must not hide a usable local build.
    }
  }

  const tmpRoot = path.join(root, 'tmp', 'public-data');
  if (existsSync(tmpRoot)) {
    const builds = readdirSync(tmpRoot)
      .filter((name) => existsSync(path.join(tmpRoot, name, 'manifest.json')))
      .sort()
      .reverse();
    for (const build of builds) {
      candidates.push({ dir: path.join(tmpRoot, build), origin: 'tmp/public-data', strict: false });
    }
  }

  for (const candidate of candidates) {
    if (isProjectionDir(candidate.dir)) {
      return { dir: candidate.dir, origin: candidate.origin };
    }
    if (candidate.strict) {
      throw new PublicDataError(
        'data_dir',
        `${candidate.origin} points at ${candidate.dir}, which is not a public projection (manifest.json and list.json are required).`,
      );
    }
  }

  const looked = candidates.length ? candidates.map((candidate) => candidate.dir).join('; ') : 'nowhere';
  throw new PublicDataError(
    'data_dir',
    `No public projection found. Pass --data <dir> or set CS_MCP_DATA_DIR. Looked in: ${looked}.`,
  );
}

/** @param {string} frequency */
export function windowLimit(frequency) {
  return String(frequency ?? '').toLowerCase() === 'daily' ? DAILY_WINDOW : OTHER_WINDOW;
}

/**
 * @param {Record<string, unknown>} row
 * @returns {Record<string, unknown>}
 */
function toCard(row) {
  const sitePath = typeof row.path === 'string' ? row.path : null;
  return {
    name: row.name,
    slug: row.slug,
    url: sitePath ? `${SITE_URL}${sitePath}` : null,
    path: sitePath,
    sector: row.sector || null,
    family: row.family || null,
    code: row.code || null,
    basis: row.basis || null,
    currency: row.currency || null,
    unit: row.unit || null,
    frequency: row.frequency || null,
  };
}

/**
 * @param {string} haystack
 * @param {string[]} tokens
 */
function containsAll(haystack, tokens) {
  return tokens.every((token) => haystack.includes(token));
}

function scoreEntry(row, phrase, tokens) {
  const name = String(row.name ?? '').toLowerCase();
  const basis = String(row.basis ?? '').toLowerCase();
  const sector = String(row.sector ?? '').toLowerCase();
  const haystack = `${name} ${basis} ${sector} ${String(row.slug).toLowerCase()}`;

  if (!containsAll(haystack, tokens)) return -1;

  const words = name.split(/[^a-z0-9]+/).filter(Boolean);
  let score = 0;
  for (const token of tokens) {
    if (name === token) score += 40;
    else if (words.includes(token)) score += 18;
    else if (name.includes(token)) score += 10;
    else if (basis.includes(token)) score += 6;
    else if (sector.includes(token)) score += 3;
  }
  if (name === phrase) score += 100;
  else if (name.startsWith(phrase)) score += 60;
  else if (name.includes(phrase)) score += 25;

  // "Urea Baltic" should find "Granular urea FOB Baltic" before
  // "Baltic to Brazil Urea Freight Rates": keep the order the user typed.
  if (tokens.length > 1) {
    let cursor = 0;
    let ordered = true;
    for (const token of tokens) {
      const at = name.indexOf(token, cursor);
      if (at === -1) {
        ordered = false;
        break;
      }
      cursor = at + token.length;
    }
    if (ordered) score += 20;
  }

  // Prefer the shorter, more specific series when two names match equally well.
  return score - name.length / 1000;
}

/**
 * Opens one published projection.
 *
 * @param {string} dataDir
 */
export function openCatalog(dataDir) {
  const dir = path.resolve(dataDir);
  if (!isProjectionDir(dir)) {
    throw new PublicDataError('data_dir', `Not a public projection: ${dir}`);
  }

  const manifest = readJson(path.join(dir, 'manifest.json'), 'data_dir');
  const seriesDir = path.join(dir, 'series');
  if (!existsSync(seriesDir)) {
    throw new PublicDataError('data_dir', `Missing series directory: ${seriesDir}`);
  }

  const buildId = typeof manifest.buildId === 'string' && manifest.buildId ? manifest.buildId : path.basename(dir);
  const generatedAt = typeof manifest.generatedAt === 'string' ? manifest.generatedAt : null;

  /** @type {Record<string, unknown>[] | null} */
  let entries = null;
  /** @type {Map<string, number> | null} */
  let sectorCounts = null;
  let unassignedCount = 0;
  /** @type {Map<string, number> | null} */
  let familyCounts = null;
  let unassignedFamilyCount = 0;

  function catalogEntries() {
    if (entries) return entries;
    const rows = readJson(path.join(dir, 'list.json'), 'data_dir');
    if (!Array.isArray(rows)) {
      throw new PublicDataError('data_dir', 'list.json is not an array');
    }
    entries = rows.filter(
      (row) => row && typeof row === 'object' && typeof row.slug === 'string' && SLUG_PATTERN.test(row.slug),
    );
    return entries;
  }

  function countsBySector() {
    if (sectorCounts) return sectorCounts;
    const counts = new Map();
    for (const row of catalogEntries()) {
      const sector = typeof row.sector === 'string' && row.sector ? row.sector : null;
      if (!sector) {
        unassignedCount += 1;
        continue;
      }
      counts.set(sector, (counts.get(sector) ?? 0) + 1);
    }
    sectorCounts = counts;
    return counts;
  }

  function countsByFamily() {
    if (familyCounts) return familyCounts;
    const counts = new Map();
    for (const row of catalogEntries()) {
      const family = typeof row.family === 'string' && row.family ? row.family : null;
      if (!family) {
        unassignedFamilyCount += 1;
        continue;
      }
      counts.set(family, (counts.get(family) ?? 0) + 1);
    }
    familyCounts = counts;
    return counts;
  }

  return {
    dir,
    buildId,
    generatedAt,

    /** @returns {string[]} */
    sectors() {
      return [...countsBySector().keys()].sort();
    },

    /** @returns {string[]} */
    families() {
      return [...countsByFamily().keys()].sort();
    },

    /** @returns {{ total: number, unassigned: number, sectors: { id: string, count: number }[] }} */
    sectorSummary() {
      const counts = countsBySector();
      const sectors = [...counts.entries()]
        .map(([id, count]) => ({ id, count }))
        .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
      return { total: catalogEntries().length, unassigned: unassignedCount, sectors };
    },

    /** @returns {{ total: number, unassigned: number, families: { id: string, count: number }[] }} */
    familySummary() {
      const counts = countsByFamily();
      const families = [...counts.entries()]
        .map(([id, count]) => ({ id, count }))
        .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
      return { total: catalogEntries().length, unassigned: unassignedFamilyCount, families };
    },

    /**
     * Metadata search. Never returns points or levels: a catalog hit is a lead,
     * not a price.
     *
     * @param {{ query?: string, sector?: string, family?: string, limit?: number }} input
     */
    search(input) {
      const query = (input.query ?? '').trim();
      const sector = (input.sector ?? '').trim();
      const family = (input.family ?? '').trim();
      const limit = input.limit ?? DEFAULT_LIMIT;

      if (!query && !sector && !family) {
        throw new PublicDataError('query_required', 'Provide `query`, `sector`, `family`, or a combination.');
      }
      if (query.length > MAX_QUERY_LENGTH) {
        throw new PublicDataError('invalid_arguments', `\`query\` is limited to ${MAX_QUERY_LENGTH} characters.`);
      }
      if (sector) {
        const known = this.sectors();
        if (!known.includes(sector)) {
          throw new PublicDataError(
            'unknown_sector',
            `Unknown sector "${sector}". Known sectors: ${known.join(', ')}.`,
          );
        }
      }
      if (family) {
        const known = this.families();
        if (!known.includes(family)) {
          throw new PublicDataError(
            'unknown_family',
            `Unknown family "${family}". Known families: ${known.join(', ')}.`,
          );
        }
      }

      const phrase = query.toLowerCase();
      const tokens = phrase.split(/\s+/).filter(Boolean).slice(0, 8);
      const rows = catalogEntries().filter(
        (row) => (!sector || row.sector === sector) && (!family || row.family === family),
      );

      let matches;
      if (!tokens.length) {
        matches = rows
          .slice()
          .sort((a, b) => String(a.name).localeCompare(String(b.name)))
          .slice(0, limit)
          .map((row) => ({ score: 0, row }));
      } else {
        matches = rows
          .map((row) => ({ score: scoreEntry(row, phrase, tokens), row }))
          .filter((match) => match.score >= 0)
          .sort((a, b) => b.score - a.score || String(a.row.name).localeCompare(String(b.row.name)))
          .slice(0, limit);
      }

      return matches.map((match) => toCard(match.row));
    },

    /**
     * Reads one published window. One slug per call; no history, no board.
     *
     * @param {string} slug
     */
    series(slug) {
      if (typeof slug !== 'string' || !SLUG_PATTERN.test(slug)) {
        throw new PublicDataError('invalid_slug', '`slug` must be the series slug from a search result.');
      }

      const file = path.join(seriesDir, `${slug}.json`);
      if (path.dirname(file) !== seriesDir) {
        throw new PublicDataError('invalid_slug', '`slug` must not contain path segments.');
      }
      if (!existsSync(file)) {
        throw new PublicDataError('not_found', `No published series with slug "${slug}". Use search_markets first.`);
      }

      const size = statSync(file).size;
      if (size > MAX_SERIES_BYTES) {
        throw new PublicDataError(
          'public_data_contract',
          `Series "${slug}" is ${size} bytes; the public projection limits one series to ${MAX_SERIES_BYTES}.`,
        );
      }

      const data = readJson(file, 'public_data_contract');
      const points = data.points;
      if (!Array.isArray(points)) {
        throw new PublicDataError('public_data_contract', `Series "${slug}" has no points array.`);
      }

      const frequency = typeof data.frequency === 'string' ? data.frequency : null;
      const limit = windowLimit(frequency);
      if (points.length > limit) {
        throw new PublicDataError(
          'window_overflow',
          `Series "${slug}" carries ${points.length} points, more than the public window of ${limit}. Refusing to serve it.`,
        );
      }

      for (const [index, point] of points.entries()) {
        const dateOk = point && typeof point.date === 'string' && DATE_PATTERN.test(point.date);
        const midOk = point && (typeof point.mid === 'number' ? Number.isFinite(point.mid) : point.mid === null);
        if (!dateOk || !midOk) {
          throw new PublicDataError(
            'public_data_contract',
            `Series "${slug}" has an invalid point at index ${index}.`,
          );
        }
      }

      const first = points.length ? points[0].date : null;
      const last = points.length ? points[points.length - 1].date : null;

      return {
        ...toCard(data),
        window: { points: points.length, limit, first, last },
        points,
      };
    },
  };
}
