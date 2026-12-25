import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

// Tests run in the Workers runtime, as Cloudflare documents:
// https://developers.cloudflare.com/workers/testing/vitest-integration/
export default defineConfig({
  plugins: [
    cloudflareTest({
      // The KNOWLEDGE binding in wrangler.jsonc is the production bucket.
      // Without this, tests would read and write it.
      remoteBindings: false,
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        bindings: {
          GITHUB_REPO: 'example/knowledge-base',
          GITHUB_TOKEN: 'test-token',
          GITHUB_WEBHOOK_SECRET: 'test-secret',
          AI_SEARCH_API_TOKEN: 'test-token',
          CF_ACCOUNT_ID: 'test-account',
        },
      },
    }),
  ],
  test: { include: ['src/**/*.test.ts'] },
});
