import { electronBoundaryEntries } from './scripts/electron/entries.mjs';
import pkg from './package.json' with { type: 'json' };

/** @type {import('knip').KnipConfig} */
export default {
  $schema: 'https://unpkg.com/knip@6/schema.json',
  ignore: ['test/dev-fresh/**'],
  workspaces: {
    '.': {
      entry: [
        // dist/electron modules are required by path, so knip cannot follow them.
        ...Object.values(electronBoundaryEntries),
        // Forked by speech/worker-client.ts and docx.ts, bundled separately by build-server.mjs.
        'server/docx-worker.ts',
        'server/speech/worker.ts',
        // electron-builder hooks and subprocess entries are loaded by filename.
        pkg.build.afterPack,
        pkg.build.afterSign,
        pkg.build.mac.sign,
        'scripts/pnpm-list-for-electron-builder.mjs',
        'scripts/profiling/project-move.mjs',
        'scripts/profiling/speech-desktop.cjs',
        // Loaded into a profiled host with --import by profiling/harness.mjs.
        'scripts/profiling/host-probe.mjs',
        // Standalone fixture asset generator invoked by detective-case/build-assets.py.
        'scripts/fixtures/detective-case/build-xlsx.mjs',
        // Standalone Cloudflare Worker deployed with Wrangler (`scripts/cloudflare-cron/wrangler.toml`).
        'scripts/cloudflare-cron/worker.mjs',
        'electron/**/*smoke*.cjs',
        'electron/renderer/document-tabs-fixture.jsx',
        'electron/**/*.test.cjs',
        'server/**/*.test.ts',
        'shared/**/*.test.ts',
        'scripts/**/*.test.{mjs,cjs,ts}',
      ],
      project: [
        'electron/**/*.{ts,cjs}',
        'server/**/*.ts',
        'mcp/**/*.ts',
        'shared/**/*.ts',
        'scripts/**/*.{mjs,cjs,ts}',
      ],
      ignoreDependencies: [
        'opencode-ai', 'vite',
        // Loaded only for Windows packaging through createRequire(import.meta.url).
        '@vscode/ripgrep',
        // Smoke fixtures resolve these through the owning package/workspace.
        '@fontsource-variable/inter', 'app-builder-lib', 'react-dom', 'zustand',
      ],
      // Host utilities, not npm dependencies.
      ignoreBinaries: ['uv', 'brew', 'pwsh.exe', 'mkfifo'],
    },
    renderer: {
      entry: [
        'src/**/*.test.{ts,tsx}',
        'src/**/*.stories.tsx',
        'src/**/*.profile.tsx',
        '.storybook/**/*.{ts,tsx}',
      ],
      project: ['src/**/*.{ts,tsx,css}', '.storybook/**/*.{ts,tsx}'],
      ignoreDependencies: ['@storybook/addon-a11y', '@storybook/addon-docs', 'shadcn'],
      vite: true,
      vitest: false,
      storybook: false,
    },
  },
};
