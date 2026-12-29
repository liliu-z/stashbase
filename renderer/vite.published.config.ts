/**
 * Standalone static bundle for the StashBase Published Web Edition.
 *
 * Produces a self-contained directory at `dist/published-web/` ready for
 * Cloudflare Workers Static Assets (`[assets]`):
 *   dist/published-web/
 *     index.html                - Shell HTML (Worker injects published-base meta + title)
 *     viewer-manifest.json      - Build version & asset prefix metadata
 *     __viewer/assets/*         - Content-hashed JS, CSS, fonts, PDF/DOCX workers
 *     __viewer/pdfjs-assets/*   - pdf.js CMaps, standard fonts, and WASM decoders
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite-plus';

import baseConfig from './vite.config';

const rendererRequire = createRequire(import.meta.url);
const ROOT_PKG_PATH = fileURLToPath(new URL('../package.json', import.meta.url));
const OUT_ROOT = fileURLToPath(new URL('../dist/published-web', import.meta.url));
const ASSET_PREFIX = '/__viewer/';
const OUT_ASSETS = path.join(OUT_ROOT, '__viewer');

function finalizePublishedBundle() {
  return {
    name: 'finalize-published-bundle',
    buildStart() {
      fs.rmSync(OUT_ROOT, { recursive: true, force: true });
    },
    closeBundle() {
      const pdfjsRoot = path.dirname(rendererRequire.resolve('pdfjs-dist/package.json'));
      const pdfOutDir = path.join(OUT_ASSETS, 'pdfjs-assets');
      for (const dir of ['cmaps', 'standard_fonts', 'wasm']) {
        fs.cpSync(path.join(pdfjsRoot, dir), path.join(pdfOutDir, dir), { recursive: true });
      }

      const builtHtml = path.join(OUT_ASSETS, 'published.html');
      const shellHtml = path.join(OUT_ROOT, 'index.html');
      if (fs.existsSync(builtHtml)) {
        fs.renameSync(builtHtml, shellHtml);
      }

      const rootPkg = JSON.parse(fs.readFileSync(ROOT_PKG_PATH, 'utf8')) as { version?: string };
      const manifest = {
        assetPrefix: ASSET_PREFIX,
        builtAt: new Date().toISOString(),
        entryHtml: 'index.html',
        version: rootPkg.version ?? '0.0.0',
      };
      fs.writeFileSync(
        path.join(OUT_ROOT, 'viewer-manifest.json'),
        `${JSON.stringify(manifest, null, 2)}\n`,
      );
    },
  };
}

export default defineConfig({
  base: ASSET_PREFIX,
  plugins: [tailwindcss(), react(), finalizePublishedBundle()],
  ...(baseConfig.resolve ? { resolve: baseConfig.resolve } : {}),
  build: {
    outDir: OUT_ASSETS,
    emptyOutDir: true,
    manifest: true,
    rollupOptions: {
      input: {
        published: fileURLToPath(new URL('./published.html', import.meta.url)),
      },
    },
  },
});
