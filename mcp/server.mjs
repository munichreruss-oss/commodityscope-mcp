#!/usr/bin/env node
/**
 * CommodityScope MCP server (stdio transport).
 *
 * Speaks newline-delimited JSON-RPC 2.0 on stdin/stdout, the MCP stdio framing.
 * Logs go to stderr only: stdout is the protocol.
 *
 * Tools live in `tools.mjs`, data access in `data.mjs`. This file is transport,
 * framing and error mapping, nothing else.
 *
 * Usage:
 *   node mcp/server.mjs [--data <projection dir>] [--max-calls <n>]
 */

import { createInterface } from 'node:readline';

import { PublicDataError, openCatalog, resolveDataDir } from './data.mjs';
import { callTool, createLimiter, listTools } from './tools.mjs';

const SERVER_NAME = 'commodityscope';
const SERVER_TITLE = 'CommodityScope';
const SERVER_VERSION = '1.2.0';
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_PROTOCOL = '2025-06-18';

const INSTRUCTIONS = [
  'CommodityScope publishes assessed prices for physical commodity markets, seaborne freight and delivered costs.',
  '',
  'Workflow: call search_markets to find a series, then get_market_window to read its newest published window. One call returns one series: 30 points for daily series, 6 for weekly or monthly. Do not ask for the whole board or a full history: neither is available here. Longer history is available in My Desk: accounts created from 1 January 2027 can view up to 90 days, while accounts created and confirmed before that date keep the full published history.',
  '',
  'Every answer carries build_id, the canonical url, the public series code and as_of. Cite series_url when it is present, otherwise the url; quote the assessment date, and keep the basis and unit attached to the number. These are published assessments, not live exchange quotes.',
  '',
  'Free read-only commodity data is available through the tools here. Optional paid analytics are provided by CS Laboratory and Custom Analysis; call get_available_services for current offerings, prices and access requirements.',
].join('\n');

const USAGE = [
  'CommodityScope MCP server (stdio)',
  '',
  'Usage: node mcp/server.mjs [options]',
  '',
  'Options:',
  '  --data <dir>       Published projection directory (manifest.json + list.json)',
  '  --max-calls <n>    Tool calls per hour for this process (default 120)',
  '  --help             Show this help',
  '  --version          Print the server version',
  '',
  'Without --data the server uses CS_MCP_DATA_DIR, then private-data/<buildId>',
  'from dist/release.json, then the newest tmp/public-data/<buildId> build.',
].join('\n');

function log(message) {
  process.stderr.write(`[commodityscope-mcp] ${message}\n`);
}

function rpcError(code, message) {
  const error = new Error(message);
  error.rpcCode = code;
  return error;
}

function parseArgs(argv) {
  const options = { data: undefined, maxCalls: undefined, help: false, version: false };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case '--data': {
        const value = argv[index + 1];
        if (!value) throw new Error('--data needs a directory.');
        options.data = value;
        index += 1;
        break;
      }
      case '--max-calls': {
        const value = Number(argv[index + 1]);
        if (!Number.isInteger(value) || value < 1) throw new Error('--max-calls needs a positive integer.');
        options.maxCalls = value;
        index += 1;
        break;
      }
      case '--help':
      case '-h':
        options.help = true;
        break;
      case '--version':
      case '-v':
        options.version = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

function negotiateProtocol(requested) {
  if (typeof requested === 'string' && SUPPORTED_PROTOCOLS.includes(requested)) return requested;
  return DEFAULT_PROTOCOL;
}

/**
 * @param {any} message parsed JSON-RPC message
 * @param {{ catalog: ReturnType<typeof openCatalog>, limiter: ReturnType<typeof createLimiter> }} context
 * @returns {any} JSON-RPC response object, or null for notifications
 */
function handle(message, context) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    throw rpcError(-32600, 'Invalid Request');
  }

  const hasId = message.id !== undefined && message.id !== null;
  const id = hasId ? message.id : null;
  const method = message.method;

  if (typeof method !== 'string' || !method) {
    throw rpcError(-32600, 'Invalid Request: method must be a string.');
  }

  if (!hasId) {
    // Notifications expect no answer. `notifications/initialized` is the only one
    // this server needs; anything else is ignored on purpose.
    return null;
  }

  switch (method) {
    case 'initialize': {
      const requested = message.params?.protocolVersion;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiateProtocol(requested),
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, title: SERVER_TITLE, version: SERVER_VERSION },
          instructions: INSTRUCTIONS,
        },
      };
    }

    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };

    case 'tools/list':
      return { jsonrpc: '2.0', id, result: { tools: listTools(context.catalog) } };

    case 'tools/call': {
      const name = message.params?.name;
      if (typeof name !== 'string' || !name) {
        throw rpcError(-32602, 'Invalid params: tools/call needs a tool name.');
      }
      const args = message.params?.arguments;
      try {
        return { jsonrpc: '2.0', id, result: callTool(name, args, context) };
      } catch (error) {
        const code = error instanceof PublicDataError ? error.code : 'internal';
        const text = error instanceof PublicDataError ? error.message : 'Internal error while reading the published data.';
        if (!(error instanceof PublicDataError)) log(`tool ${name} failed: ${error?.stack ?? error}`);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ error: { code, message: text } }, null, 2) }],
            isError: true,
          },
        };
      }
    }

    default:
      throw rpcError(-32601, `Method not found: ${method}`);
  }
}

function send(response) {
  if (!response) return;
  process.stdout.write(`${JSON.stringify(response)}\n`);
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    log(error.message);
    process.stderr.write(`${USAGE}\n`);
    process.exit(2);
  }

  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  if (options.version) {
    process.stdout.write(`${SERVER_VERSION}\n`);
    return;
  }

  let resolved;
  let catalog;
  try {
    resolved = resolveDataDir(options.data);
    catalog = openCatalog(resolved.dir);
  } catch (error) {
    log(error instanceof PublicDataError ? error.message : `${error?.stack ?? error}`);
    process.exit(1);
  }

  log(`data ${catalog.dir} (build ${catalog.buildId}, via ${resolved.origin})`);
  const limiter = createLimiter(options.maxCalls ? { max: options.maxCalls } : {});
  const context = { catalog, limiter };

  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });

  input.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let message;
    try {
      message = JSON.parse(trimmed);
    } catch (error) {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${error.message}` } });
      return;
    }

    try {
      send(handle(message, context));
    } catch (error) {
      if (error?.rpcCode) {
        send({ jsonrpc: '2.0', id: message?.id ?? null, error: { code: error.rpcCode, message: error.message } });
        return;
      }
      log(`unhandled: ${error?.stack ?? error}`);
      send({ jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32603, message: 'Internal error.' } });
    }
  });

  input.on('close', () => {
    process.exit(0);
  });

  process.stdout.on('error', (error) => {
    if (error?.code === 'EPIPE') process.exit(0);
    log(`stdout error: ${error?.message ?? error}`);
  });
}

main();
