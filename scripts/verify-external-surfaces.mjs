/**
 * Periodic external surfaces & internal dependency-hook audit.
 *
 * Verifies non-CLI external dependencies that can break deployed StashBase
 * builds without a StashBase code change:
 *   - Templates catalog (`assets.stashbase.ai/modules.json` + `_base` archive)
 *   - First-party installation attribution claim admission
 *   - Public hosted billing catalog (`api.stashbase.ai/v1/billing/plans`)
 *   - Microsoft Store version manifest (`downloads.stashbase.ai/microsoft-store.json`)
 *   - Speech GGUF model parts (`SPEECH_MODEL.parts`, verifying HTTP 206 Range + size)
 *   - SheetJS CDN tarball (`package.json` `devDependencies.xlsx`)
 *   - Outbound links (`shared/links.json`, including Discord invite validity)
 *   - Local offline contract checks (`shared/telemetry-destination.json`,
 *     installed `electron-updater` internal hooks, `@earendil-works/pi-coding-agent` version sync)
 *
 * Usage:
 *   pnpm verify:external-surfaces [--skip-network] [--json]
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { AUTH_BASE_URL, AUTH_PATHS, authMethod } from '../shared/hosted-auth-network.ts';
import { hostedBillingPlansSchema } from '../shared/protocols/http/agent-runtime.ts';
import { templateIndexSchema, templateModuleSchema } from '../shared/protocols/http/templates.ts';
import { SPEECH_MODEL } from '../server/speech/model-manifest.ts';
import { FFMPEG_ASSETS } from '../server/speech/ffmpeg-manifest.ts';

const require = createRequire(import.meta.url);
const TIMEOUT_MS = 15_000;

function parseArgs(argv) {
  return {
    skipNetwork: argv.includes('--skip-network'),
    json: argv.includes('--json'),
  };
}

function checkResult(name, status, detail, meta) {
  return { name, status, detail, ...(meta ? { meta } : {}) };
}

async function checkTemplatesIndex() {
  const url = 'https://assets.stashbase.ai/modules.json';
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' });
    if (!res.ok) return checkResult('templates-index', 'fail', `HTTP ${res.status} from ${url}`);
    const raw = await res.json();
    const full = templateIndexSchema.safeParse(raw);
    if (full.success) {
      return checkResult(
        'templates-index',
        'pass',
        `${full.data.modules.length} module(s) valid${full.data.base?.archive ? ', base archive present' : ''}`,
        { moduleCount: full.data.modules.length, baseArchive: full.data.base?.archive ?? null },
      );
    }
    const list = Array.isArray(raw?.modules) ? raw.modules : null;
    if (!list) return checkResult('templates-index', 'fail', 'modules.json missing modules array');
    const invalidIds = [];
    for (const entry of list) {
      if (!templateModuleSchema.safeParse(entry).success) {
        invalidIds.push(typeof entry?.id === 'string' ? entry.id : '<unknown>');
      }
    }
    return checkResult(
      'templates-index',
      'fail',
      `${invalidIds.length}/${list.length} module(s) failed templateModuleSchema: [${invalidIds.slice(0, 10).join(', ')}]`,
      { total: list.length, invalidIds },
    );
  } catch (error) {
    return checkResult('templates-index', 'fail', `${url}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function checkTemplatesBaseArchive(baseArchiveUrl) {
  if (!baseArchiveUrl) return checkResult('templates-base-archive', 'skip', 'no base.archive advertised in modules.json');
  try {
    const res = await fetch(baseArchiveUrl, { method: 'HEAD', signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' });
    if (!res.ok) return checkResult('templates-base-archive', 'fail', `HTTP ${res.status} from ${baseArchiveUrl}`);
    const bytes = Number(res.headers.get('content-length') ?? 0);
    return checkResult('templates-base-archive', 'pass', `${baseArchiveUrl} (${bytes || 'unknown'} B)`);
  } catch (error) {
    return checkResult('templates-base-archive', 'fail', `${baseArchiveUrl}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function checkHostedInstallationAttribution() {
  const url = `${AUTH_BASE_URL}/attribution/claim`;
  try {
    // A deliberately invalid proof is side-effect free; the API must reject it.
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: '{}', signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' });
    if (res.status === 404) return checkResult('installation-attribution', 'warn', 'Older API; attribution remains optional until deployed');
    const body = await res.json();
    return res.status === 400 && body.code === 'invalid_attribution'
      ? checkResult('installation-attribution', 'pass', 'Invalid claim rejected')
      : checkResult('installation-attribution', 'fail', `Unexpected claim response HTTP ${res.status}`);
  } catch (error) {
    return checkResult('installation-attribution', 'fail', error instanceof Error ? error.message : String(error));
  }
}

async function checkHostedBillingPlans() {
  const url = 'https://api.stashbase.ai/v1/billing/plans';
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' });
    if (!res.ok) return checkResult('hosted-billing-plans', 'fail', `HTTP ${res.status} from ${url}`);
    const raw = await res.json();
    const parsed = hostedBillingPlansSchema.safeParse(raw);
    if (!parsed.success) {
      return checkResult('hosted-billing-plans', 'fail', `schema mismatch: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
    }
    return checkResult('hosted-billing-plans', 'pass', `${parsed.data.plans.length} billing plan(s) valid`);
  } catch (error) {
    return checkResult('hosted-billing-plans', 'fail', `${url}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function checkMicrosoftStoreManifest() {
  const url = 'https://downloads.stashbase.ai/microsoft-store.json';
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' });
    if (!res.ok) return checkResult('microsoft-store-manifest', 'fail', `HTTP ${res.status} from ${url}`);
    const raw = await res.json();
    const version = typeof raw?.version === 'string' ? raw.version.trim() : '';
    if (!/^\d+\.\d+\.\d+$/.test(version)) {
      return checkResult('microsoft-store-manifest', 'fail', `unexpected version "${version}" in ${url}`);
    }
    return checkResult('microsoft-store-manifest', 'pass', `version ${version}`);
  } catch (error) {
    return checkResult('microsoft-store-manifest', 'fail', `${url}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function checkSpeechModelParts() {
  const failures = [];
  for (let i = 0; i < SPEECH_MODEL.parts.length; i++) {
    const part = SPEECH_MODEL.parts[i];
    try {
      const res = await fetch(part.url, {
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'error',
        headers: { 'Accept-Encoding': 'identity', Range: 'bytes=0-63' },
      });
      await res.body?.cancel();
      if (res.status !== 206) {
        failures.push(`part-${i + 1}: expected HTTP 206, got ${res.status}`);
        continue;
      }
      const range = res.headers.get('content-range') ?? '';
      const expected = `bytes 0-63/${part.sizeBytes}`;
      if (range.toLowerCase() !== expected) {
        failures.push(`part-${i + 1}: expected Content-Range "${expected}", got "${range}"`);
      }
      const encoding = res.headers.get('content-encoding');
      if (encoding && encoding !== 'identity') {
        failures.push(`part-${i + 1}: unexpected Content-Encoding "${encoding}"`);
      }
    } catch (error) {
      failures.push(`part-${i + 1}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return checkResult(
    'speech-model-parts',
    failures.length === 0 ? 'pass' : 'fail',
    failures.length === 0
      ? `all ${SPEECH_MODEL.parts.length} parts served HTTP 206 with exact Content-Range & sizeBytes`
      : failures.join('; '),
  );
}

async function checkFfmpegComponentAssets() {
  const entries = Object.entries(FFMPEG_ASSETS);
  const failures = [];
  for (const [target, asset] of entries) {
    if (asset.sizeBytes <= 0 || !/^[a-f0-9]{64}$/u.test(asset.sha256)) {
      failures.push(`${target}: manifest missing pinned sizeBytes/sha256`);
      continue;
    }
    try {
      const res = await fetch(asset.url, {
        method: 'HEAD',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'error',
        headers: { 'Accept-Encoding': 'identity' },
      });
      if (!res.ok) {
        failures.push(`${target}: HTTP ${res.status} from ${asset.url}`);
        continue;
      }
      const length = Number(res.headers.get('content-length') ?? 0);
      if (length !== asset.sizeBytes) {
        failures.push(`${target}: expected Content-Length ${asset.sizeBytes}, got ${length}`);
      }
      const encoding = res.headers.get('content-encoding');
      if (encoding && encoding !== 'identity') {
        failures.push(`${target}: unexpected Content-Encoding "${encoding}"`);
      }
    } catch (error) {
      failures.push(`${target}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return checkResult(
    'ffmpeg-component-assets',
    failures.length === 0 ? 'pass' : 'fail',
    failures.length === 0
      ? `all ${entries.length} platform FFmpeg archives reachable with exact sizeBytes`
      : failures.join('; '),
  );
}

async function checkSheetJsTarball(pkg) {
  const xlsxSpec = pkg.devDependencies?.xlsx ?? '';
  if (!/^https?:\/\//.test(xlsxSpec)) {
    return checkResult('sheetjs-cdn-tarball', 'pass', `xlsx uses registry spec (${xlsxSpec})`);
  }
  try {
    const res = await fetch(xlsxSpec, { method: 'HEAD', signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'follow' });
    if (!res.ok) return checkResult('sheetjs-cdn-tarball', 'fail', `HTTP ${res.status} from ${xlsxSpec}`);
    return checkResult('sheetjs-cdn-tarball', 'pass', `${xlsxSpec} reachable (HTTP ${res.status})`);
  } catch (error) {
    return checkResult('sheetjs-cdn-tarball', 'fail', `${xlsxSpec}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function checkOutboundLinks() {
  const links = JSON.parse(fs.readFileSync(path.resolve('shared/links.json'), 'utf8'));
  const failures = [];
  for (const key of ['website', 'repository', 'issues']) {
    const url = links[key];
    try {
      const res = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'follow' });
      if (!res.ok) failures.push(`${key} (${url}): HTTP ${res.status}`);
    } catch (error) {
      failures.push(`${key} (${url}): ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (typeof links.discord === 'string') {
    const inviteCode = links.discord.split('/').filter(Boolean).at(-1);
    if (inviteCode) {
      try {
        const res = await fetch(`https://discord.com/api/v10/invites/${encodeURIComponent(inviteCode)}`, {
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!res.ok) failures.push(`discord invite (${links.discord}): HTTP ${res.status}`);
      } catch (error) {
        failures.push(`discord invite: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  return checkResult(
    'outbound-links',
    failures.length === 0 ? 'pass' : 'fail',
    failures.length === 0 ? 'website, repository, issues, and Discord invite all active' : failures.join('; '),
  );
}

function checkOfflineContracts(pkg) {
  const results = [];

  // Sync connections require explicit project review and authentication. Check the fixed transport destination
  // and route inventory without reaching a production account or storage bucket.
  const cloudClient = fs.readFileSync(path.resolve('server/cloud-upload/hosted-client.ts'), 'utf8');
  const sync = fs.readFileSync(path.resolve('server/file-sync/transport.ts'), 'utf8');
  const requiredSyncRoutes = ['/changes', '/uploads', '/commit', '/downloads', '/versions?', '/unpublish', 'projects', 'usage'];
  const usage = fs.readFileSync(path.resolve('shared/protocols/http/file-sync.ts'), 'utf8');
  const syncContract = cloudClient.includes('STASHBASE_API_URL') && requiredSyncRoutes.every(route=>sync.includes(route)) &&
    ['syncBytes', 'publishBytes', 'shareTransfer', 'projectedUsage'].every(field => usage.includes(field)) &&
    sync.includes('syncUsageSchema') && sync.includes('projectedUsage');
  results.push(checkResult('sync-transport',syncContract?'pass':'fail',
    syncContract?'Fixed hosted origin and v1 route family present; authenticated acceptance is local':'Sync hosted transport route inventory drifted'));
  // Share grants require explicit review under the authenticated origin.
  // Text previews use version-pinned owner downloads; media capability is
  // negotiated before optional scope fields are sent. Verify without a grant.
  const share = fs.readFileSync(path.resolve('shared/protocols/http/file-sync-share.ts'), 'utf8');
  const requiredShareCalls = ['shareStatus(', 'shareReview(', 'shareGrant(', 'shareCopy(', 'shareStop(', 'shareOriginal('];
  const shareContract = sync.includes('namespace: "shares"') && requiredShareCalls.every(call => sync.includes(call)) &&
    share.includes('stashbase\\.ai') && share.includes('shareLinkSchema') &&
    sync.includes('?capabilities=media') && share.includes('allowedScopes') &&
    share.includes('SHARE_MAX_IMAGE_BYTES') && share.includes('SHARE_MAX_PDF_BYTES');
  results.push(checkResult('share-owner-transport', shareContract ? 'pass' : 'fail',
    shareContract ? 'Authenticated owner route family, media negotiation and fragment link validation present' : 'Share owner transport or link validation drifted'));
  const publish = fs.readFileSync(path.resolve('server/publish/transport.ts'), 'utf8');
  const requiredPublishRoutes = ['/v1/publications', '/uploads', '/releases', '/unpublish'];
  const publishContract = cloudClient.includes('STASHBASE_API_URL') && requiredPublishRoutes.every(route=>publish.includes(route));
  results.push(checkResult('publish-transport',publishContract?'pass':'fail',
    publishContract?'Fixed hosted origin and v1/publications route family present; authenticated acceptance is local':'Publish hosted transport route inventory drifted'));

  // 1. Telemetry destination format
  try {
    const dest = JSON.parse(fs.readFileSync(path.resolve('shared/telemetry-destination.json'), 'utf8'));
    const ok = typeof dest.projectToken === 'string' && dest.projectToken.startsWith('phc_')
      && typeof dest.host === 'string' && dest.host.startsWith('https://');
    results.push(checkResult(
      'telemetry-destination',
      ok ? 'pass' : 'fail',
      ok ? `${dest.host} (phc_ token configured)` : 'invalid telemetry-destination.json format',
    ));
  } catch (error) {
    results.push(checkResult('telemetry-destination', 'fail', error instanceof Error ? error.message : String(error)));
  }

  const attributionAllowed = AUTH_PATHS.has('/attribution/claim') && authMethod('/attribution/claim') === 'POST';
  results.push(checkResult('installation-attribution-relay', attributionAllowed ? 'pass' : 'fail',
    attributionAllowed ? 'Fixed first-party claim endpoint is available' : 'Missing fixed claim endpoint'));

  // 2. Installed electron-updater internal hooks
  try {
    const updaterPkg = require.resolve('electron-updater/package.json');
    const updaterDir = path.dirname(updaterPkg);
    const macUpdaterSrc = fs.readFileSync(path.join(updaterDir, 'out', 'MacUpdater.js'), 'utf8');
    const httpExecSrc = fs.readFileSync(path.join(updaterDir, 'out', 'electronHttpExecutor.js'), 'utf8');
    const hasHandleUpdateDownloaded = macUpdaterSrc.includes('handleUpdateDownloaded');
    const hasNativeUpdater = macUpdaterSrc.includes('nativeUpdater');
    const hasTimeoutHook = httpExecSrc.includes('addTimeOutHandler')
      || fs.readFileSync(path.join(updaterDir, 'out', 'AppUpdater.js'), 'utf8').includes('httpExecutor');
    const missing = [
      !hasHandleUpdateDownloaded && 'MacUpdater.handleUpdateDownloaded',
      !hasNativeUpdater && 'MacUpdater.nativeUpdater',
      !hasTimeoutHook && 'httpExecutor/addTimeOutHandler',
    ].filter(Boolean);
    results.push(checkResult(
      'electron-updater-hooks',
      missing.length === 0 ? 'pass' : 'fail',
      missing.length === 0
        ? `electron-updater@${JSON.parse(fs.readFileSync(updaterPkg, 'utf8')).version} matches private hook assumptions`
        : `missing expected internals: [${missing.join(', ')}]`,
    ));
  } catch (error) {
    results.push(checkResult('electron-updater-hooks', 'fail', error instanceof Error ? error.message : String(error)));
  }

  // 3. Bundled Pi version constant sync
  try {
    const runtimeSrc = fs.readFileSync(path.resolve('server/pi-runtime.ts'), 'utf8');
    const match = /BUNDLED_PI_VERSION\s*=\s*['"]([^'"]+)['"]/.exec(runtimeSrc);
    const runtimeVersion = match?.[1] ?? '';
    const pkgVersion = pkg.dependencies?.['@earendil-works/pi-coding-agent'] ?? '';
    const ok = Boolean(runtimeVersion) && runtimeVersion === pkgVersion && pkg.dependencies?.['@earendil-works/pi-ai'] === runtimeVersion;
    results.push(checkResult(
      'pi-version-sync',
      ok ? 'pass' : 'fail',
      ok
        ? `BUNDLED_PI_VERSION (${runtimeVersion}) matches package.json`
        : `drift: pi-runtime.ts="${runtimeVersion}" vs package.json="${pkgVersion}"`,
    ));
  } catch (error) {
    results.push(checkResult('pi-version-sync', 'fail', error instanceof Error ? error.message : String(error)));
  }

  return results;
}

const opts = parseArgs(process.argv.slice(2));
const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));
const checks = [...checkOfflineContracts(pkg)];

if (!opts.skipNetwork) {
  const templates = await checkTemplatesIndex();
  checks.push(templates);
  checks.push(await checkTemplatesBaseArchive(templates.meta?.baseArchive));
  checks.push(await checkHostedBillingPlans());
  checks.push(await checkHostedInstallationAttribution());
  checks.push(await checkMicrosoftStoreManifest());
  checks.push(await checkSpeechModelParts());
  checks.push(await checkFfmpegComponentAssets());
  checks.push(await checkSheetJsTarball(pkg));
  checks.push(await checkOutboundLinks());
}

const failed = checks.filter((c) => c.status === 'fail').map((c) => c.name);
const warned = checks.filter((c) => c.status === 'warn').map((c) => c.name);

if (opts.json) {
  console.log(JSON.stringify({ timestamp: new Date().toISOString(), ok: failed.length === 0, warnings: warned, checks }, null, 2));
} else {
  console.log('\n=== EXTERNAL SURFACES & DEPENDENCY CONTRACTS ===');
  for (const check of checks) {
    const mark = check.status === 'pass' ? 'PASS' : check.status === 'warn' ? 'WARN' : check.status === 'skip' ? 'SKIP' : 'FAIL';
    console.log(`  [${mark}] ${check.name}: ${check.detail}`);
  }
  console.log(`\nSummary: ${failed.length === 0 ? 'ALL PASSED' : `${failed.length} FAILED (${failed.join(', ')})`}`);
}

process.exit(failed.length === 0 ? 0 : 1);
