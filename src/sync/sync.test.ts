// The whole sync: a signed push to /webhook, the workflow it starts, and what
// is then in storage and served. GitHub is a stand-in; the bucket is local.
import { introspectWorkflow, reset } from 'cloudflare:test';
import { env, exports } from 'cloudflare:workers';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

/** The files GitHub has at the pushed commit. */
let files: Record<string, string>;
/** Statuses GitHub answers first for a path, before the file. */
let failures: Record<string, number[]>;

const page = (title: string, extra = '', body = 'Text.') => `---\ntitle: ${title}\npublish: true\n${extra}---\n${body}`;

beforeEach(async () => {
  await reset();
  files = {};
  failures = {};
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.host === 'api.cloudflare.com') return Response.json({ success: true });
    if (url.host !== 'api.github.com') throw new Error(`unexpected request to ${url}`);
    const path = decodeURIComponent(url.pathname.replace('/repos/example/knowledge-base/contents/', ''));
    const failure = failures[path]?.shift();
    if (failure) return new Response('no', { status: failure });
    const content = files[path];
    if (content === undefined) return new Response('not found', { status: 404 });
    const bytes = new TextEncoder().encode(content);
    if (new Headers(init?.headers).get('accept')?.includes('raw')) return new Response(bytes);
    return Response.json({ encoding: 'base64', content: btoa(String.fromCharCode(...bytes)) });
  });
});
afterEach(() => vi.restoreAllMocks());

interface Commit {
  added?: string[];
  modified?: string[];
  removed?: string[];
}

async function sign(body: string, secret = env.GITHUB_WEBHOOK_SECRET): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
  return `sha256=${[...mac].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

async function deliver(commits: Commit[], options: { ref?: string; secret?: string; delivery?: string } = {}) {
  const body = JSON.stringify({
    ref: options.ref ?? 'refs/heads/main',
    after: 'c0ffee',
    commits: commits.map((commit) => ({ added: [], modified: [], removed: [], ...commit })),
  });
  const headers = { 'x-hub-signature-256': await sign(body, options.secret), 'x-github-delivery': options.delivery ?? crypto.randomUUID() };
  return exports.default.fetch('https://knowledge.test/webhook', { method: 'POST', body, headers });
}

/** Delivers a push and waits for its workflow to end. */
async function push(commits: Commit[], status: 'complete' | 'errored' = 'complete') {
  await using workflows = await introspectWorkflow(env.SYNC_WORKFLOW);
  await workflows.modifyAll(async (m) => m.disableRetryDelays());
  expect((await deliver(commits)).status).toBe(200);
  const [instance] = await vi.waitUntil(async () => {
    const started = await workflows.get();
    return started.length > 0 && started;
  });
  await instance.waitForStatus(status);
}

const stored = async () => (await env.KNOWLEDGE.list({ prefix: 'content/' })).objects.map(({ key }) => key);
const manifest = async () => (await (await env.KNOWLEDGE.get('indexes/all-content.json'))!.json<{ metadata: { keys: string[] } }>()).metadata.keys;
const entry = (path: string) => exports.default.fetch(`https://knowledge.test/api/v1/entries/${path}`);

it('stores published pages only, serves them, and lists them in the manifest', async () => {
  files = {
    'data/concepts/dao.md': page('DAO'),
    'data/concepts/draft.md': page('Draft', 'draft: true\n'),
    'data/concepts/private.md': '---\ntitle: Private\n---\nSecret.',
    'data/concepts/quoted.md': '---\ntitle: Quoted\npublish: "true"\n---\nSecret.',
  };
  await push([{ added: Object.keys(files) }]);
  expect(await stored()).toEqual(['content/tag/dao.json']);
  expect(await manifest()).toEqual(['content/tag/dao.json']);
  expect(await (await entry('tag/dao')).json()).toMatchObject({ data: { content: 'Text.', metadata: { title: 'DAO' } } });
  expect((await entry('tag/private')).status).toBe(404);
});

