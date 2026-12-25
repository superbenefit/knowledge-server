import { WorkflowEntrypoint, WorkflowStep, WorkflowEvent } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import type { SyncParams } from '../types/sync';
import { generateId, toR2Key } from '../types/storage';
import type { R2Document } from '../types/storage';
import { parseMarkdown, shouldSync, resolveContentType, extractAttachmentRefs } from './parser';
import { fetchFileContent, fetchFileBinary } from './github';

async function listKeys(bucket: R2Bucket, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ prefix, ...(cursor ? { cursor } : {}) });
    for (const obj of listed.objects) keys.push(obj.key);
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  return keys;
}

/**
 * KnowledgeSyncWorkflow — Cloudflare Workflow that syncs markdown files
 * from GitHub to R2.
 *
 * Triggered by the webhook handler with a list of changed/deleted files
 * and the commit SHA. Each file is processed as an independent step with
 * its own retry policy. If some can't be synced, the rest still are, and the
 * instance then ends as errored with the files it could not sync.
 *
 * Only published, non-draft content is stored. Unpublished files that
 * previously existed are deleted from R2 (treated as "unpublished").
 */
export class KnowledgeSyncWorkflow extends WorkflowEntrypoint<Env, SyncParams> {
  private async exists(filePath: string, commitSha: string): Promise<boolean> {
    try {
      await fetchFileContent(filePath, commitSha, this.env.GITHUB_REPO, this.env.GITHUB_TOKEN);
      return true;
    } catch (err: unknown) {
      if ((err as any).status === 404) return false;
      throw err;
    }
  }

