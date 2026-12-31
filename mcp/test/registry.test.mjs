import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function readJson(relative) {
  return JSON.parse(readFileSync(path.join(ROOT, relative), 'utf8'));
}

function readVersion(relative, pattern) {
  const match = readFileSync(path.join(ROOT, relative), 'utf8').match(pattern);
  assert.ok(match, `version not found in ${relative}`);
  return match[1];
}

function assertNoSecrets(value, trail = '$') {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoSecrets(item, `${trail}[${index}]`));
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    assert.doesNotMatch(key, /token|secret|private|password/i, `${trail}.${key}`);
    assertNoSecrets(child, `${trail}.${key}`);
  }
}

test('registry server.json is versioned metadata without secrets', () => {
  const server = readJson('mcp/registry/server.json');
  assert.equal(server.$schema, 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json');
  assert.equal(server.name, 'com.commodityscope/market-data');
  assert.equal(server.title, 'CommodityScope');
  assert.match(server.version, /^\d+\.\d+\.\d+$/);
  assert.ok(server.description.length > 0 && server.description.length <= 100);
  assert.equal(server.websiteUrl, 'https://commodityscope.com');
  assert.deepEqual(server.remotes, [{ type: 'streamable-http', url: 'https://commodityscope.com/mcp' }]);
  assert.ok(Array.isArray(server.icons) && server.icons.length > 0);
  assertNoSecrets(server);
});

test('server card matches the runtime version and the public endpoint', () => {
  const card = readJson('public/.well-known/mcp/server-card.json');
  const nodeVersion = readVersion('mcp/server.mjs', /const SERVER_VERSION = '([^']+)'/);
  const phpVersion = readVersion('public/mcp.php', /const MCP_SERVER_VERSION = '([^']+)'/);

  assert.equal(nodeVersion, phpVersion, 'Node and PHP runtime versions differ');
  assert.equal(card.serverInfo.name, 'commodityscope');
  assert.equal(card.serverInfo.version, nodeVersion);
  assert.equal(card.transport.type, 'streamable-http');
  assert.equal(card.transport.endpoint, 'https://commodityscope.com/mcp');
  assert.equal(card.capabilities.tools.listChanged, false);
  assert.equal(card.authentication.required, false);
  assertNoSecrets(card);
});
