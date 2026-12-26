# Release Runbook

Operational reference for source CI, tag gating, native packaging, signing,
distribution channels, and release handoff. Pre-release testing and human checks
live in [TESTING.md](TESTING.md).

## Pipeline Shape

```text
chore: bump to <version> on main → CI push run succeeds
→ Release workflow (.github/workflows/release.yml):
   ├─ upstream-audit.yml (advisory parallel audit: external surfaces + latest upstream Agent CLIs)
   ├─ creates vX.Y.Z tag + empty draft GitHub Release
   ├─ reuses or publishes immutable PDF/OCR component set
   ├─ parallel macOS (arm64/x64) / Linux / Windows builds + packaged smoke
   ├─ verifies complete immutable update set → publishes release
   └─ follow-ups: Homebrew cask · R2 download CDN · Store & channel audit
```

- A package may only be built from a tag whose exact commit has a successful
  `ci.yml` push run (`release-ci-gate.yml` / `scripts/require-green-ci.mjs`).
- `CI` completion on `main` triggers `release.yml` automatically only when the
  exact commit changes the version and is named `chore: bump to <version>`.
- Versioned release assets are **immutable**: uploads target a draft only and
  never overwrite an existing asset name. A client must never see a new latest
  version before metadata and payloads coexist.

## Release Runbook

When asked to cut a release, run this sequence after the single version choice:

1. **Prepare & pre-check on `main`:** inspect `git status` and `git log --oneline -10`,
   group pending work into focused commits, and run applicable gates plus:
   - `pnpm verify:upstream-agents` and `pnpm verify:external-surfaces` (before
     bumping so signed-in local CLI checks and external surfaces run with pre-release testing)
   - [PLAYBOOK.md](scripts/fixtures/manual-test/PLAYBOOK.md) (one writing run +
     triggered [SCENARIOS.md](scripts/fixtures/manual-test/SCENARIOS.md); reuse
     the candidate result across a version-only bump)
2. **Version choice:** ask only whether the `package.json` bump is `patch`, `minor`, or `major`.
3. **Commit bump:** commit only the version bump as `chore: bump to <version>` as the final commit (never create a release branch or push the same source separately).
4. **Push `main` once:** CI validates that exact commit; on success `release.yml` handles tagging, draft creation, component reuse/publication, packaging, verification, publication, and follow-up channels. Do not manually publish a draft.
5. **Failure recovery:**
   - *CI flake (no source change):* rerun failed CI jobs.
   - *Fix needed after bump:* wait for the fix commit on `main` to pass CI, create the version tag at that green commit, and manually dispatch `release.yml`.
   - *Packaging or upload failure:* delete the incomplete application draft (and any incomplete component draft, keeping already-public components), then dispatch `release.yml` with the same tag.
   - *`publish-downloads` failure after release is public:* rerun that job or dispatch `download-mirror.yml` with the tag (do not redispatch `release.yml`, which refuses a non-draft tag).