  async run(event: Readonly<WorkflowEvent<SyncParams>>, step: WorkflowStep) {
    const { changedFiles, deletedFiles, commitSha } = event.payload;

    // One-time migration: move content/index/index.json → indexes/index.json
    await step.do(
      'migrate-index-key',
      {
        retries: { limit: 2, delay: '5 seconds', backoff: 'constant' },
        timeout: '30 seconds',
      },
      async () => {
        const staleKey = 'content/index/index.json';
        const obj = await this.env.KNOWLEDGE.get(staleKey);
        if (obj) {
          const body = await obj.text();
          await this.env.KNOWLEDGE.put('indexes/index.json', body);
          await this.env.KNOWLEDGE.delete(staleKey);
          console.log('Migrated content/index/index.json → indexes/index.json');
        }
      },
    );

    // A file that can't be synced must not hold back the others, so failures
    // are collected here and thrown once the rest is done.
    const failures: string[] = [];
    const attempt = async <T>(filePath: string, work: Promise<T>): Promise<T | undefined> => {
      try {
        return await work;
      } catch (err) {
        failures.push(`${filePath}: ${err instanceof Error ? err.message : err}`);
        return undefined;
      }
    };

    // Process changed/added files — collect attachment refs from each synced file
    const allAttachmentRefs: string[] = [];
    // Where each file of this push is stored now, or null if it isn't
    const storedAt = new Map<string, string | null>(deletedFiles.map((filePath) => [filePath, null]));
    for (const filePath of changedFiles) {
      const synced = await attempt(filePath, step.do(
        `sync-${filePath}`,
        {
          retries: { limit: 5, delay: '30 seconds', backoff: 'exponential' },
          timeout: '2 minutes',
        },
        async (): Promise<{ key: string | null; attachments: string[] }> => {
          // Fetch file content from GitHub
          let raw: string;
          try {
            raw = await fetchFileContent(
              filePath,
              commitSha,
              this.env.GITHUB_REPO,
              this.env.GITHUB_TOKEN,
            );
          } catch (err: unknown) {
            const status = (err as any).status;
            if (status === 404) {
              throw new NonRetryableError(`File not found: ${filePath}`);
            }
            // Anything else is retried by the workflow step. GitHub answers 403
            // as well as 429 when a rate limit is used up.
            throw err;
          }

          // Parse frontmatter and body
          const parsed = parseMarkdown(raw);

          // If YAML parsing failed, skip this file instead of deleting existing data
          if (parsed.parseError) {
            console.log(`Skipping ${filePath}: YAML parse error — ${parsed.parseError}`);
            throw new NonRetryableError(`YAML parse error in ${filePath}: ${parsed.parseError}`);
          }

          // Only sync published, non-draft content
          if (!shouldSync(parsed.frontmatter)) {
            console.log(`Skipped ${filePath}: not published or is draft`);
            return { key: null, attachments: [] };
          }

          const contentType = resolveContentType(parsed.frontmatter, filePath);
          const id = generateId(filePath);
          const key = toR2Key(contentType, id);

          // Two pages with the same type and file name have the same key. The
          // one that is stored stays, unless its file is gone.
          const stored = await this.env.KNOWLEDGE.get(key);
          const other = stored && (await stored.json<R2Document>()).path;
          if (other && other !== filePath && (await this.exists(other, commitSha))) {
            throw new NonRetryableError(`${filePath} has the same address as ${other} (${key}): rename one of them`);
          }

          const r2Doc: R2Document = {
            id,
            contentType,
            path: filePath,
            metadata: parsed.frontmatter,
            content: parsed.body,
            syncedAt: new Date().toISOString(),
            commitSha,
          };

          try {
            await this.env.KNOWLEDGE.put(key, JSON.stringify(r2Doc));
            console.log(`Synced ${filePath} as ${contentType}/${id}`);
          } catch (err) {
            console.error(`R2 put failed for ${filePath}:`, err instanceof Error ? err.message : err);
            throw err;
          }

          return { key, attachments: extractAttachmentRefs(parsed.body, raw) };
        },
      ));
      if (synced) {
        storedAt.set(filePath, synced.key);
        allAttachmentRefs.push(...synced.attachments);
      }
    }

    // Sync attachments referenced in published content (deduplicated)
    const uniqueAttachments = [...new Set(allAttachmentRefs)];
    for (const attachmentPath of uniqueAttachments) {
      await attempt(attachmentPath, step.do(
        `sync-attachment-${attachmentPath}`,
        {
          retries: { limit: 3, delay: '30 seconds', backoff: 'exponential' },
          timeout: '2 minutes',
        },
        async () => {
          const buffer = await fetchFileBinary(
            attachmentPath,
            commitSha,
            this.env.GITHUB_REPO,
            this.env.GITHUB_TOKEN,
          );
          await this.env.KNOWLEDGE.put(attachmentPath, buffer);
          console.log(`Synced attachment: ${attachmentPath}`);
        },
      ));
    }

    // Remove what these files left behind: pages deleted or unpublished, and
    // the old copy of a page whose type changed. A page's type can come from its
    // front matter, so its key can't be told from its path; the stored documents
    // say which file they came from. Attachments that no page shows any more go too.
    await step.do(
      'remove-old-copies',
      {
        retries: { limit: 3, delay: '10 seconds', backoff: 'exponential' },
        timeout: '2 minutes',
      },
      async () => {
        // Listed before the documents: a page is stored before its attachments,
        // so a page that another sync stores meanwhile can't be missed.
        const attachments = await listKeys(this.env.KNOWLEDGE, 'attachments/');
        const keys = [
          ...(await listKeys(this.env.KNOWLEDGE, 'content/')),
          ...(await listKeys(this.env.KNOWLEDGE, 'indexes/')),
        ];
        const shown = new Set<string>();
        const BATCH_SIZE = 50;
        for (let i = 0; i < keys.length; i += BATCH_SIZE) {
          await Promise.all(
            keys.slice(i, i + BATCH_SIZE).map(async (key) => {
              const object = await this.env.KNOWLEDGE.get(key);
              if (!object) return;
              const { path, metadata, content } = await object.json<R2Document>();
              const current = storedAt.get(path);
              if (current === undefined || current === key) {
                for (const ref of extractAttachmentRefs(content, JSON.stringify(metadata))) shown.add(ref);
                return;
              }
              await this.env.KNOWLEDGE.delete(key);
              console.log(`Deleted ${key} (${path})`);
            }),
          );
        }

        // Attachments that none of the remaining documents shows
        for (const key of attachments) {
          if (shown.has(key)) continue;
          await this.env.KNOWLEDGE.delete(key);
          console.log(`Deleted ${key}: no page shows it`);
        }
      },
    );

    // Generate content manifest for zero-credential garden loader.
    // Lists all content/ objects and writes indexes/all-content.json with the key list.
    await step.do(
      'generate-content-manifest',
      {
        retries: { limit: 3, delay: '10 seconds', backoff: 'exponential' },
        timeout: '2 minutes',
      },
      async () => {
        const MANIFEST_KEY = 'indexes/all-content.json';
        const [keys, indexKeys, attachmentKeys] = await Promise.all([
          listKeys(this.env.KNOWLEDGE, 'content/'),
          listKeys(this.env.KNOWLEDGE, 'indexes/').then((k) =>
            k.filter((key) => key !== MANIFEST_KEY),
          ),
          listKeys(this.env.KNOWLEDGE, 'attachments/'),
        ]);

        const manifest: R2Document = {
          id: 'all-content',
          contentType: 'index',
          path: MANIFEST_KEY,
          metadata: { keys, indexKeys, attachmentKeys },
          content: '',
          syncedAt: new Date().toISOString(),
          commitSha,
        };

        await this.env.KNOWLEDGE.put(MANIFEST_KEY, JSON.stringify(manifest));
        console.log(
          `Manifest written: ${keys.length} content keys, ${indexKeys.length} index keys, ${attachmentKeys.length} attachment keys`,
        );
      },
    );

    // Trigger AI Search reindex after all sync steps complete.
    // Non-fatal — AI Search auto-reindexes every 6h anyway. Never retried or thrown.
    await step.do(
      'trigger-ai-search-reindex',
      {
        retries: { limit: 0, delay: '1 second' },
        timeout: '30 seconds',
      },
      async () => {
        try {
          const url = `https://api.cloudflare.com/client/v4/accounts/${this.env.CF_ACCOUNT_ID}/ai-search/instances/knowledge-search/jobs`;
          const res = await fetch(url, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${this.env.AI_SEARCH_API_TOKEN}`,
              'Content-Type': 'application/json',
            },
          });
          if (!res.ok) {
            console.warn(`AI Search reindex trigger failed: ${res.status} ${res.statusText}`);
          } else {
            console.log('AI Search reindex triggered');
          }
        } catch (err) {
          console.warn('AI Search reindex trigger error (non-fatal):', err instanceof Error ? err.message : err);
        }
      },
    );

    if (failures.length > 0) {
      throw new Error(`Not synced: ${failures.join('; ')}`);
    }
  }
}
