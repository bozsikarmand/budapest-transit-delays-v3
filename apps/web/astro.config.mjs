import { defineConfig } from 'astro/config';
import mdx from '@astrojs/mdx';
import react from '@astrojs/react';

// A build kimenetét a collector Worker static assets-ként szolgálja ki
// (lásd apps/collector/wrangler.jsonc) – nincs külön szerver, nincs CORS.
export default defineConfig({
  site: 'https://kesesfigyelo.armands.dev',
  output: 'static',
  integrations: [mdx(), react()],
  vite: {
    server: {
      proxy: {
        '/api': 'http://localhost:8787',
      },
    },
  },
});
