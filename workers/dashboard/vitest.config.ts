import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.toml' },
      miniflare: {
        compatibilityDate: '2025-05-01',
        d1Databases: ['DB'],
        // wrangler.toml binds SYNC to a Worker that doesn't exist in the test
        // runtime. Tests that use it inject their own Fetcher.
        serviceBindings: { SYNC: () => new Response('sync stub', { status: 501 }) },
      },
    }),
  ],
});
