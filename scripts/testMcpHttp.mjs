/**
 * Contract and parity tests for the hosted MCP endpoint (`public/mcp.php`).
 *
 * The PHP endpoint runs under the real production layout — `release.json` in the
 * docroot, data in `../private-data/<buildId>` — and answers the same fixture as
 * the Node stdio server. Every tool answer is compared field by field with
 * `mcp/server.mjs`, so the two implementations cannot drift apart silently.
 *
 * Requires `php` in PATH (the gateway tests already do).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(TEST_DIR, '..');
const FIXTURE = path.join(REPO, 'mcp', 'test', 'fixtures', 'data');
const BUILD_ID = '20260101T000000-testfixture';

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function makeServerRoot() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cs-mcp-http-'));
  const docroot = path.join(root, 'docroot');
  mkdirSync(docroot, { recursive: true });
  copyFileSync(path.join(REPO, 'public', 'mcp.php'), path.join(docroot, 'mcp.php'));
  copyFileSync(path.join(REPO, 'public', 'mcp-services.json'), path.join(docroot, 'mcp-services.json'));
  writeFileSync(path.join(docroot, 'release.json'), `${JSON.stringify({ buildId: BUILD_ID })}\n`);
  cpSync(FIXTURE, path.join(root, 'private-data', BUILD_ID), { recursive: true });
  return { root, docroot };
}

async function startPhp(root, docroot, extraEnv = {}) {
  const port = await freePort();
  const child = spawn('php', ['-S', `127.0.0.1:${port}`, '-t', docroot], {
    cwd: REPO,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      CS_MCP_LOG_DIR: path.join(root, 'logs'),
      CS_MCP_RATE_DIR: path.join(root, 'rate'),
      ...extraEnv,
    },
  });

  const output = [];
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  const ready = new Promise((resolve) => {
    const timer = setTimeout(resolve, 5000);
    const onData = (chunk) => {
      output.push(chunk);
      if (chunk.includes('Development Server')) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
  });
  await ready;

  return {
    url: `http://127.0.0.1:${port}/mcp.php`,
    output: () => output.join(''),
    stop: () => {
      child.kill();
    },
  };
}

async function rpc(url, body, { method = 'POST', headers = {}, raw = false } = {}) {
  const response = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: raw ? body : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, headers: response.headers, text, json };
}

function readLogs(root) {
  const directory = path.join(root, 'logs');
  return readdirSync(directory).filter((name) => name.endsWith('.jsonl')).sort().flatMap((name) => (
    readFileSync(path.join(directory, name), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  ));
}

function toolPayload(response) {
  assert.equal(response.status, 200, response.text);
  const result = response.json.result;
  assert.ok(result && result.content, response.text);
  assert.equal(result.isError, undefined, response.text);
  const payload = JSON.parse(result.content[0].text);
  assert.deepEqual(result.structuredContent, payload, 'structuredContent matches the text payload');
  return payload;
}

/** Minimal stdio MCP client against the Node reference server. */
function startNodeServer(dataDir) {
  const child = spawn(process.execPath, [path.join(REPO, 'mcp', 'server.mjs'), '--data', dataDir], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map();
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    const message = JSON.parse(line);
    const resolve = pending.get(message.id);
    if (resolve) {
      pending.delete(message.id);
      resolve(message);
    }
  });
  let nextId = 0;
  return {
    request(method, params) {
      nextId += 1;
      const id = nextId;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timeout ${method}`)), 10_000);
        pending.set(id, (message) => {
          clearTimeout(timer);
          resolve(message);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    stop() {
      child.stdin.end();
      child.kill();
    },
  };
}

test('hosted endpoint answers exactly like the stdio server', async (t) => {
  const { root, docroot } = makeServerRoot();
  const server = await startPhp(root, docroot);
  const node = startNodeServer(FIXTURE);
  t.after(() => {
    server.stop();
    node.stop();
    rmSync(root, { recursive: true, force: true });
  });

  const init = await rpc(server.url, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
  }, { headers: { 'User-Agent': 'test-client/1' } });
  assert.equal(init.status, 200);
  assert.equal(init.json.result.serverInfo.name, 'commodityscope');
  assert.equal(init.json.result.protocolVersion, '2025-03-26');
  assert.match(init.headers.get('mcp-session-id') ?? '', /^[a-f0-9]{32}$/);
  const session = init.headers.get('mcp-session-id');

  const phpTools = await rpc(server.url, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const nodeTools = await node.request('tools/list', {});
  assert.equal(phpTools.status, 200);
  assert.deepEqual(
    phpTools.json.result.tools.map((tool) => tool.name),
    nodeTools.result.tools.map((tool) => tool.name),
  );
  for (const [index, tool] of phpTools.json.result.tools.entries()) {
    assert.deepEqual(tool.inputSchema, nodeTools.result.tools[index].inputSchema, `${tool.name} inputSchema`);
    assert.deepEqual(tool.outputSchema, nodeTools.result.tools[index].outputSchema, `${tool.name} outputSchema`);
  }

  const scenarios = [
    ['search_markets', { query: 'urea baltic', limit: 3 }],
    ['search_markets', { query: 'baltic' }],
    ['search_markets', { sector: 'energy' }],
    ['get_market_window', { slug: 'urea-fob-baltic' }],
    ['get_market_window', { slug: 'granular-urea-nola' }],
    ['list_sectors', {}],
    ['get_available_services', {}],
  ];
  for (const [name, args] of scenarios) {
    const php = await rpc(server.url, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: args } });
    const reference = await node.request('tools/call', { name, arguments: args });
    assert.deepEqual(toolPayload(php), JSON.parse(reference.result.content[0].text), `${name} ${JSON.stringify(args)}`);
  }

  const unknown = await rpc(server.url, {
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'drop_database', arguments: {} },
  });
  assert.equal(unknown.json.result.isError, true);
  assert.equal(JSON.parse(unknown.json.result.content[0].text).error.code, 'unknown_tool');

  const overflow = await rpc(server.url, {
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'get_market_window', arguments: { slug: 'overlong-weekly' } },
  });
  assert.equal(overflow.json.result.isError, true);
  assert.equal(JSON.parse(overflow.json.result.content[0].text).error.code, 'window_overflow');

  const notification = await fetch(server.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  assert.equal(notification.status, 202);
  assert.equal((await notification.text()).length, 0);

  const get = await fetch(server.url, { method: 'GET' });
  assert.equal(get.status, 405);
  assert.equal(get.headers.get('allow'), 'POST, OPTIONS');

  const broken = await rpc(server.url, '{not json', { raw: true });
  assert.equal(broken.status, 400);
  assert.equal(broken.json.error.code, -32700);

  const oversized = await rpc(server.url, { jsonrpc: '2.0', id: 6, method: 'ping', pad: 'x'.repeat(70_000) });
  assert.equal(oversized.status, 413);

  // Session header is echoed but optional; it must not change the answer.
  const withSession = await rpc(server.url, {
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'list_sectors', arguments: {} },
  }, { headers: { 'Mcp-Session-Id': session } });
  assert.equal(withSession.status, 200);

  const lines = readLogs(root);
  const initializations = lines.filter((line) => line.method === 'initialize');
  const calls = lines.filter((line) => line.method === 'tools/call');
  assert.equal(initializations.length, 1);
  assert.equal(initializations[0].client_name, 'test');
  assert.equal(initializations[0].client_version, '1');
  assert.equal(initializations[0].protocol_version, '2025-03-26');
  assert.equal(initializations[0].session, session.slice(0, 8));
  assert.equal(initializations[0].ua, 'test-client/1');
  assert.equal(initializations[0].status, 'ok');
  assert.equal(calls.length, scenarios.length + 3, 'one log line per tool call, including errors');
  assert.equal(lines.length, initializations.length + calls.length, 'other methods are not logged');
  assert.ok(lines.every((line) => typeof line.ip === 'string' && line.ip.length === 16 && !line.ip.includes('.')));
  const linkedCall = calls.find((line) => line.session === initializations[0].session);
  assert.ok(linkedCall, 'the initialized session can be linked to its tool call');
  assert.equal(linkedCall.ip, initializations[0].ip);
  assert.equal(linkedCall.tool, 'list_sectors');
  assert.deepEqual(
    [...new Set(calls.filter((line) => line.status === 'ok').map((line) => line.tool))].sort(),
    ['get_available_services', 'get_market_window', 'list_sectors', 'search_markets'],
  );
  assert.ok(lines.some((line) => line.status === 'unknown_tool'));
  assert.ok(lines.some((line) => line.status === 'window_overflow'));
  assert.match(server.output(), /POST \/mcp\.php/);
});

test('initialize logging tolerates missing and malformed client metadata', async (t) => {
  const { root, docroot } = makeServerRoot();
  const server = await startPhp(root, docroot);
  t.after(() => {
    server.stop();
    rmSync(root, { recursive: true, force: true });
  });

  const scenarios = [
    { label: 'no clientInfo', params: {}, name: '', version: '' },
    { label: 'clientInfo is not an object', params: { clientInfo: 'unexpected' }, name: '', version: '' },
    { label: 'non-string fields', params: { clientInfo: { name: ['unexpected'], version: 3 } }, name: '', version: '' },
    {
      label: 'escaped text and bounded fields',
      params: { clientInfo: { name: 'Cursor\n"client"', version: 'v'.repeat(512), extra: 'do-not-log' } },
      name: 'Cursor\n"client"',
      version: 'v'.repeat(120),
    },
  ];

  for (const [index, scenario] of scenarios.entries()) {
    await t.test(scenario.label, async () => {
      const response = await rpc(server.url, { jsonrpc: '2.0', id: index + 1, method: 'initialize', params: scenario.params });
      assert.equal(response.status, 200, response.text);
      const session = response.headers.get('mcp-session-id');
      assert.match(session ?? '', /^[a-f0-9]{32}$/);
      const entries = readLogs(root);
      assert.equal(entries.length, index + 1, 'one JSONL record per initialize');
      const entry = entries.at(-1);
      assert.equal(entry.method, 'initialize');
      assert.equal(entry.client_name, scenario.name);
      assert.equal(entry.client_version, scenario.version);
      assert.equal(entry.protocol_version, response.json.result.protocolVersion);
      assert.equal(entry.session, session.slice(0, 8));
      assert.ok(!JSON.stringify(entry).includes('do-not-log'), 'only selected metadata fields are logged');
    });
  }
});

test('initialize still succeeds when the log directory is unavailable', async (t) => {
  const { root, docroot } = makeServerRoot();
  const blockedDirectory = path.join(root, 'blocked-logs');
  writeFileSync(blockedDirectory, 'not a directory');
  const server = await startPhp(root, docroot, { CS_MCP_LOG_DIR: blockedDirectory });
  t.after(() => {
    server.stop();
    rmSync(root, { recursive: true, force: true });
  });

  const response = await rpc(server.url, {
    jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'test', version: '1' } },
  });
  assert.equal(response.status, 200, response.text);
  assert.equal(response.json.result.serverInfo.name, 'commodityscope');
  assert.match(response.headers.get('mcp-session-id') ?? '', /^[a-f0-9]{32}$/);
});

test('series links preserve query parameters, fragments and existing selections', async (t) => {
  const { root, docroot } = makeServerRoot();
  const dataDir = path.join(root, 'private-data', BUILD_ID);
  const seriesFile = path.join(dataDir, 'series', 'granular-urea-nola.json');
  const series = JSON.parse(readFileSync(seriesFile, 'utf8'));
  const server = await startPhp(root, docroot);
  const node = startNodeServer(dataDir);
  t.after(() => {
    server.stop();
    node.stop();
    rmSync(root, { recursive: true, force: true });
  });

  const scenarios = [
    {
      name: 'freight route query',
      path: '/freight/flows/clean-tanker?route=ara-arabian-gulf',
      expected: 'https://commodityscope.com/freight/flows/clean-tanker?route=ara-arabian-gulf&series=CS-FERT-UREA-NOLA',
    },
    {
      name: 'market series anchor',
      path: '/markets/naphtha-japan-cfr#series-naphtha-japan-forward',
      expected: 'https://commodityscope.com/markets/naphtha-japan-cfr?series=CS-FERT-UREA-NOLA#series-naphtha-japan-forward',
    },
    {
      name: 'query and anchor preserve encoded values and repeated parameters',
      path: '/freight/flows/clean-tanker?route=ara-arabian-gulf&label=ARA%20Gulf&tag=one&tag=two#details',
      expected: 'https://commodityscope.com/freight/flows/clean-tanker?route=ara-arabian-gulf&label=ARA%20Gulf&tag=one&tag=two&series=CS-FERT-UREA-NOLA#details',
    },
    {
      name: 'existing series selection is unchanged',
      path: '/freight/flows/clean-tanker?route=ara-arabian-gulf&series=CS-EXISTING#details',
      expected: 'https://commodityscope.com/freight/flows/clean-tanker?route=ara-arabian-gulf&series=CS-EXISTING#details',
    },
  ];
  for (const scenario of scenarios) {
    await t.test(scenario.name, async () => {
      // Change only the isolated projection, never the shared fixture.
      writeFileSync(seriesFile, `${JSON.stringify({ ...series, path: scenario.path })}\n`);
      const params = { name: 'get_market_window', arguments: { slug: series.slug } };
      const php = toolPayload(await rpc(server.url, { jsonrpc: '2.0', id: 1, method: 'tools/call', params }));
      const reference = await node.request('tools/call', params);
      assert.equal(reference.result.isError, undefined);
      const stdio = JSON.parse(reference.result.content[0].text);
      for (const [transport, payload] of [['PHP', php], ['Node', stdio]]) {
        assert.equal(payload.series.url, `https://commodityscope.com${scenario.path}`, `${transport} canonical URL`);
        assert.equal(payload.series.series_url, scenario.expected, `${transport} selected series URL`);
      }
      assert.deepEqual(php, stdio);
    });
  }
});

