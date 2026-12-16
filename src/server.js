#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDesktopBackend } from './backends/desktop.js';
import { createAndroidBackend } from './backends/android.js';
import { createCodexBackend } from './backends/codex.js';
import { createToolRegistry } from './tools.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PACKAGE = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8'));
const SERVER_NAME = PACKAGE.name ?? 'newest-desktop-control';
const SERVER_VERSION = PACKAGE.version ?? '0.0.0';

const registry = createToolRegistry({
  desktop: createDesktopBackend(),
  android: createAndroidBackend(),
  codex: createCodexBackend(),
});

if (process.argv.includes('--status')) {
  const result = await registry.callTool('backend_status', {});
  // Wait for the write to flush before exiting: process.exit() truncates
  // pending stdout on a pipe and `npm run status` would parse half a JSON doc.
  await new Promise((resolve) => {
    process.stdout.write(`${result.content?.[0]?.text ?? '{}'}\n`, resolve);
  });
  process.exit(0);
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const DEFAULT_PROTOCOL_VERSION = '2025-06-18';
const SUPPORTED_PROTOCOL_VERSIONS = new Set([DEFAULT_PROTOCOL_VERSION, '2025-03-26', '2024-11-05']);
const MAX_LINE_BYTES = 1024 * 1024;

/**
 * A JSON-RPC notification carries no id and must never be answered. Requests
 * (id present) get an error response.
 */
function sendError(id, code, message) {
  if (id === undefined) return;
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handle(request) {
  const id = request.id;
  if (request.method === 'initialize') {
    // Negotiate: echo the client's version only when we actually support it.
    const requested = request.params?.protocolVersion;
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion,
        capabilities: { tools: { listChanged: true } },
        serverInfo: {
          name: SERVER_NAME,
          title: 'Newest Desktop Control',
          version: SERVER_VERSION,
        },
      },
    });
    return;
  }

  if (request.method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (request.method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: registry.listTools() });
    return;
  }

  if (request.method === 'tools/call') {
    const { name, arguments: args = {} } = request.params ?? {};
    if (typeof name !== 'string' || !name) {
      sendError(id, -32602, 'tools/call requires params.name');
      return;
    }
    if (args !== null && typeof args !== 'object') {
      sendError(id, -32602, 'tools/call params.arguments must be an object');
      return;
    }
    const result = await registry.callTool(name, args ?? {});
    send({ jsonrpc: '2.0', id, result });
    return;
  }

  if (request.method === 'resources/list') {
    // No resources are exposed; answer explicitly instead of erroring so
    // clients that probe resources during handshake degrade quietly.
    send({ jsonrpc: '2.0', id, result: { resources: [] } });
    return;
  }

  if (request.method === 'prompts/list') {
    send({ jsonrpc: '2.0', id, result: { prompts: [] } });
    return;
  }

  if (request.method?.startsWith('notifications/')) return;

  sendError(id, -32601, `Method not found: ${request.method}`);
}

// A client that never sends a newline would otherwise grow the buffer until
// the process dies. Frame size is capped instead.
process.on('uncaughtException', (error) => {
  process.stderr.write(`[newest-desktop-control] uncaught: ${error?.stack ?? error}\n`);
});
process.on('unhandledRejection', (reason) => {
  process.stderr.write(`[newest-desktop-control] unhandled rejection: ${reason?.stack ?? reason}\n`);
});

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  if (buffer.length > MAX_LINE_BYTES && buffer.indexOf('\n') === -1) {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Frame exceeds ${MAX_LINE_BYTES} bytes` } });
    buffer = '';
    return;
  }
  while (true) {
    const newline = buffer.indexOf('\n');
    if (newline === -1) break;
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;

    let request;
    try {
      request = JSON.parse(line);
    } catch (error) {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: error.message } });
      continue;
    }

    void handle(request).catch((error) => {
      sendError(request?.id === undefined ? undefined : (request?.id ?? null), -32603, error?.message ?? 'Internal error');
    });
  }
});
