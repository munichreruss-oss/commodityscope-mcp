import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(TEST_DIR, '..', 'server.mjs');
const FIXTURE = path.join(TEST_DIR, 'fixtures', 'data');

/**
 * Minimal MCP client over stdio: writes newline-delimited JSON-RPC and resolves
 * by id, so the test sees exactly what a real client sees.
 */
function startClient() {
  const child = spawn(process.execPath, [SERVER, '--data', FIXTURE], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  /** @type {Map<number, (message: any) => void>} */
  const pending = new Map();
  /** @type {unknown[]} */
  const stray = [];
  /** @type {string[]} */
  const stderr = [];

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => stderr.push(chunk));

  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      stray.push(line);
      return;
    }
    if (message.id != null && pending.has(message.id)) {
      const resolve = pending.get(message.id);
      pending.delete(message.id);
      resolve(message);
      return;
    }
    stray.push(message);
  });

  let nextId = 0;

  return {
    stray,
    stderr: () => stderr.join(''),
    request(method, params) {
      nextId += 1;
      const id = nextId;
      const answer = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`timed out waiting for ${method}`));
        }, 10_000);
        pending.set(id, (message) => {
          clearTimeout(timer);
          resolve(message);
        });
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      return answer;
    },
    notify(method, params) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    },
    close() {
      child.stdin.end();
      child.kill();
    },
  };
}

function toolPayload(response) {
  assert.ok(response.result, `expected a result, got ${JSON.stringify(response)}`);
  assert.equal(response.result.isError, undefined);
  const payload = JSON.parse(response.result.content[0].text);
  assert.deepEqual(response.result.structuredContent, payload);
  return payload;
}

/** Minimal JSON Schema check for the subset used by tool outputSchema. */
function assertMatchesSchema(schema, value, trail = '$') {
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  const actual = value === null ? 'null'
    : Array.isArray(value) ? 'array'
      : Number.isInteger(value) ? 'integer'
        : typeof value;
  assert.ok(
    types.includes(actual) || (actual === 'integer' && types.includes('number')),
    `${trail}: expected ${types.join('|')}, got ${actual}`,
  );
  if (actual === 'object') {
    for (const key of schema.required ?? []) {
      assert.ok(Object.hasOwn(value, key), `${trail}: missing required property ${key}`);
    }
    for (const [key, child] of Object.entries(schema.properties ?? {})) {
      if (Object.hasOwn(value, key)) assertMatchesSchema(child, value[key], `${trail}.${key}`);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        assert.ok(Object.hasOwn(schema.properties ?? {}, key), `${trail}: unexpected property ${key}`);
      }
    }
  }
  if (actual === 'array') {
    value.forEach((item, index) => assertMatchesSchema(schema.items, item, `${trail}[${index}]`));
  }
  if ((actual === 'integer' || actual === 'number') && schema.minimum !== undefined) {
    assert.ok(value >= schema.minimum, `${trail}: ${value} is below ${schema.minimum}`);
  }
}

test('initialize negotiates the protocol and describes the server', async (t) => {
  const client = startClient();
  t.after(() => client.close());

  const response = await client.request('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'test-client', version: '1.0.0' },
  });

  assert.equal(response.jsonrpc, '2.0');
  assert.equal(response.result.protocolVersion, '2025-03-26');
  assert.equal(response.result.serverInfo.name, 'commodityscope');
  assert.equal(response.result.capabilities.tools.listChanged, false);
  assert.ok(response.result.instructions.includes('get_market_window'));
  assert.ok(response.result.instructions.includes('get_available_services'));
});

test('an unknown protocol version falls back to the newest supported one', async (t) => {
  const client = startClient();
  t.after(() => client.close());

  const response = await client.request('initialize', { protocolVersion: '1999-01-01' });
  assert.equal(response.result.protocolVersion, '2025-06-18');
});

test('tools/list exposes the four read-only tools', async (t) => {
  const client = startClient();
  t.after(() => client.close());

  const response = await client.request('tools/list', {});
  const names = response.result.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, ['get_available_services', 'get_market_window', 'list_sectors', 'search_markets']);
  for (const tool of response.result.tools) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.outputSchema.type, 'object');
    assert.ok(Array.isArray(tool.outputSchema.required) && tool.outputSchema.required.length > 0, tool.name);
  }
});

test('search_markets answers with catalog metadata only', async (t) => {
  const client = startClient();
  t.after(() => client.close());

  const response = await client.request('tools/call', {
    name: 'search_markets',
    arguments: { query: 'urea' },
  });
  const payload = toolPayload(response);

  assert.equal(payload.source, 'CommodityScope');
  assert.equal(payload.build_id, '20260101T000000-testfixture');
  assert.equal(payload.count, 2);
  assert.equal(payload.results[0].points, undefined);
  assert.ok(payload.note.includes('no levels'));
});

