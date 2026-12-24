import { describe, it, expect } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createKnowledgeMcpHandler } from './handler';

const TOOL_NAMES = [
  'search_knowledge',
  'define_term',
  'search_lexicon',
  'list_groups',
  'list_releases',
  'get_document',
  'search_with_documents',
];

const DOCS: Record<string, object> = {
  'content/tag/dao.json': {
    id: 'dao',
    contentType: 'tag',
    path: 'tags/dao.md',
    metadata: { title: 'DAO', description: 'Decentralized autonomous organization' },
    content: 'DAO body',
  },
  'content/group/dao-primitives.json': {
    id: 'dao-primitives',
    contentType: 'group',
    path: 'groups/dao-primitives.md',
    metadata: { title: 'DAO Primitives', description: 'Primitives cell', release: 'r1' },
    content: '',
  },
};

/** Minimal stand-ins for the R2 and AI bindings the tools read. */
function mockEnv(): Env {
  const knowledge = {
    async get(key: string) {
      const doc = DOCS[key];
      return doc ? { json: async () => doc } : null;
    },
    async list({ prefix }: { prefix: string }) {
      return {
        objects: Object.keys(DOCS)
          .filter((k) => k.startsWith(prefix))
          .map((key) => ({ key })),
        truncated: false,
      };
    },
  };
  const ai = {
    autorag: () => ({
      search: async () => ({
        data: [
          {
            filename: 'content/tag/dao.json',
            score: 0.9,
            content: [{ text: 'Decentralized autonomous organization' }],
          },
        ],
      }),
    }),
  };
  return { KNOWLEDGE: knowledge, AI: ai } as unknown as Env;
}

// Node's fetch drops the Host header, which the handler checks on localhost
// and workers.dev, so tests address the Worker by its custom domain.
const MCP_URL = 'https://server.knowledge.superbenefit.org/mcp';

const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;

function connectClient() {
  const handler = createKnowledgeMcpHandler(mockEnv());
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
    fetch: (input, init) => handler(new Request(input, init), {}, ctx),
  });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  return { client, transport };
}

function text(result: { content?: unknown }): string {
  const content = result.content as Array<{ type: string; text: string }>;
  return content[0].text;
}

describe('MCP server over /mcp', () => {
  it('lists the 7 tools with their input schemas', async () => {
    const { client, transport } = connectClient();
    await client.connect(transport);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());

    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.search_knowledge.inputSchema.required).toEqual(['query']);
    expect(Object.keys(byName.search_knowledge.inputSchema.properties ?? {})).toEqual(['query', 'filters']);
    expect(byName.define_term.inputSchema.required).toEqual(['term']);
    expect(byName.search_lexicon.inputSchema.required).toEqual(['keyword']);
    expect(byName.get_document.inputSchema.required).toEqual(['contentType', 'id']);
    expect(byName.search_with_documents.inputSchema.required).toEqual(['query']);
    expect(byName.list_groups.inputSchema.properties ?? {}).toEqual({});
    await client.close();
  });

  it('calls define_term against R2', async () => {
    const { client, transport } = connectClient();
    await client.connect(transport);
    const result = await client.callTool({ name: 'define_term', arguments: { term: 'DAO' } });
    expect(text(result)).toBe('Decentralized autonomous organization');
    await client.close();
  });

  it.each(['Dao!', '(DAO)'])('finds the term %s by the ID its page is stored under', async (term) => {
    const { client, transport } = connectClient();
    await client.connect(transport);
    const result = await client.callTool({ name: 'define_term', arguments: { term } });
    expect(text(result)).toBe('Decentralized autonomous organization');
    await client.close();
  });

  it.each(['and/or', '???'])('says that the term %s is not found', async (term) => {
    const { client, transport } = connectClient();
    await client.connect(transport);
    const result = await client.callTool({ name: 'define_term', arguments: { term } });
    expect(text(result)).toBe(`Term "${term}" not found in lexicon.`);
    await client.close();
  });

  it('returns isError from get_document when the document is missing', async () => {
    const { client, transport } = connectClient();
    await client.connect(transport);
    const result = await client.callTool({
      name: 'get_document',
      arguments: { contentType: 'pattern', id: 'missing' },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe('Document not found');
    await client.close();
  });

  it('calls search_knowledge, list_groups and list_releases', async () => {
    const { client, transport } = connectClient();
    await client.connect(transport);
    const search = JSON.parse(text(await client.callTool({ name: 'search_knowledge', arguments: { query: 'dao' } })));
    expect(search[0]).toMatchObject({ id: 'dao', contentType: 'tag', score: 0.9 });
    const groups = JSON.parse(text(await client.callTool({ name: 'list_groups', arguments: {} })));
    expect(groups).toEqual([{ id: 'dao-primitives', title: 'DAO Primitives', description: 'Primitives cell' }]);
    const releases = JSON.parse(text(await client.callTool({ name: 'list_releases', arguments: {} })));
    expect(releases).toEqual([{ id: 'r1', title: 'r1', description: 'Creative release: r1' }]);
    await client.close();
  });

  it('returns the documents themselves from search_with_documents', async () => {
    const { client, transport } = connectClient();
    await client.connect(transport);
    const results = JSON.parse(text(await client.callTool({ name: 'search_with_documents', arguments: { query: 'dao' } })));
    expect(results).toMatchObject([{ id: 'dao', score: 0.9, document: { content: 'DAO body' } }]);
    await client.close();
  });

  it('rejects invalid tool input', async () => {
    const { client, transport } = connectClient();
    await client.connect(transport);
    const result = await client
      .callTool({ name: 'get_document', arguments: { contentType: 'pattern', id: 'x'.repeat(65) } })
      .then(
        (r) => r.isError === true,
        () => true,
      );
    expect(result).toBe(true);
    await client.close();
  });

  it('answers a 2025-era stateless client', async () => {
    const handler = createKnowledgeMcpHandler(mockEnv());
    const res = await handler(
      new Request(MCP_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } },
        }),
      }),
      {},
      ctx,
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('superbenefit-knowledge');
  });

  it('rejects browser Origins outside the allowlist and accepts its own domain', async () => {
    const handler = createKnowledgeMcpHandler(mockEnv());
    const preflight = (origin: string) =>
      handler(
        new Request(MCP_URL, { method: 'OPTIONS', headers: { Origin: origin } }),
        {},
        ctx,
      );
    expect((await preflight('https://evil.example')).status).toBe(403);
    expect((await preflight('https://server.knowledge.superbenefit.org')).status).toBe(200);
  });

  it('returns 404 for paths other than /mcp', async () => {
    const handler = createKnowledgeMcpHandler(mockEnv());
    const res = await handler(new Request(`${MCP_URL}/other`, { method: 'POST' }), {}, ctx);
    expect(res.status).toBe(404);
  });
});
