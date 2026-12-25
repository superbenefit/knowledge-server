import { z } from 'zod';
import { ContentTypeSchema, type ContentType } from './content';

// ---------------------------------------------------------------------------
// Vectorize limits (spec Appendix C)
// ---------------------------------------------------------------------------

export const VECTORIZE_LIMITS = {
  METADATA_MAX_BYTES: 10 * 1024,       // 10 KiB per vector
  VECTOR_ID_MAX_BYTES: 64,
  STRING_INDEX_MAX_BYTES: 64,          // First 64 bytes indexed for filtering
  TOP_K_WITH_METADATA: 20,
  TOP_K_WITHOUT_METADATA: 100,
  MAX_METADATA_INDEXES: 10,
} as const;

// ---------------------------------------------------------------------------
// R2 document shape (spec section 4.1)
// ---------------------------------------------------------------------------

export const R2DocumentSchema = z.object({
  id: z.string(),
  contentType: ContentTypeSchema,
  path: z.string(),
  metadata: z.record(z.string(), z.unknown()),
  content: z.string(),
  syncedAt: z.string().datetime(),
  commitSha: z.string(),
});

export type R2Document = z.infer<typeof R2DocumentSchema>;

// ---------------------------------------------------------------------------
// ID generation and R2 key helpers (spec section 4.2)
// ---------------------------------------------------------------------------

function slugify(name: string): string {
  return name
    .replace(/\.md$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * Generate document ID from file path.
 * Example: "artifacts/patterns/cell-governance.md" → "cell-governance"
 * Example: "data/links/index.md" → "data-links-index"
 *
 * Slugifies the filename: lowercase, non-alphanumeric → hyphens,
 * collapsed and trimmed. Truncated to 64 bytes (Vectorize limit).
 *
 * Constraints:
 * - Max 64 bytes (Vectorize limit)
 * - URL-safe characters only (a-z, 0-9, hyphens)
 * - Unique within contentType namespace
 */
export function generateId(path: string): string {
  const segments = path.split('/');
  // Every folder can have an index.md, so its ID takes the folder names too,
  // without the first ones when they don't all fit.
  let from = /(^|\/)index\.md$/i.test(path) ? 0 : segments.length - 1;
  let id = slugify(segments.slice(from).join('-'));
  while (id.length > VECTORIZE_LIMITS.VECTOR_ID_MAX_BYTES && from < segments.length - 1) {
    id = slugify(segments.slice(++from).join('-'));
  }

  // Truncate to 64 bytes (Vectorize limit)
  // After slugifying, id is pure ASCII (a-z, 0-9, hyphens) so length === byte length
  if (id.length > VECTORIZE_LIMITS.VECTOR_ID_MAX_BYTES) {
    id = id.slice(0, VECTORIZE_LIMITS.VECTOR_ID_MAX_BYTES);
  }
  id = id.replace(/-$/, '');

  if (!id) {
    throw new Error(`Cannot generate valid ID from path: ${path}`);
  }

  return id;
}

/**
 * Construct R2 object key from contentType and ID.
 * Example: ("pattern", "cell-governance") → "content/pattern/cell-governance.json"
 */
export function toR2Key(contentType: ContentType, id: string): string {
  // Security: Prevent path traversal attacks
  if (id.includes('..') || id.includes('/') || id.includes('\\')) {
    throw new Error(`Invalid characters in document ID: ${id}`);
  }
  if (contentType === 'index') {
    return `indexes/${id}.json`;
  }
  return `content/${contentType}/${id}.json`;
}

/**
 * Extract ID from R2 object key.
 * Example: "content/pattern/cell-governance.json" → "cell-governance"
 */
export function extractIdFromKey(key: string): string {
  const parts = key.split('/');
  const filename = parts[parts.length - 1];
  return filename.replace(/\.json$/, '');
}

/**
 * Extract contentType from R2 object key.
 * Example: "content/pattern/cell-governance.json" → "pattern"
 */
export function extractContentTypeFromKey(key: string): ContentType {
  if (key.startsWith('indexes/')) {
    return 'index';
  }
  const parts = key.split('/');
  return parts[1] as ContentType;
}
