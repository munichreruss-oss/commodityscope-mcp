/**
 * Tool surface of the CommodityScope MCP server.
 *
 * Three read-only market-data tools, each returning the smallest answer that is still true:
 *   search_markets      catalog metadata, no levels
 *   get_market_window   one published window, one series
 *   list_sectors        counts, no levels
 * Plus a free catalog of CommodityScope services and their access levels:
 *   get_available_services  product/service discovery, no market data
 *
 * The market-data tools follow the project's bulk rule: one call answers about one series and
 * never hands out a board, a full history, or a machine-readable copy of the catalog.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_LIMIT,
  MAX_LIMIT,
  MAX_QUERY_LENGTH,
  SOURCE,
  PublicDataError,
  windowLimit,
} from './data.mjs';

const MAX_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_RATE_LIMIT = 120;
const RATE_WINDOW_MS = 60 * 60 * 1000;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVICES_FILE = path.join(REPO_ROOT, 'public', 'mcp-services.json');

const NOTE_SEARCH =
  'Catalog metadata only: no levels, dates or history. Read one series with get_market_window. Every result has a stable `slug`, a public `code` when known, and a canonical `url`; `sector` is the commodity sector, `family` the publication grouping.';
const NOTE_WINDOW =
  'One newest published window only (30 daily points, 6 weekly or monthly points). My Desk shows up to 90 days of history for accounts created from 1 January 2027; accounts created and confirmed before that date keep the full published history. Cite `series_url` when it is present, otherwise `url`, and keep `as_of`, the basis and the unit attached to the number.';
const NOTE_SECTORS =
  'Counts of published series per commodity sector and per publication family. `unassigned` and `unassigned_family` count rows whose catalog entry carries no such value. No levels and no dates.';
const NOTE_SERVICES =
  'Catalog of CommodityScope services and access levels. Informational only: the free MCP tools remain read-only and require no account, and paid or request-based services are activated separately at their URL. Capabilities describe each service; they are not tools of this server.';

/** JSON Schema for one catalog card; mirrors the public MCP payload. */
const CARD_SCHEMA = {
  type: 'object',
  required: ['name', 'slug', 'url', 'path', 'sector', 'family', 'code', 'basis', 'currency', 'unit', 'frequency'],
  properties: {
    name: { type: 'string' },
    slug: { type: 'string' },
    url: { type: ['string', 'null'] },
    path: { type: ['string', 'null'] },
    sector: { type: ['string', 'null'] },
    family: { type: ['string', 'null'] },
    code: { type: ['string', 'null'] },
    basis: { type: ['string', 'null'] },
    currency: { type: ['string', 'null'] },
    unit: { type: ['string', 'null'] },
    frequency: { type: ['string', 'null'] },
  },
  additionalProperties: false,
};

const SERIES_SCHEMA = {
  ...CARD_SCHEMA,
  required: [...CARD_SCHEMA.required, 'series_url'],
  properties: {
    ...CARD_SCHEMA.properties,
    series_url: { type: ['string', 'null'] },
  },
};

const POINT_SCHEMA = {
  type: 'object',
  required: ['date', 'mid'],
  properties: {
    date: { type: 'string', format: 'date' },
    mid: { type: ['number', 'null'] },
    low: { type: ['number', 'null'] },
    high: { type: ['number', 'null'] },
  },
  additionalProperties: false,
};

const SERVICE_PRICE_SCHEMA = {
  type: ['object', 'null'],
  required: ['amount', 'currency', 'period'],
  properties: {
    amount: { type: 'number' },
    currency: { type: 'string' },
    period: { type: 'string' },
  },
  additionalProperties: false,
};

