#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDesktopBackend } from './backends/desktop.js';
import { createAndroidBackend } from './backends/android.js';
import { createCodexBackend } from './backends/codex.js';
import { createToolRegistry } from './tools.js';
import { createRpcHandler } from './rpc.js';
import { createHttpServer, MIN_TOKEN_LENGTH } from './http.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PACKAGE = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8'));
const SERVER_NAME = PACKAGE.name ?? 'newest-desktop-control';
const SERVER_VERSION = PACKAGE.version ?? '0.0.0';

const registry = createToolRegistry({
  desktop: createDesktopBackend(),
  android: createAndroidBackend(),
  codex: createCodexBackend(),
});

const respond = createRpcHandler({ registry, serverName: SERVER_NAME, serverVersion: SERVER_VERSION });

if (process.argv.includes('--status')) {
  const result = await registry.callTool('backend_status', {});
  // Wait for the write to flush before exiting: process.exit() truncates
  // pending stdout on a pipe and `npm run status` would parse half a JSON doc.
  await new Promise((resolve) => {
    process.stdout.write(`${result.content?.[0]?.text ?? '{}'}\n`, resolve);
  });
  process.exit(0);
}

process.on('uncaughtException', (error) => {
  process.stderr.write(`[newest-desktop-control] uncaught: ${error?.stack ?? error}\n`);
});
process.on('unhandledRejection', (reason) => {
  process.stderr.write(`[newest-desktop-control] unhandled rejection: ${reason?.stack ?? reason}\n`);
});

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

// --- optional HTTP transport -------------------------------------------------
// `--http [port]` (or NEWEST_DC_HTTP_PORT) serves the same tool surface over
// loopback HTTP with a mandatory bearer token. stdio stays the default.
const httpFlagIndex = process.argv.indexOf('--http');
const httpPort = Number(
  (httpFlagIndex !== -1 && process.argv[httpFlagIndex + 1] && /^\d+$/.test(process.argv[httpFlagIndex + 1])
    ? process.argv[httpFlagIndex + 1]
    : null) ?? process.env.NEWEST_DC_HTTP_PORT ?? 0,
);

if (httpFlagIndex !== -1 || process.env.NEWEST_DC_HTTP_PORT) {
  const token = process.env.NEWEST_DC_HTTP_TOKEN ?? '';
  if (token.length < MIN_TOKEN_LENGTH) {
    process.stderr.write(
      `[newest-desktop-control] HTTP transport needs NEWEST_DC_HTTP_TOKEN (${MIN_TOKEN_LENGTH}+ printable ASCII chars)\n`,
    );
    process.exit(2);
  }
  const http = createHttpServer({
    respond,
    token,
    host: process.env.NEWEST_DC_HTTP_HOST ?? '127.0.0.1',
  });
  const address = await http.listen(httpPort || 8791);
  process.stderr.write(
    `[newest-desktop-control] MCP over HTTP on http://${address.address}:${address.port}/mcp (bearer auth)\n`,
  );
  if (process.argv.includes('--http-only')) {
    // Nothing else to do: keep the process alive on the HTTP listener.
    await new Promise(() => {});
  }
}

// --- stdio transport ---------------------------------------------------------
const MAX_LINE_BYTES = 1024 * 1024;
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

    void respond(request)
      .then((response) => {
        if (response) send(response);
      })
      .catch((error) => {
        if (request?.id !== undefined) {
          send({ jsonrpc: '2.0', id: request.id, error: { code: -32603, message: error?.message ?? 'Internal error' } });
        }
      });
  }
});