test('rate limit is per session and per IP', async (t) => {
  const { root, docroot } = makeServerRoot();
  const server = await startPhp(root, docroot, { CS_MCP_RATE_LIMIT: '1', CS_MCP_RATE_WINDOW: '3600' });
  t.after(() => {
    server.stop();
    rmSync(root, { recursive: true, force: true });
  });

  const init = await rpc(server.url, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  const session = init.headers.get('mcp-session-id');
  const call = (id) => rpc(server.url, {
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name: 'list_sectors', arguments: {} },
  }, { headers: { 'Mcp-Session-Id': session } });

  const first = await call(2);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-ratelimit-limit'), '1');

  const second = await call(3);
  assert.equal(second.status, 429);
  assert.equal(second.json.error.code, -32029);
  assert.ok(Number(second.headers.get('retry-after')) > 0);
});

test('missing projection is reported as a tool error, not a crash', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cs-mcp-http-empty-'));
  const docroot = path.join(root, 'docroot');
  mkdirSync(docroot, { recursive: true });
  copyFileSync(path.join(REPO, 'public', 'mcp.php'), path.join(docroot, 'mcp.php'));
  const server = await startPhp(root, docroot);
  t.after(() => {
    server.stop();
    rmSync(root, { recursive: true, force: true });
  });

  const call = await rpc(server.url, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'list_sectors', arguments: {} },
  });
  assert.equal(call.status, 200);
  assert.equal(call.json.result.isError, true);
  assert.equal(JSON.parse(call.json.result.content[0].text).error.code, 'data_dir');

  const list = await rpc(server.url, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(list.status, 503);
  assert.equal(list.json.error.code, -32603);
});
