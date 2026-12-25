import { McpServer } from '@modelcontextprotocol/server';
import { registerTools } from './tools';

/**
 * Build a fresh MCP SDK v2 server. createMcpHandler calls this once per
 * request, so no server instance is shared between requests.
 */
export function createMcpServer(env: Env): McpServer {
  const server = new McpServer({
    name: 'superbenefit-knowledge',
    version: '1.0.0',
  });
  registerTools(server, env);
  return server;
}
