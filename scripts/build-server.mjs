import * as esbuild from 'esbuild';
import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const outDir = path.join(root, 'dist', 'server');

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const { metafile } = await esbuild.build({
  metafile: true,
  entryPoints: {
    index: path.join(root, 'server', 'index.ts'),
    'spreadsheet-worker': path.join(root, 'server', 'spreadsheet-worker.mjs'),
    'pptx-worker': path.join(root, 'server', 'pptx-worker.mjs'),
    'docx-worker': path.join(root, 'server', 'docx-worker.ts'),
    'pdf-worker': path.join(root, 'server', 'pdf-worker.ts'),
    'speech-worker': path.join(root, 'server', 'speech', 'worker.ts'),
  },
  outdir: outDir,
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  external: [
    // The speech child resolves its verified prebuilt libraries beside this package.
    'transcribe-cpp',
    // Ships its own `cli.js` that it locates relative to its own package
    // dir at runtime — bundling it into one file breaks that resolution,
    // so load it from packaged node_modules like the native modules above.
    '@anthropic-ai/claude-agent-sdk',
    // Keep the SDK's dynamic imports and package-relative assets intact.
    '@earendil-works/pi-coding-agent',
    '@earendil-works/pi-ai',
    'typebox',
  ],
  banner: {
    // Provide a CJS `require` in the ESM bundle. Alias the import to a
    // private name: the banner is raw text esbuild can't see, so a bundled
    // dependency that does the same would otherwise hoist a second top-level
    // `createRequire` and collide at boot.
    js: "import { createRequire as __sbCreateRequire } from 'node:module'; const require = __sbCreateRequire(import.meta.url);",
  },
  sourcemap: true,
  logLevel: 'info',
});

// Validate the bundle we just produced, without compiling a second copy in CI.
const { dependencies } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
// ws has a JS fallback for both optional accelerators.
const optional = new Set(['bufferutil', 'utf-8-validate']);
for (const [file, output] of Object.entries(metafile.outputs)) {
  for (const item of output.imports) {
    if (!item.external || isBuiltin(item.path) || optional.has(item.path)) continue;
    const name = item.path.split('/').slice(0, item.path.startsWith('@') ? 2 : 1).join('/');
    if (!Object.hasOwn(dependencies, name)) throw new Error(file + ' has undeclared runtime import: ' + item.path);
  }
}
console.log('[build:server] done ->', outDir);