6. **Post-publish verification:** confirm public assets, all three updater metadata files + sidecars, the four-platform extractor component set, Homebrew tap, `release-channels.yml` / `release/all-channels` status, and complete the [Human Release Checklist](TESTING.md#human-release-checklist).

Local dry-run preview of macOS packaging + cask (never uploads/publishes; outputs stay in `release.nosync/`):

```bash
pnpm dist:brew --dry-run
```

## Source CI and Toolchain

- **Source workflow (`.github/workflows/ci.yml`):** classifies changed scopes first (`scripts/ci-change-scope.mjs`, failing safe when diff base is unavailable). Runs `source-build` across macOS (arm64/x64), Windows, and Linux, and runs `speech-native` (`pnpm test:speech:native --download`, cached pinned model) when speech/native/lockfile inputs change. On Linux, renderer/shared changes run the concurrent `pnpm check:web` suite while non-renderer changes (such as server fixes or version-only release bumps) run `pnpm check:unused && pnpm build:web`; Linux always runs `pnpm test:docs`, `pnpm check:host-architecture`, `pnpm test:icons`, `pnpm test:inventory`, and `pnpm test:release-gate`; macOS/Windows run targeted core renderer checks + `pnpm build:web`.
- **Build-once rule:** each platform builds the renderer and Electron boundary once and reuses them for `pnpm test:electron:smoke:built`. Linux CI may pass `--no-sandbox` under Xvfb; packaged apps never inherit it.
- **Worker & import checks:** `scripts/packaging/check-built-workers.mjs` verifies emitted imports and worker entries against production deps (keep SheetJS static inside the worker).
- **Pinned Vite+ toolchain:** version is pinned across `package.json`, `renderer/package.json`, and `pnpm-workspace.yaml`, and verified against `toolchain/vite-plus.json` via `scripts/check-vite-plus-toolchain.mjs`. Task-result caching is disabled in `vite.config.ts` and CI. Regenerate `toolchain/vite-plus.json` from the release itself when upgrading Vite+.

## Native Packaging

- **PDF/OCR component (`extractor-components.yml`):** base installers contain no Python—only an embedded manifest pointing to `0.0.0-extractor.<input-sha256>` (separate non-latest prerelease). Unchanged inputs reuse the published 4-platform component set across app releases. `native-components.yml` warms unsigned Python caches on `main`. Python pins live in `python/constraints.txt` (`pnpm lock:python`; keep RapidOCR on `1.2.3` for Python 3.13 compatibility). macOS signs and notarizes every native binary/framework before hashing. Runtime installation is owned by [Optional Local Components](ARCHITECTURE.md#optional-local-components).
- **Local voice typing (`scripts/packaging/after-pack.mjs`):** unpacks `transcribe-cpp` + Koffi and copies the resolved platform provider into `resources/node_modules/@transcribe-cpp` beside `app.asar`. Windows stages x64 Visual C++ 14.40+ redistributable DLLs app-locally. Model weights stay excluded and download on demand from `assets.stashbase.ai` in 256 MiB `.bin` parts (each under R2's 512 MB edge cache cap).
- **OpenCode & ripgrep:** pinned lockfile binary copied to a stable resource outside asar (baseline x64 on Intel Macs so AVX2 runners cannot narrow target CPUs). Windows also stages a pinned `ripgrep` binary beside OpenCode.
- **Electron fuses (`package.json`) & official zip:** keep `runAsNode` enabled (packaged server & stdio MCP run via `ELECTRON_RUN_AS_NODE=1`) and `enableNodeOptionsEnvironmentVariable` enabled (preserves `NODE_EXTRA_CA_CERTS`); disable `enableNodeCliInspectArguments`. Always use electron-builder's official Electron zip download—never point `electronDist` at `node_modules/electron/dist` (flattens macOS framework symlinks).
- **Application icons:** `build/icon.svg` is the sole source; run `pnpm build:icons` after SVG edits and commit the generated rasters (`build/icon.png`, `build/icons/`, `build/icon.ico`, `build/icon.icns`).
- **Packaged acceptance (`pnpm smoke:packaged-server`):** copies the packaged app outside the checkout with a clean profile and runs a real GUI window cold-start smoke (verifying `app://renderer/` mount, `window.stashbase` preload bridge, and clean shutdown without orphan servers), [product-acceptance.mjs](scripts/packaging/product-acceptance.mjs) against disposable [Noor samples](scripts/fixtures/manual-test/template/) (including HTML cross-tag search, cascade link-rewriting rename, and original-preview image non-conversion), real PDF/OCR component download + offline reuse, OpenCode turn against a local gateway, fuse checks, and recorded PCM voice transcription.
- **Immutable uploads (`scripts/upload-release-assets.mjs` & `scripts/github-release-api.mjs`):** resolves drafts via GitHub GraphQL (never REST tag lookup), uploads one asset at a time with a 15-minute per-attempt timeout, deletes failed non-`uploaded` placeholder records on GitHub 500s with ~20-minute bounded retry, and fails closed if an existing asset's size or SHA-256 differs.
- **Platform floors:** macOS 13.0+ (Intel PDF/OCR bundle requires macOS 15+; older Intel degrades gracefully), Windows 10+ x64, Linux x86_64 glibc/glibc++ baseline.

## Platform Signing, CDN, and Store Channels

### macOS Developer ID & Homebrew

- Builds arm64 on `macos-15` and x64 on `macos-15-intel`, then `scripts/merge-macos-artifacts.mjs` merges both DMG/ZIP sets into one latest-mac.yml. Homebrew tap (`HOMEBREW_TAP_TOKEN`) selects DMG + checksum by CPU.
- **Required secrets:** `MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD` (Developer ID Application `.p12` with private key + G2 intermediate), `APPLE_API_KEY_P8`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER` (App Store Connect Team API key decoded to a temp file path for notarization).
- **Entitlements:** `build/entitlements.mac.plist` owns main entitlements; only the nested OpenCode/Bun binary receives the unsigned-executable-memory exception via the synchronous per-file signing hook (`scripts/sign-macos-app.cjs`). Mounted DMGs must pass `codesign`, `spctl`, and `stapler` before upload.
- **Known macOS failures:**
  - `SecKeychainUnlock` password error on `set-key-partition-list` → hosted image keychain regression (keep `macos-15` pin; do not move to `macos-latest` until a dispatched run signs & notarizes).
  - `bundle format is ambiguous` → flattened framework symlinks; ensure official Electron zip extraction, not `node_modules/electron/dist`.
  - `resource fork / Finder information detritus` → File Provider metadata; keep `.nosync` output + local-only `afterPack` `ditto --noextattr` clone (CI keeps original bundle).
  - `Unable to find next certificate in the chain` → missing Apple Developer ID G2 intermediate in signing keychain.
  - `A timestamp was expected` / CloudKit `NSURLErrorDomain Code=-1005` → transient Apple service fault; notarization/stapler hooks retry CloudKit disconnects, otherwise delete incomplete draft and redispatch same tag.
  - Rejected notarization → inspect notary log, fix unsigned Mach-O or entitlements, rebuild from source (never patch signed bundles).

### Windows & Microsoft Store MSIX

- **NSIS (`release-windows.yml`):** publishes NSIS EXE, blockmap, and latest.yml only (no zip/portable). Authenticode signing is optional but fail-closed: if either `WIN_CSC_LINK` or `WIN_CSC_KEY_PASSWORD` is set, both are required and verified via `Get-AuthenticodeSignature`. Never downgrade a signed channel to unsigned updates.
- **First-party installation attribution:** the NSIS include `build/installer-attribution.nsh` accepts an opaque filename suffix `--sbattr-<32 lowercase hex digits>` and writes only that value to installed resources. Website attribution changes the HTTP attachment filename while streaming identical released EXE bytes; the canonical installer, blockmap, updater feed, and Authenticode verification are unaffected. macOS uses the existing registered return protocol after the standard DMG installation. Before enabling the website route, validate the first-party API migration and the new client release.
- **Store MSIX:** `scripts/package-windows-store.ps1` packages smoke-tested `win-unpacked` with `build/windows-store/AppxManifest.xml` (Partner Center product `9N1Z6TB2H2P5`, version `X.Y.Z.0`, `runFullTrust` + `stashbase://`) and uploads `store-msix-package` with provenance metadata (90-day retention). Use `.github/workflows/build-msix.yml` to rebuild an MSIX for an existing tag without touching GitHub Release assets.
- **Store automation & channel verification (`release-channels.yml`):** runs after publication, every 6 hours, or manually; never blocks other platforms on Store certification.
  - Secrets: `MS_STORE_TENANT_ID`, `MS_STORE_CLIENT_ID`, `MS_STORE_CLIENT_SECRET` (Partner Center app **StashBase GitHub Release**, Manager role; **current client secret expires 2028-11-25** — rotate before expiry).
  - `scripts/store-release.mjs` persists non-secret receipts in GitHub's `microsoft-store` deployment environment, preserves existing Partner Center listing/pricing/declarations, never edits unowned drafts, and writes `/microsoft-store.json` to `stashbase-downloads` only from a verified `Published` x64 submission.
  - `scripts/check-release-channels.mjs` verifies GitHub assets, 3 updater files, CDN manifest/sizes, Homebrew arm64/x64, website buttons, and `/microsoft-store.json`.
  - Read-only status check without modifying submissions:
    ```bash
    gh workflow run release-channels.yml --repo liliu-z/stashbase --ref main \
      -f tag=vX.Y.Z -f check-only=true
    ```

### Cloudflare R2 Mirrors & Pinned Assets

- **Installer CDN (`download-mirror.yml` / `scripts/mirror-release-downloads.mjs`):** mirrors all 5 installers (2 DMGs, NSIS EXE, deb, AppImage) into `stashbase-downloads` (`https://downloads.stashbase.ai`) with SHA-256 + conditional create, then updates latest.json (60 s TTL; versioned installers carry 1-year immutable TTL). Requires repo variable `CLOUDFLARE_ACCOUNT_ID` and bucket-scoped secrets `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY`. CORS policy: `scripts/packaging/download-cors.json`. GitHub remains the update origin for Homebrew and `electron-updater`.
- **Pinned assets (`stashbase-assets` / `https://assets.stashbase.ai`):** hosts SheetJS `0.20.3` at `/vendor/npm/xlsx-0.20.3.tgz` (requires explicit Cloudflare Cache Rule since `.tgz` is not cached by default; keep `/modules.json` outside that rule), the voice model (`server/speech/model-manifest.ts`) split into 256 MiB `.bin` parts (`part-001.bin`, `part-002.bin`, `part-003.bin`) with `Cache-Control: public, max-age=31536000, immutable, no-transform` and `assets/speech/LICENSE` + `NOTICE`, and the audio-decode-only LGPL-2.1 FFmpeg component archives (`server/speech/ffmpeg-manifest.ts`, published via `.github/workflows/ffmpeg-component.yml`) under `/speech/ffmpeg/<version>/`.

## Implementation Map

| Role | Entry points |
|---|---|
| Source CI | `.github/workflows/ci.yml` |
| Upstream compatibility audit | `.github/workflows/upstream-audit.yml`, `scripts/verify-upstream-agents.mjs`, `scripts/verify-external-surfaces.mjs` |
| Tag / CI gate | `.github/workflows/release-ci-gate.yml`, `scripts/require-green-ci.mjs` |
| Release coordinator | `.github/workflows/release.yml`, `scripts/select-release-tag.mjs` |
| PDF/OCR component release & cache | `.github/workflows/extractor-components.yml`, `.github/workflows/native-components.yml`, `scripts/prepare-extractor-release.mjs`, `scripts/build-extractor-component.mjs`, `python/constraints.txt`, `scripts/lock-python.mjs` |
| Platform packagers | `.github/workflows/release-macos.yml`, `.github/workflows/release-linux.yml`, `.github/workflows/release-windows.yml`, `.github/workflows/build-msix.yml` |
| Packaging & signing scripts | `scripts/package-desktop.mjs`, `scripts/packaging/after-pack.mjs`, `scripts/after-pack-macos.cjs`, `scripts/sign-macos-app.cjs`, `scripts/merge-macos-artifacts.mjs`, `scripts/package-windows-store.ps1`, `scripts/packaging/windows-store.mjs` |
| Upload, CDN & channel checks | `scripts/upload-release-assets.mjs`, `scripts/github-release-api.mjs`, `.github/workflows/download-mirror.yml`, `scripts/mirror-release-downloads.mjs`, `.github/workflows/release-channels.yml`, `scripts/store-release.mjs`, `scripts/check-release-channels.mjs` |
| Toolchain, icons & packaged smoke | `toolchain/vite-plus.json`, `scripts/check-vite-plus-toolchain.mjs`, `scripts/icons/build.mjs`, `scripts/packaging/check-built-workers.mjs`, `scripts/smoke-packaged-server.mjs`, `scripts/packaging/product-acceptance.mjs` |

## Validation for Pipeline Changes

```bash
pnpm test:release-gate
pnpm test:toolchain
pnpm test:package-inputs
pnpm test:macos-signing
pnpm test:windows-signing
pnpm test:updates
pnpm typecheck
pnpm build:services && node scripts/packaging/check-built-workers.mjs
```

Any native manifest or packaging change must also pass platform verifiers and
`pnpm smoke:packaged-server` before publication.