const SERVICE_SCHEMA = {
  type: 'object',
  required: ['id', 'name', 'category', 'description', 'access', 'status', 'requires_account', 'requires_api_key', 'price', 'pricing_note', 'url', 'action_url', 'capabilities', 'notes'],
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    category: { type: 'string' },
    description: { type: 'string' },
    access: { type: 'string' },
    status: { type: 'string' },
    requires_account: { type: 'boolean' },
    requires_api_key: { type: 'boolean' },
    price: SERVICE_PRICE_SCHEMA,
    pricing_note: { type: ['string', 'null'] },
    url: { type: 'string' },
    action_url: { type: ['string', 'null'] },
    capabilities: { type: 'array', items: { type: 'string' } },
    notes: { type: 'array', items: { type: 'string' } },
  },
  additionalProperties: false,
};

/** Output schemas: the contract of `structuredContent`, one per tool. */
const OUTPUT_SCHEMAS = {
  search_markets: {
    type: 'object',
    required: ['source', 'build_id', 'generated_at', 'query', 'sector', 'family', 'count', 'results', 'note'],
    properties: {
      source: { type: 'string' },
      build_id: { type: 'string' },
      generated_at: { type: ['string', 'null'] },
      query: { type: ['string', 'null'] },
      sector: { type: ['string', 'null'] },
      family: { type: ['string', 'null'] },
      count: { type: 'integer', minimum: 0 },
      results: { type: 'array', items: CARD_SCHEMA },
      note: { type: 'string' },
    },
    additionalProperties: false,
  },
  get_market_window: {
    type: 'object',
    required: ['source', 'build_id', 'generated_at', 'as_of', 'series', 'window', 'points', 'note'],
    properties: {
      source: { type: 'string' },
      build_id: { type: 'string' },
      generated_at: { type: ['string', 'null'] },
      as_of: { type: ['string', 'null'] },
      series: SERIES_SCHEMA,
      window: {
        type: 'object',
        required: ['points', 'limit', 'first', 'last'],
        properties: {
          points: { type: 'integer', minimum: 0 },
          limit: { type: 'integer', minimum: 0 },
          first: { type: ['string', 'null'] },
          last: { type: ['string', 'null'] },
        },
        additionalProperties: false,
      },
      points: { type: 'array', items: POINT_SCHEMA },
      note: { type: 'string' },
    },
    additionalProperties: false,
  },
  list_sectors: {
    type: 'object',
    required: ['source', 'build_id', 'generated_at', 'total', 'unassigned', 'sectors', 'unassigned_family', 'families', 'note'],
    properties: {
      source: { type: 'string' },
      build_id: { type: 'string' },
      generated_at: { type: ['string', 'null'] },
      total: { type: 'integer', minimum: 0 },
      unassigned: { type: 'integer', minimum: 0 },
      sectors: {
        type: 'array',
        items: {
          type: 'object',
          required: ['id', 'count'],
          properties: { id: { type: 'string' }, count: { type: 'integer', minimum: 0 } },
          additionalProperties: false,
        },
      },
      unassigned_family: { type: 'integer', minimum: 0 },
      families: {
        type: 'array',
        items: {
          type: 'object',
          required: ['id', 'count'],
          properties: { id: { type: 'string' }, count: { type: 'integer', minimum: 0 } },
          additionalProperties: false,
        },
      },
      note: { type: 'string' },
    },
    additionalProperties: false,
  },
  get_available_services: {
    type: 'object',
    required: ['source', 'build_id', 'generated_at', 'updated_at', 'count', 'services', 'note'],
    properties: {
      source: { type: 'string' },
      build_id: { type: 'string' },
      generated_at: { type: ['string', 'null'] },
      updated_at: { type: 'string' },
      count: { type: 'integer', minimum: 0 },
      services: { type: 'array', items: SERVICE_SCHEMA },
      note: { type: 'string' },
    },
    additionalProperties: false,
  },
};

/**
 * Reads the public service catalog shipped beside the server code.
 * The catalog contains product metadata only, never market data.
 */
