import { reset } from 'cloudflare:test';
import { env as bindings } from 'cloudflare:workers';
import { beforeEach, expect, it } from 'vitest';
import type { SearchFilters } from '../types';
import { getDefinition, searchKnowledge } from '.';

/** A local bucket, and an AI Search stand-in that finds every page in it. */
const env = {
  KNOWLEDGE: bindings.KNOWLEDGE,
  AI: {
    autorag: () => ({
      search: async ({ max_num_results }: { max_num_results: number }) => {
        const { objects } = await bindings.KNOWLEDGE.list();
        return { data: objects.slice(0, max_num_results).map(({ key }) => ({ filename: key, score: 0.5, content: [] })) };
      },
    }),
  },
} as unknown as Env;

const store = (id: string, metadata: object, content = '') =>
  env.KNOWLEDGE.put(`content/tag/${id}.json`, JSON.stringify({ id, contentType: 'tag', path: `data/${id}.md`, metadata, content }));

beforeEach(async () => {
  await reset();
  await store('a', {});
  await store('b', { group: 'rpp', tags: ['daos'] });
  await store('c', { group: 'rpp', release: 'one', tags: ['daos', 'cells'] });
});

const search = async (filters: SearchFilters, limit = 10) => (await searchKnowledge('x', filters, { limit }, env)).map(({ id }) => id);

it('narrows a search by group, release and tags, and fills the page with what matches', async () => {
  expect(await search({}, 1)).toEqual(['a']);
  expect(await search({ group: 'rpp' }, 1)).toEqual(['b']);
  expect(await search({ group: 'rpp', release: 'one' })).toEqual(['c']);
  expect(await search({ tags: ['daos', 'cells'] })).toEqual(['c']);
  expect(await search({ group: 'other' })).toEqual([]);
});

it("finds a term by its page's title or another name, whatever the file is called", async () => {
  await store('cosmolocalism', { title: 'Cosmolocal Coordination', aliases: ['Design global'], description: 'Local work' });
  expect(await getDefinition('cosmolocal coordination', env)).toBe('Local work');
  expect(await getDefinition('design global', env)).toBe('Local work');
  expect(await getDefinition('unheard of', env)).toBeNull();
});
