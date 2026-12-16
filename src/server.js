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
  process.stdout.write(`${result.content?.[0]?.text ?? '{}'}\n`);
  process.exit(0);
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const DEFAULT_PROTOCOL_VERSION = '2025-06-18';

async function handle(request) {
  const id = request.id;
  if (request.method === 'initialize') {
    const protocolVersion = request.params?.protocolVersion ?? DEFAULT_PROTOCOL_VERSION;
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
      send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'tools/call requires params.name' } });
      return;
    }
    if (args !== null && typeof args !== 'object') {
      send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'tools/call params.arguments must be an object' } });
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

  send({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${request.method}` },
  });
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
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
      send({
        jsonrpc: '2.0',
        id: request?.id ?? null,
        error: { code: -32603, message: error?.message ?? 'Internal error' },
      });
    });
  }
});