function loadServicesCatalog() {
  let raw;
  try {
    raw = readFileSync(SERVICES_FILE, 'utf8');
  } catch (error) {
    throw new PublicDataError('services_unavailable', `Cannot read the services catalog: ${error.message}`);
  }
  let catalog;
  try {
    catalog = JSON.parse(raw);
  } catch {
    throw new PublicDataError('services_unavailable', 'The services catalog is not valid JSON.');
  }
  if (
    !catalog ||
    typeof catalog !== 'object' ||
    typeof catalog.updated_at !== 'string' ||
    !Array.isArray(catalog.services)
  ) {
    throw new PublicDataError('services_unavailable', 'The services catalog is malformed.');
  }
  return catalog;
}

/**
 * Sliding-window limiter. In stdio the caller is the local user, but the same
 * counter is what a hosted transport must keep per session and per account.
 *
 * @param {{ max?: number, windowMs?: number, now?: () => number }} [options]
 */
export function createLimiter(options = {}) {
  const max = options.max ?? DEFAULT_RATE_LIMIT;
  const windowMs = options.windowMs ?? RATE_WINDOW_MS;
  const now = options.now ?? Date.now;
  /** @type {number[]} */
  const stamps = [];

  return {
    max,
    take() {
      const at = now();
      while (stamps.length && at - stamps[0] >= windowMs) stamps.shift();
      if (stamps.length >= max) {
        throw new PublicDataError(
          'rate_limit',
          `Rate limit reached: ${max} tool calls per hour. Try again later; the site gateway has the same limit.`,
        );
      }
      stamps.push(at);
    },
  };
}

/**
 * Minimal JSON Schema check: enough to reject wrong shapes with a useful message
 * without pulling a validation dependency into the repo.
 *
 * @param {Record<string, any>} schema
 * @param {unknown} value
 */
function validateArguments(schema, value) {
  if (value === undefined || value === null) value = {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new PublicDataError('invalid_arguments', '`arguments` must be an object.');
  }

  const input = /** @type {Record<string, unknown>} */ (value);
  const properties = schema.properties ?? {};

  for (const key of schema.required ?? []) {
    if (input[key] === undefined) {
      throw new PublicDataError('invalid_arguments', `Missing required argument "${key}".`);
    }
  }

  for (const key of Object.keys(input)) {
    if (!(key in properties)) {
      throw new PublicDataError(
        'invalid_arguments',
        `Unknown argument "${key}". Known arguments: ${Object.keys(properties).join(', ') || '(none)'}.`,
      );
    }
  }

  for (const [key, spec] of Object.entries(properties)) {
    const raw = input[key];
    if (raw === undefined) continue;

    if (spec.type === 'string') {
      if (typeof raw !== 'string') {
        throw new PublicDataError('invalid_arguments', `"${key}" must be a string.`);
      }
      if (spec.minLength !== undefined && raw.length < spec.minLength) {
        throw new PublicDataError('invalid_arguments', `"${key}" must be at least ${spec.minLength} characters.`);
      }
      if (spec.maxLength !== undefined && raw.length > spec.maxLength) {
        throw new PublicDataError('invalid_arguments', `"${key}" is limited to ${spec.maxLength} characters.`);
      }
      if (spec.enum && !spec.enum.includes(raw)) {
        throw new PublicDataError('invalid_arguments', `"${key}" must be one of: ${spec.enum.join(', ')}.`);
      }
    }

    if (spec.type === 'integer') {
      if (!Number.isInteger(raw)) {
        throw new PublicDataError('invalid_arguments', `"${key}" must be an integer.`);
      }
      if (spec.minimum !== undefined && raw < spec.minimum) {
        throw new PublicDataError('invalid_arguments', `"${key}" must be >= ${spec.minimum}.`);
      }
      if (spec.maximum !== undefined && raw > spec.maximum) {
        throw new PublicDataError('invalid_arguments', `"${key}" must be <= ${spec.maximum}.`);
      }
    }
  }

  return input;
}

/**
 * @param {ReturnType<import('./data.mjs').openCatalog>} catalog
 */
