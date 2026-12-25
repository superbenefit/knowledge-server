import type { ContentType, R2Document } from '../types';
import { generateId, toR2Key } from '../types';

/**
 * Get a single document by ID and contentType.
 *
 * @param contentType - The content type of the document
 * @param id - The document ID
 * @param env - Cloudflare Worker environment bindings
 * @returns The R2Document or null if not found
 */
export async function getDocument(
  contentType: ContentType,
  id: string,
  env: Env,
): Promise<R2Document | null> {
  let key: string;
  try {
    key = toR2Key(contentType, id);
  } catch {
    return null; // no document can have this ID
  }
  const obj = await env.KNOWLEDGE.get(key);

  if (!obj) return null;
  return obj.json();
}

/**
 * Get the definition of a lexicon term: the page of type 'tag' whose file,
 * title or alias is the term.
 *
 * @returns The page's description, or its content if it has none, or null if
 *   there is no such page
 */
export async function getDefinition(term: string, env: Env): Promise<string | null> {
  const doc = (await getTagByFile(term, env)) ?? (await getTagByName(term, env));
  if (!doc) return null;
  return (doc.metadata.description as string) || doc.content;
}

async function getTagByFile(term: string, env: Env): Promise<R2Document | null> {
  let id: string;
  try {
    id = generateId(term.replaceAll('/', '-'));
  } catch {
    return null; // nothing in the term can be part of an ID
  }
  return getDocument('tag', id, env);
}

async function getTagByName(term: string, env: Env): Promise<R2Document | null> {
  const wanted = term.trim().toLowerCase();
  // A list holds up to 1,000 keys, far more than the lexicon has pages
  const { objects } = await env.KNOWLEDGE.list({ prefix: 'content/tag/' });
  const docs = await Promise.all(
    objects.map(async ({ key }) => (await env.KNOWLEDGE.get(key))?.json<R2Document>()),
  );
  const isNamed = ({ metadata: { title, aliases } }: R2Document) =>
    [title, ...(Array.isArray(aliases) ? aliases : [])].some((name) => String(name).toLowerCase() === wanted);
  return docs.find((doc) => doc !== undefined && isNamed(doc)) ?? null;
}

/**
 * Find a single document by its exact source path.
 * Scans all R2 content keys and returns the first match.
 *
 * @param path - The exact source path to match (e.g. "docs/governance.md")
 * @param env - Cloudflare Worker environment bindings
 * @returns The R2Document or null if not found
 */
export async function getDocumentByPath(
  path: string,
  env: Env,
): Promise<R2Document | null> {
  // Scan both content/ and indexes/ prefixes for path matches
  const prefixes = ['content/', 'indexes/'];

  for (const prefix of prefixes) {
    const allObjects: R2Object[] = [];
    let cursor: string | undefined;
    do {
      const listed = await env.KNOWLEDGE.list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
      allObjects.push(...listed.objects);
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);

    const BATCH_SIZE = 50;
    for (let i = 0; i < allObjects.length; i += BATCH_SIZE) {
      const batch = allObjects.slice(i, i + BATCH_SIZE);
      const docs = await Promise.all(
        batch.map(async (obj): Promise<R2Document | null> => {
          const object = await env.KNOWLEDGE.get(obj.key);
          if (!object) return null;
          return object.json();
        }),
      );
      for (const doc of docs) {
        if (doc && doc.path === path) return doc;
      }
    }
  }
  return null;
}
