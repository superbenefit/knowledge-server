import { localhostAllowedOrigins } from '@modelcontextprotocol/server';
import { createMcpHandler } from 'agents/mcp/server';
import { createMcpServer } from './server';

/**
 * Custom domains this Worker serves /mcp on. The handler checks the Host
 * header itself only on localhost and workers.dev; on these domains
 * Cloudflare routing fixes the host, so only the browser Origin is checked.
 */
export const MCP_CUSTOM_DOMAINS = ['server.knowledge.superbenefit.org', 'knowledge-server.superbenefit.dev'];

/**
 * Stateless MCP handler for /mcp. createMcpHandler calls the factory once per
 * request, so every request gets its own MCP SDK v2 server.
 */
export function createKnowledgeMcpHandler(env: Env) {
  return createMcpHandler(() => createMcpServer(env), {
    route: '/mcp',
    // Requests without an Origin header (non-browser MCP clients) always pass.
    allowedOriginHostnames: [...localhostAllowedOrigins(), ...MCP_CUSTOM_DOMAINS],
  });
}