export function listTools(catalog) {
  const sectors = catalog.sectors();
  const families = catalog.families();

  return [
    {
      name: 'search_markets',
      title: 'Search assessed markets',
      description:
        'Find CommodityScope series by product, basis, port, sector or publication family. Returns catalog metadata only: name, slug, canonical url, path, public code (CS-…), sector, family, basis, currency, unit and frequency — never prices, dates or history. Provide at least one of query, sector or family. query is matched in English against the series name and basis ("urea Baltic", "naphtha MOP", "TCE clean"); the best matches come first and limit caps the answer. Use this tool first, then read the chosen series with get_market_window.',
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            minLength: 1,
            maxLength: MAX_QUERY_LENGTH,
            description:
              'Keywords in English, matched against the series name and basis, e.g. "urea Baltic", "naphtha MOP", "TCE clean". Optional when sector or family is provided.',
          },
          sector: {
            type: 'string',
            enum: sectors,
            description:
              'Optional commodity sector filter, e.g. energy, freight, steel or fertilizers. Combine with query or family to narrow the catalog.',
          },
          family: {
            type: 'string',
            enum: families,
            description:
              'Optional publication family filter (crude-gas, refined-products, freight, china, …). Combine with query or sector to narrow the catalog.',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: MAX_LIMIT,
            default: DEFAULT_LIMIT,
            description: `Maximum results to return, default ${DEFAULT_LIMIT}, maximum ${MAX_LIMIT}. Raise it only when the first page is too short; prefer narrowing query, sector or family.`,
          },
        },
        additionalProperties: false,
      },
      outputSchema: OUTPUT_SCHEMAS.search_markets,
      annotations: { title: 'Search assessed markets', readOnlyHint: true, openWorldHint: false },
    },
    {
      name: 'get_market_window',
      title: 'Read one published series window',
      description:
        'Read the newest published window of exactly one series, identified by its slug from search_markets. Returns series metadata (name, slug, url, series_url, path, sector, family, public code, basis, currency, unit, frequency), the window (points, limit, first and last date) and points[] with date, mid, low and high. Daily series return 30 points; weekly and monthly series return 6. as_of is the assessment date of the last point. Longer history and neighboring series are not available here — My Desk shows up to 90 days for accounts created from 1 January 2027, while accounts created and confirmed before that date keep the full published history. Cite series_url, and keep as_of, basis and unit attached to the number. Errors are returned as tool results with codes such as not_found, invalid_arguments, window_overflow or rate_limit.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: {
            type: 'string',
            minLength: 1,
            maxLength: 120,
            description:
              'Series slug from a search_markets result, e.g. "prilled-urea-fob-baltic" or "nola-granular-urea-daily". A market page can host several series; pick the slug whose name and basis match the question.',
          },
        },
        required: ['slug'],
        additionalProperties: false,
      },
      outputSchema: OUTPUT_SCHEMAS.get_market_window,
      annotations: { title: 'Read one published series window', readOnlyHint: true, openWorldHint: false },
    },
    {
      name: 'list_sectors',
      title: 'List catalog sectors and families',
      description:
        'List the catalog structure with counts and no prices: commodity sectors (energy, freight, steel, fertilizers, grains_feed, …), publication families (crude-gas, refined-products, freight, china, …), the total number of published series, and the counts of rows without a sector (unassigned) or without a family (unassigned_family). Use it to choose a sector or family filter for search_markets. Takes no arguments.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      outputSchema: OUTPUT_SCHEMAS.list_sectors,
      annotations: { title: 'List catalog sectors and families', readOnlyHint: true, openWorldHint: false },
    },
    {
      name: 'get_available_services',
      title: 'List available CommodityScope services',
      description:
        'List CommodityScope products and services with their access levels, status, price when public, and where to request or open access. Covers the free read-only MCP tools, the free My Desk account (30-day and 90-day history windows for new accounts; full published history for accounts created and confirmed before 1 January 2027), the Partner API (free key on request), CS Laboratory (paid analytics: request access, 30 USDT per month, first 100 members, price forecast is experimental) and Custom Analysis (paid, scoped per request). Informational only: this server remains read-only and free; it does not authenticate, sell or unlock any paid service. Takes no arguments.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      outputSchema: OUTPUT_SCHEMAS.get_available_services,
      annotations: { title: 'List available CommodityScope services', readOnlyHint: true, openWorldHint: false },
    },
  ];
}

