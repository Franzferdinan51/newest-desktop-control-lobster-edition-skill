/**
 * JSON-RPC/MCP request handling shared by both transports (stdio and HTTP).
 *
 * `respond(message)` returns the response object, or null for a notification
 * (JSON-RPC forbids answering those).
 */

export const DEFAULT_PROTOCOL_VERSION = '2025-06-18';
export const SUPPORTED_PROTOCOL_VERSIONS = new Set([DEFAULT_PROTOCOL_VERSION, '2025-03-26', '2024-11-05']);

function errorResponse(id, code, message) {
  if (id === undefined) return null;
  return { jsonrpc: '2.0', id, error: { code, message } };
}

export function createRpcHandler({ registry, serverName = 'newest-desktop-control', serverVersion = '0.0.0' }) {
  return async function respond(request) {
    if (!request || typeof request !== 'object') {
      return errorResponse(null, -32600, 'Invalid Request');
    }
    const id = request.id;

    if (request.method === 'initialize') {
      // Negotiate: echo the client's version only when we actually support it.
      const requested = request.params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: serverName, title: 'Newest Desktop Control', version: serverVersion },
        },
      };
    }

    if (request.method === 'ping') return { jsonrpc: '2.0', id, result: {} };

    if (request.method === 'tools/list') return { jsonrpc: '2.0', id, result: registry.listTools() };

    if (request.method === 'tools/call') {
      const { name, arguments: args = {} } = request.params ?? {};
      if (typeof name !== 'string' || !name) return errorResponse(id, -32602, 'tools/call requires params.name');
      if (args !== null && typeof args !== 'object') {
        return errorResponse(id, -32602, 'tools/call params.arguments must be an object');
      }
      const result = await registry.callTool(name, args ?? {});
      return { jsonrpc: '2.0', id, result };
    }

    // Nothing is exposed for these, but answering keeps clients that probe them
    // during handshake from erroring out.
    if (request.method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: [] } };
    if (request.method === 'prompts/list') return { jsonrpc: '2.0', id, result: { prompts: [] } };
    if (request.method?.startsWith('notifications/')) return null;
    if (id === undefined) return null;

    return errorResponse(id, -32601, `Method not found: ${request.method}`);
  };
}

export { errorResponse };
