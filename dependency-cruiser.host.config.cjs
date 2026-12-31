/**
 * Cross-layer & host architecture boundary guard (L0 shared, L1 electron, L2 server/mcp).
 *
 * Mirrors `dependency-cruiser.config.cjs` (which guards `renderer/src`) so the
 * four-layer authority model is enforced mechanically instead of by convention:
 *   - L0 `shared/` is pure: zero I/O and zero upward imports into host/desktop/UI.
 *   - L1 `electron/` never imports `server/` or `renderer/src/` directly.
 *   - L2 `server/` and `mcp/` never import `electron/` or `renderer/src/`.
 *   - Core server domains and leaf modules never depend on HTTP route handlers.
 *   - The Agent control plane stays strictly acyclic (`coordinator` / `auth-flow`
 *     / `install-scripts` -> composition facade `agent-runtime-installer.ts`).
 */
const path = require('node:path');

const rootTsConfig = path.resolve(process.cwd(), 'tsconfig.json');

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'shared-is-pure-contract',
      severity: 'error',
      comment: 'L0 shared/ holds cross-process pure contracts and rules; never import server, electron, renderer, or mcp.',
      from: { path: '^shared/' },
      to: { path: '^(?:server|electron|renderer|mcp)/' },
    },
    {
      name: 'shared-has-no-node-io',
      severity: 'error',
      comment: 'L0 shared/ must stay runtime-agnostic with zero Node core module dependencies.',
      from: { path: '^shared/', pathNot: '[.]test[.]ts$' },
      to: { dependencyTypes: ['core'] },
    },
    {
      name: 'server-never-imports-electron-or-renderer',
      severity: 'error',
      comment: 'L2 server/ and mcp/ are desktop-agnostic services; never import electron/ or renderer/.',
      from: { path: '^(?:server|mcp)/', pathNot: '__tests__|[.]test[.]ts$' },
      to: { path: '^(?:electron|renderer)/' },
    },
    {
      name: 'electron-never-imports-server-or-renderer',
      severity: 'error',
      comment: 'L1 electron/ communicates with server/ over local HTTP and shares contracts via shared/ only.',
      from: { path: '^electron/', pathNot: '[.]test[.]cjs$|smoke|fixture' },
      to: { path: '^(?:server|renderer/src)/' },
    },
    {
      name: 'server-format-stays-leaf',
      severity: 'error',
      comment: 'server/format.ts is imported by MCP bundles and must never pull in watcher, state, or routes.',
      from: { path: '^server/format[.]ts$' },
      to: { path: '^server/(?:state|watcher|routes/|index[.]ts$)' },
    },
    {
      name: 'server-domains-never-import-routes',
      severity: 'error',
      comment: 'Server domain, storage, and runtime modules must not depend on Express route adapters (only HTTP server entries mount routes).',
      from: {
        path: '^server/',
        pathNot: '^server/(?:index[.]ts$|mcp-http-service[.]ts$|routes/|__tests__/)|[.]test[.]ts$',
      },
      to: { path: '^server/routes/' },
    },
    {
      name: 'agent-control-plane-direction',
      severity: 'error',
      comment: 'Agent control-plane submodules must not reach back into the composition facade or form cycles.',
      from: {
        path: '^server/agent-(?:bootstrap-coordinator|auth-flow|install-scripts)[.]ts$',
      },
      to: { path: '^server/agent-runtime-installer[.]ts$' },
    },
    {
      name: 'agent-coordinator-stays-independent-of-drivers',
      severity: 'error',
      comment: 'AgentBootstrapCoordinator is dependency-injected and must not import auth-flow or install-scripts directly.',
      from: { path: '^server/agent-bootstrap-coordinator[.]ts$' },
      to: { path: '^server/agent-(?:auth-flow|install-scripts)[.]ts$' },
    },
    {
      name: 'retrieval-never-imports-conversion-scheduler',
      severity: 'error',
      comment: 'Direct keyword retrieval must not depend on the background conversion scheduler (`conversion.ts`); use `source-walk.ts` and `conversion-dispatch.ts`.',
      from: { path: '^server/retrieval/', pathNot: '[.]test[.]ts$' },
      to: { path: '^server/conversion[.]ts$' },
    },
    {
      name: 'retrieval-never-imports-html-preview',
      severity: 'error',
      comment: 'Keyword retrieval uses pure `server/html-plaintext.ts` and must not import the iframe preview chrome injector (`server/html.ts`).',
      from: { path: '^server/retrieval/', pathNot: '[.]test[.]ts$' },
      to: { path: '^server/html[.]ts$' },
    },
    {
      name: 'mcp-protocol-only-imports-shared-and-project-operations',
      severity: 'error',
      comment: 'The MCP protocol factory (`mcp/project-server.ts`) must depend only on `shared/`, `mcp/`, and `server/project-operations/` contracts — never internal server file readers or runtimes.',
      from: { path: '^mcp/project-server[.]ts$' },
      to: { path: '^server/', pathNot: '^server/project-operations/' },
    },
    {
      name: 'agent-never-imports-preparation-or-retrieval-internals',
      severity: 'error',
      comment: 'Chat/Agent runtime modules stay decoupled from search and background preparation internals; reach files and search through shared contracts (`project-file-reader.ts`, `project-operations/`, MCP).',
      from: {
        path: '^server/(?:agent|claude|pi-|codex|antigravity)',
        pathNot: '[.]test[.]ts$',
      },
      to: {
        path: '^server/(?:conversion[.]ts$|conversion-dispatch[.]ts$|conversion-scheduler[.]ts$|conversion-status[.]ts$|derived-store[.]ts$|retrieval/)',
      },
    },
    {
      name: 'cloud-upload-stays-feature-agnostic',
      severity: 'error',
      comment: 'Shared server/cloud-upload/ primitives serve both Cloud Sync and Publish and must never import feature-specific file-sync/ or publish/ modules.',
      from: { path: '^server/cloud-upload/', pathNot: '[.]test[.]ts$' },
      to: { path: '^server/(?:file-sync|publish)/' },
    },
    {
      name: 'publish-and-file-sync-stay-decoupled',
      severity: 'error',
      comment: 'Publish (snapshot publications) and Cloud Sync (two-way file sync) share server/cloud-upload/ only and must never import each other.',
      from: { path: '^server/publish/', pathNot: '[.]test[.]ts$' },
      to: { path: '^server/file-sync/' },
    },
    {
      name: 'file-sync-never-imports-publish',
      severity: 'error',
      comment: 'Cloud Sync must remain independent of Publish.',
      from: { path: '^server/file-sync/', pathNot: '[.]test[.]ts$' },
      to: { path: '^server/publish/' },
    },
    {
      name: 'no-circular-host',
      severity: 'error',
      comment: 'All L0 shared/, L1 electron/, and L2 server/mcp modules must form an acyclic dependency graph.',
      from: { pathNot: '__tests__|[.]test[.][cm]?[jt]s$|smoke|fixture' },
      to: { circular: true },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '(?:^|/)(?:dist|release[.]nosync|node_modules)/' },
    tsPreCompilationDeps: false,
    tsConfig: { fileName: rootTsConfig },
  },
};