/**
 * The canonical page plus the selected series code. Preserve any existing
 * selection, query parameters, their encoding and the page fragment.
 *
 * @param {{ url?: string | null, path?: string | null, code?: string | null }} series
 */
function seriesUrl(series) {
  if (!series.code || !series.path || !series.url) return series.url ?? null;
  const url = new URL(series.url);
  if (url.searchParams.has('series')) return series.url;
  // Append to the raw query so existing values and repeated keys stay intact.
  url.search += `${url.search ? '&' : '?'}series=${encodeURIComponent(series.code)}`;
  return url.href;
}

/**
 * @param {string} name
 * @param {unknown} rawArgs
 * @param {{ catalog: ReturnType<import('./data.mjs').openCatalog>, limiter: ReturnType<typeof createLimiter> }} context
 */
export function callTool(name, rawArgs, context) {
  const { catalog, limiter } = context;
  const tools = listTools(catalog);
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) {
    throw new PublicDataError(
      'unknown_tool',
      `Unknown tool "${name}". Available tools: ${tools.map((candidate) => candidate.name).join(', ')}.`,
    );
  }

  limiter.take();
  const args = validateArguments(tool.inputSchema, rawArgs);

  const provenance = {
    source: SOURCE,
    build_id: catalog.buildId,
    generated_at: catalog.generatedAt,
  };

  let payload;
  switch (tool.name) {
    case 'search_markets': {
      const results = catalog.search({
        query: typeof args.query === 'string' ? args.query : '',
        sector: typeof args.sector === 'string' ? args.sector : '',
        family: typeof args.family === 'string' ? args.family : '',
        limit: typeof args.limit === 'number' ? args.limit : DEFAULT_LIMIT,
      });
      payload = {
        ...provenance,
        query: args.query ?? null,
        sector: args.sector ?? null,
        family: args.family ?? null,
        count: results.length,
        results,
        note: NOTE_SEARCH,
      };
      break;
    }
    case 'get_market_window': {
      const series = catalog.series(String(args.slug));
      payload = {
        ...provenance,
        as_of: series.window.last,
        series: {
          name: series.name,
          slug: series.slug,
          url: series.url,
          series_url: seriesUrl(series),
          path: series.path,
          sector: series.sector,
          family: series.family,
          code: series.code,
          basis: series.basis,
          currency: series.currency,
          unit: series.unit,
          frequency: series.frequency,
        },
        window: series.window,
        points: series.points,
        note: NOTE_WINDOW,
      };
      break;
    }
    case 'list_sectors': {
      const summary = catalog.sectorSummary();
      const families = catalog.familySummary();
      payload = {
        ...provenance,
        total: summary.total,
        unassigned: summary.unassigned,
        sectors: summary.sectors,
        unassigned_family: families.unassigned,
        families: families.families,
        note: NOTE_SECTORS,
      };
      break;
    }
    case 'get_available_services': {
      const servicesCatalog = loadServicesCatalog();
      payload = {
        ...provenance,
        updated_at: servicesCatalog.updated_at,
        count: servicesCatalog.services.length,
        services: servicesCatalog.services,
        note: NOTE_SERVICES,
      };
      break;
    }
    default:
      throw new PublicDataError('unknown_tool', `Tool "${tool.name}" is declared but not implemented.`);
  }

  const text = JSON.stringify(payload, null, 2);
  if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
    throw new PublicDataError(
      'response_too_large',
      `Answer is ${Buffer.byteLength(text, 'utf8')} bytes, above the ${MAX_RESPONSE_BYTES} byte limit. Narrow the query.`,
    );
  }

  return { content: [{ type: 'text', text }], structuredContent: payload };
}

/** Exported for tests: the public window of a cadence. */
export { windowLimit };