it('removes a page that is deleted, or no longer published', async () => {
  files = { 'data/concepts/a.md': page('A'), 'data/concepts/b.md': page('B') };
  await push([{ added: Object.keys(files) }]);
  files = { 'data/concepts/b.md': '---\ntitle: B\npublish: false\n---\n' };
  await push([{ removed: ['data/concepts/a.md'], modified: ['data/concepts/b.md'] }]);
  expect(await stored()).toEqual([]);
  expect(await manifest()).toEqual([]);
});

it('keeps the stored page when its new front matter can not be read', async () => {
  files = { 'data/concepts/a.md': page('A') };
  await push([{ added: ['data/concepts/a.md'] }]);
  files = { 'data/concepts/a.md': '---\ntitle: [A\npublish: true\n---\n' };
  await push([{ modified: ['data/concepts/a.md'] }], 'errored');
  expect(await stored()).toEqual(['content/tag/a.json']);
});

it('refuses a delivery with a wrong signature, and ignores one for another branch', async () => {
  await using workflows = await introspectWorkflow(env.SYNC_WORKFLOW);
  expect((await deliver([{ added: ['data/concepts/a.md'] }], { secret: 'guess' })).status).toBe(403);
  expect(await (await deliver([{ added: ['data/concepts/a.md'] }], { ref: 'refs/heads/draft' })).json()).toMatchObject({ status: 'ignored' });
  expect(await workflows.get()).toHaveLength(0);
});

it('runs a repeated delivery once', async () => {
  files = { 'data/concepts/a.md': page('A') };
  await using workflows = await introspectWorkflow(env.SYNC_WORKFLOW);
  await deliver([{ added: ['data/concepts/a.md'] }], { delivery: 'one' });
  expect(await (await deliver([{ added: ['data/concepts/a.md'] }], { delivery: 'one' })).json()).toMatchObject({ status: 'duplicate' });
  expect(await workflows.get()).toHaveLength(1);
});

it('keeps characters outside ASCII as they are written', async () => {
  files = { 'data/concepts/a.md': page('Café — naïve', '', 'Ñandú “quotes” 🌱') };
  await push([{ added: ['data/concepts/a.md'] }]);
  expect(await (await entry('tag/a')).json()).toMatchObject({ data: { content: 'Ñandú “quotes” 🌱', metadata: { title: 'Café — naïve' } } });
});

it('tries again after GitHub says the rate limit is used up', async () => {
  files = { 'data/concepts/a.md': page('A') };
  failures = { 'data/concepts/a.md': [403, 429] };
  await push([{ added: ['data/concepts/a.md'] }]);
  expect(await stored()).toEqual(['content/tag/a.json']);
});

it('syncs the other pages when one can not be, and still reports the failure', async () => {
  files = { 'data/concepts/old.md': page('Old') };
  await push([{ added: ['data/concepts/old.md'] }]);
  files = { 'data/concepts/bad.md': '---\ntitle: [Bad\n---\n', 'data/concepts/good.md': page('Good', '', '![[attachments/missing.png]]') };
  await push([{ added: ['data/concepts/bad.md', 'data/concepts/good.md'], removed: ['data/concepts/old.md'] }], 'errored');
  expect(await stored()).toEqual(['content/tag/good.json']);
  expect(await manifest()).toEqual(['content/tag/good.json']);
});

it('removes a page whose type came from its front matter', async () => {
  files = { 'docs/how.md': page('How', 'type: guide\n'), 'docs/why.md': page('Why', 'type: guide\n') };
  await push([{ added: Object.keys(files) }]);
  files = { 'docs/why.md': '---\ntitle: Why\n---\n' };
  await push([{ removed: ['docs/how.md'], modified: ['docs/why.md'] }]);
  expect(await stored()).toEqual([]);
});

it('leaves no copy behind when a page changes its type', async () => {
  files = { 'docs/how.md': page('How', 'type: guide\n') };
  await push([{ added: ['docs/how.md'] }]);
  files = { 'docs/how.md': page('How', 'type: article\n') };
  await push([{ modified: ['docs/how.md'] }]);
  expect(await stored()).toEqual(['content/article/how.json']);
});

