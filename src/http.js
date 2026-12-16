import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';

/**
 * MCP over HTTP (streamable HTTP, JSON response mode) with a bearer token.
 *
 * stdio is the right default for local agents; this exists so the same tool
 * surface can be reached from another machine or process over a loopback (or
 * Tailscale) listener. The token is mandatory: FREEFALL-style bearer auth with
 * a constant-time comparison, never a query-string secret.
 */

export const MIN_TOKEN_LENGTH = 32;

export function validateToken(token) {
  if (typeof token !== 'string' || token.length < MIN_TOKEN_LENGTH) {
    return `NEWEST_DC_HTTP_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters`;
  }
  if (!/^[\x21-\x7e]+$/.test(token)) return 'NEWEST_DC_HTTP_TOKEN must be printable ASCII with no spaces';
  return null;
}

export function tokenMatches(headerValue, token) {
  if (typeof headerValue !== 'string' || typeof token !== 'string') return false;
  const match = /^Bearer\s+(.+)$/i.exec(headerValue.trim());
  if (!match) return false;
  const presented = Buffer.from(match[1]);
  const expected = Buffer.from(token);
  if (presented.length !== expected.length) return false;
  return timingSafeEqual(presented, expected);
}

export function createHttpServer({ respond, token, host = '127.0.0.1', path = '/mcp' }) {
  const tokenProblem = validateToken(token);
  if (tokenProblem) throw new Error(tokenProblem);

  const server = createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);

    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (url.pathname !== path) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
      return;
    }

    if (!tokenMatches(req.headers.authorization, token)) {
      res.writeHead(401, {
        'content-type': 'application/json',
        'www-authenticate': 'Bearer realm="newest-desktop-control"',
      });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'application/json', allow: 'POST' });
      res.end(JSON.stringify({ error: 'method_not_allowed' }));
      return;
    }

    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) {
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', async () => {
      let payload;
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
      } catch (error) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: error.message } }));
        return;
      }

      try {
        if (Array.isArray(payload)) {
          const responses = [];
          for (const message of payload) {
            const answer = await respond(message);
            if (answer) responses.push(answer);
          }
          if (!responses.length) {
            res.writeHead(202);
            res.end();
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(responses));
          return;
        }

        const answer = await respond(payload);
        if (!answer) {
          res.writeHead(202); // notification: accepted, nothing to say
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(answer));
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: payload?.id ?? null, error: { code: -32603, message: error?.message ?? 'Internal error' } }));
      }
    });
  });

  return {
    server,
    listen(port) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => resolve(server.address()));
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
