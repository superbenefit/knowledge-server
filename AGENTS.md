# knowledge-server

Cloudflare Worker (`knowledge-server`) for SuperBenefit's knowledge base. It syncs published markdown from the GitHub repo named in the `GITHUB_REPO` secret (superbenefit/knowledge-base) into the R2 bucket `superbenefit-knowledge`, searches it with the AI Search instance `knowledge-search`, and serves it four ways:

- `/api/v1/*`: public read-only REST API (Hono + `@hono/zod-openapi`): `/health`, `/entries`, `/entries/{contentType}/{id}`, `/search`, `/openapi.json`, `/docs` (Scalar).
- `/mcp`: stateless MCP endpoint with seven read-only tools (`search_knowledge`, `define_term`, `search_lexicon`, `list_groups`, `list_releases`, `get_document`, `search_with_documents`). No auth.
- `/webhook`: GitHub push webhook. Verifies the HMAC signature, drops repeated delivery IDs (kept 24 hours in KV `SYNC_STATE`), and starts `KnowledgeSyncWorkflow` for `.md` files added, changed or removed by a push to `main`.
- RPC methods on the `KnowledgeServer` entrypoint for service bindings: `searchKnowledge`, `getDocument`, `getDocumentByPath`, `listGroups`, `listReleases`, `defineTerm`.

A file syncs only when its frontmatter has `publish: true` and not `draft: true`. After a sync the workflow asks AI Search to reindex. Every request is rate limited per client IP (100 per 60 seconds).

## Stack

Node 26.15.0 (`.node-version`), npm 11.21.3, TypeScript 7.0.2, wrangler 4.173, Hono 5, agents 0.36, `@modelcontextprotocol/sdk` 1.32.2, zod 4, vitest 5.

## Commands

```bash
npm ci
npm run dev          # wrangler dev on :8788
npm run type-check   # root project and packages/schemas
npm test             # vitest, src/**/*.test.ts
npm run cf-typegen   # regenerate worker-configuration.d.ts after editing wrangler.jsonc
npx wrangler deploy --dry-run --outdir dist   # bundle without deploying
npm run bootstrap    # full sync from a local clone; needs GITHUB_REPO, GITHUB_TOKEN and wrangler auth
```

## Layout

```
src/index.ts         KnowledgeServer (WorkerEntrypoint): rate limit, routing, webhook, RPC
src/security.ts      SECURITY_HEADERS for responses that skip Hono
src/api/             REST routes and their zod schemas
src/mcp/             MCP server factory and tool registrations
src/retrieval/       AI Search queries and R2 reads
src/sync/            webhook checks, markdown parser, sync workflow
src/types/           content types; re-exports from packages/schemas
packages/schemas/    workspace package @superbenefit/knowledge-schemas (shared zod schemas)
scripts/             bootstrap-sync.ts
docs/                spec.md and ontology.md (design documents; parts of spec.md describe plans the code does not implement)
```

## Deploy

- Workers Builds deploys on merge to the production branch, `main`.
- Domains and routes are set by a person in the Cloudflare dashboard, not in `wrangler.jsonc`.
- Secrets are set as secrets (`wrangler secret put`): `GITHUB_WEBHOOK_SECRET`, `GITHUB_TOKEN`, `GITHUB_REPO`, `AI_SEARCH_API_TOKEN`, `CF_ACCOUNT_ID`. Use `vars` only for values that aren't secret.
- The `KNOWLEDGE` R2 binding has `"remote": true`, so `wrangler dev` reads and writes the production bucket.

## Rules

- The default export is the `KnowledgeServer` class. Use `this.env` and `this.ctx`.
- `/mcp` and `/webhook` are handled before Hono. Hono serves everything else.
- Responses that skip Hono get `SECURITY_HEADERS` from `src/security.ts`. Hono sets its own headers in `src/api/routes.ts`.
- `createMcpHandler` from `agents/mcp` is given an MCP SDK v1 `McpServer`. `agents/mcp` also imports `@modelcontextprotocol/server` and `@modelcontextprotocol/client`, so those stay installed at the versions agents expects.
- Secrets and bindings are typed in `src/env.d.ts` and the generated `worker-configuration.d.ts`.