it("does not remove another page that has the removed page's file name", async () => {
  files = { 'docs/new/how.md': page('New') };
  await push([{ added: ['docs/new/how.md'] }]);
  await push([{ removed: ['docs/old/how.md'] }]);
  expect(await stored()).toEqual(['content/file/how.json']);
});

it('goes by what a push leaves behind when its commits add and remove the same page', async () => {
  files = { 'data/concepts/back.md': page('Back') };
  await push([
    { added: ['data/concepts/gone.md'], removed: ['data/concepts/back.md'] },
    { added: ['data/concepts/back.md'], removed: ['data/concepts/gone.md'] },
  ]);
  expect(await stored()).toEqual(['content/tag/back.json']);
});

it('lets a delivery be sent again when its workflow could not be started', async () => {
  vi.spyOn(env.SYNC_WORKFLOW, 'create').mockRejectedValueOnce(new Error('unavailable'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  files = { 'data/concepts/a.md': page('A') };
  expect((await deliver([{ added: ['data/concepts/a.md'] }], { delivery: 'one' })).status).toBe(500);
  expect(await (await deliver([{ added: ['data/concepts/a.md'] }], { delivery: 'one' })).json()).toMatchObject({ status: 'ok' });
});

it('gives each index page its own address', async () => {
  files = { 'data/groups/index.md': page('Groups'), 'data/people/index.md': page('People'), 'index.md': page('Home') };
  await push([{ added: Object.keys(files) }]);
  expect(await stored()).toEqual(['content/file/index.json', 'content/group/data-groups-index.json', 'content/person/data-people-index.json']);
});

it('keeps the stored page, and says so, when another page has the same type and file name', async () => {
  files = { 'docs/one/how.md': page('One') };
  await push([{ added: ['docs/one/how.md'] }]);
  files['docs/two/how.md'] = page('Two');
  await push([{ added: ['docs/two/how.md'] }], 'errored');
  expect(await (await entry('file/how')).json()).toMatchObject({ data: { path: 'docs/one/how.md' } });
});

it('stores a page that moves to another folder', async () => {
  files = { 'docs/one/how.md': page('How') };
  await push([{ added: ['docs/one/how.md'] }]);
  files = { 'docs/two/how.md': page('How') };
  await push([{ removed: ['docs/one/how.md'], added: ['docs/two/how.md'] }]);
  expect(await (await entry('file/how')).json()).toMatchObject({ data: { path: 'docs/two/how.md' } });
});

it('removes an attachment once no stored page shows it', async () => {
  files = { 'data/concepts/a.md': page('A', 'banner: "![[attachments/banner.png]]"\n', '![[attachments/a.png]]'), 'attachments/a.png': 'a', 'attachments/banner.png': 'b' };
  await push([{ added: ['data/concepts/a.md'] }]);
  const attachments = async () => (await env.KNOWLEDGE.list({ prefix: 'attachments/' })).objects.map(({ key }) => key);
  expect(await attachments()).toEqual(['attachments/a.png', 'attachments/banner.png']);
  files['data/concepts/a.md'] = page('A', 'banner: "![[attachments/banner.png]]"\n');
  await push([{ modified: ['data/concepts/a.md'] }]);
  expect(await attachments()).toEqual(['attachments/banner.png']);
});

it('stores a file that a page links to, and keeps it for as long as the page does', async () => {
  files = { 'data/concepts/a.md': page('A', '', '[Report](attachments/The%20report.pdf)'), 'attachments/The report.pdf': 'pdf' };
  await push([{ added: ['data/concepts/a.md'] }]);
  files['data/concepts/b.md'] = page('B');
  await push([{ added: ['data/concepts/b.md'] }]);
  expect(await (await env.KNOWLEDGE.get('attachments/The report.pdf'))?.text()).toBe('pdf');
  const { metadata } = await (await env.KNOWLEDGE.get('indexes/all-content.json'))!.json<{ metadata: { attachmentKeys: string[] } }>();
  expect(metadata.attachmentKeys).toEqual(['attachments/The report.pdf']);
});
