export { getDefinition, getDocument, getDocumentByPath } from './fetch';
export { searchViaAiSearch } from './search';

import type { SearchFilters, SearchResult } from '../types';
import { getDocument } from './fetch';
import { searchViaAiSearch } from './search';

/** https://developers.cloudflare.com/ai-search/api/search/workers-binding/ */
const AI_SEARCH_MAX_RESULTS = 50;

/**
 * Search the knowledge base using Cloudflare AI Search.
 *
 * Maintains backward compatibility with REST API and RPC callers.
 * `contentType` is an AI Search filter; the others are checked here.
 */
export async function searchKnowledge(
  query: string,
  filters: SearchFilters,
  options: { limit?: number } = {},
  env: Env,
): Promise<SearchResult[]> {
  const { contentType, group, release, status, tags } = filters;
  const limit = options.limit ?? 10;
  if (!group && !release && !status && !tags?.length) {
    return searchViaAiSearch(query, { contentType }, limit, env);
  }

  // AI Search only knows a page's folder, so the other filters are checked
  // against the stored documents, over as many results as it gives.
  const results = await searchViaAiSearch(query, { contentType }, AI_SEARCH_MAX_RESULTS, env);
  const matches = await Promise.all(
    results.map(async (result) => {
      const metadata = (await getDocument(result.contentType, result.id, env))?.metadata;
      return (
        metadata !== undefined &&
        (!group || metadata.group === group) &&
        (!release || metadata.release === release) &&
        (!status || metadata.status === status) &&
        (tags ?? []).every((tag) => Array.isArray(metadata.tags) && metadata.tags.includes(tag))
      );
    }),
  );
  return results.filter((_, i) => matches[i]).slice(0, limit);
}
