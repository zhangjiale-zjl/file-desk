import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { cloudflare } from '@cloudflare/vite-plugin';
import { defineConfig } from 'vite';
import vinext from 'vinext';
import { sites } from './scripts/vite/sites-vite-plugin';

const manifest = fileURLToPath(new URL('./.openai/hosting.json', import.meta.url));
if (!existsSync(manifest)) {
  copyFileSync(new URL('./.openai/hosting.example.json', import.meta.url), manifest);
}
const hosting = JSON.parse(readFileSync(manifest, 'utf8'));
if (hosting.r2 !== 'BUCKET') {
  throw new Error('The file store requires the BUCKET binding.');
}

export default defineConfig({
  plugins: [
    vinext(),
    sites(),
    cloudflare({
      inspectorPort: false,
      viteEnvironment: { name: 'rsc', childEnvironments: ['ssr'] },
      config: {
        main: './src/server/worker.ts',
        compatibility_date: '2026-05-15',
        compatibility_flags: ['nodejs_compat'],
        r2_buckets: [{ binding: hosting.r2, bucket_name: 'file-desk-local' }],
      },
    }),
  ],
});