test('get_market_window answers with one published window', async (t) => {
  const client = startClient();
  t.after(() => client.close());

  const response = await client.request('tools/call', {
    name: 'get_market_window',
    arguments: { slug: 'urea-fob-baltic' },
  });
  const payload = toolPayload(response);

  assert.equal(payload.as_of, '2026-10-30');
  assert.equal(payload.window.points, 30);
  assert.equal(payload.points.length, 30);
  assert.equal(payload.series.unit, 'USD/mt');
  assert.equal(payload.series.url, 'https://commodityscope.com/markets/urea-fob-baltic?series=CS-FERT-UREA-BALTIC');
  assert.equal(payload.series.series_url, payload.series.url);
  assert.ok(payload.note.includes('My Desk'));

  const selected = await client.request('tools/call', {
    name: 'get_market_window',
    arguments: { slug: 'granular-urea-nola' },
  });
  const selectedPayload = toolPayload(selected);
  assert.equal(selectedPayload.series.code, 'CS-FERT-UREA-NOLA');
  assert.equal(selectedPayload.series.family, 'fertilizers');
  assert.equal(
    selectedPayload.series.series_url,
    'https://commodityscope.com/markets/granular-urea-nola?series=CS-FERT-UREA-NOLA',
  );
});

test('list_sectors answers with counts', async (t) => {
  const client = startClient();
  t.after(() => client.close());

  const response = await client.request('tools/call', { name: 'list_sectors', arguments: {} });
  const payload = toolPayload(response);
  assert.equal(payload.total, 4);
  assert.deepEqual(payload.sectors[0], { id: 'fertilizers', count: 3 });
  assert.deepEqual(payload.families, [{ id: 'fertilizers', count: 1 }]);
  assert.equal(payload.unassigned_family, 3);
});

test('get_available_services returns the real service catalog and access terms', async (t) => {
  const client = startClient();
  t.after(() => client.close());

  const response = await client.request('tools/call', { name: 'get_available_services', arguments: {} });
  const payload = toolPayload(response);
  assert.equal(payload.source, 'CommodityScope');
  assert.equal(payload.updated_at, '2026-12-31');
  assert.equal(payload.count, payload.services.length);
  assert.deepEqual(
    payload.services.map((service) => service.id).sort(),
    ['commodityscope_mcp', 'cs_laboratory', 'custom_analysis', 'my_desk', 'partner_api'],
  );

  const mcp = payload.services.find((service) => service.id === 'commodityscope_mcp');
  assert.equal(mcp.access, 'free');
  assert.equal(mcp.price, null);
  assert.equal(mcp.requires_account, false);
  assert.equal(mcp.requires_api_key, false);

  const laboratory = payload.services.find((service) => service.id === 'cs_laboratory');
  assert.equal(laboratory.access, 'paid_request_access');
  assert.equal(laboratory.status, 'early_access');
  assert.deepEqual(laboratory.price, { amount: 30, currency: 'USDT', period: 'month' });
  assert.equal(laboratory.action_url, 'https://commodityscope.com/laboratory#request');
  assert.ok(laboratory.capabilities.includes('price_forecast'));
  assert.ok(laboratory.notes.some((note) => note.includes('Experimental')));
  assert.ok(payload.note.includes('not tools of this server'));
});

test('structuredContent satisfies each tool outputSchema', async (t) => {
  const client = startClient();
  t.after(() => client.close());

  const listed = await client.request('tools/list', {});
  const schemas = new Map(listed.result.tools.map((tool) => [tool.name, tool.outputSchema]));
  const scenarios = [
    ['search_markets', { query: 'urea', limit: 2 }],
    ['get_market_window', { slug: 'granular-urea-nola' }],
    ['list_sectors', {}],
    ['get_available_services', {}],
  ];

  for (const [name, args] of scenarios) {
    const response = await client.request('tools/call', { name, arguments: args });
    const payload = toolPayload(response);
    assertMatchesSchema(schemas.get(name), payload, name);
  }
});

test('tool errors are reported as tool results, not protocol failures', async (t) => {
  const client = startClient();
  t.after(() => client.close());

  const unknown = await client.request('tools/call', { name: 'drop_database', arguments: {} });
  assert.equal(unknown.result.isError, true);
  assert.equal(JSON.parse(unknown.result.content[0].text).error.code, 'unknown_tool');

  const badLimit = await client.request('tools/call', {
    name: 'search_markets',
    arguments: { query: 'urea', limit: 500 },
  });
  assert.equal(badLimit.result.isError, true);
  assert.equal(JSON.parse(badLimit.result.content[0].text).error.code, 'invalid_arguments');

  const missing = await client.request('tools/call', {
    name: 'get_market_window',
    arguments: { slug: 'not-published' },
  });
  assert.equal(missing.result.isError, true);
  assert.equal(JSON.parse(missing.result.content[0].text).error.code, 'not_found');

  const noSlug = await client.request('tools/call', { name: 'get_market_window', arguments: {} });
  assert.equal(noSlug.result.isError, true);
  assert.equal(JSON.parse(noSlug.result.content[0].text).error.code, 'invalid_arguments');

  const extraArg = await client.request('tools/call', {
    name: 'get_available_services',
    arguments: { include_prices: true },
  });
  assert.equal(extraArg.result.isError, true);
  assert.equal(JSON.parse(extraArg.result.content[0].text).error.code, 'invalid_arguments');
});

test('notifications get no answer and stdout stays protocol-only', async (t) => {
  const client = startClient();
  t.after(() => client.close());

  await client.request('initialize', { protocolVersion: '2025-06-18' });
  client.notify('notifications/initialized', {});

  const pong = await client.request('ping', {});
  assert.deepEqual(pong.result, {});
  assert.deepEqual(client.stray, []);
});
