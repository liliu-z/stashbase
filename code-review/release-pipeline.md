# Release Runbook

> Review contract for source CI, tag gating, platform packaging, packaged
> native verification, and release handoff.

## Pipeline Shape

```text
version-bump commit on main → CI push run succeeds
→ Release workflow creates the matching vX.Y.Z tag
→ empty draft GitHub Release
→ independently versioned PDF/OCR component set is available
→ parallel macOS / Linux / Windows packages and smoke checks
→ complete immutable update set is verified
→ release becomes public → Homebrew cask points at the public DMG
                         → installer CDN manifest moves to the release
                         → Store submission and recurring channel verification
```

Source validation and platform packaging are separate workflows. Source CI runs
for `main` pushes and pull requests. Release preparation does not create a second
release branch or repeat source CI for a version-only commit. A package may be
built only from a tag whose exact commit has a successful `ci.yml` push run.
The reusable gate resolves lightweight or annotated tags, waits for an active
matching run within its bound, and fails closed on missing, failed, cancelled,
or timed-out CI.
A successful `CI` completion on `main` starts the coordinator only when the
exact checked-out commit changes the version and is named `chore: bump to <version>`.
The tag is created through the GitHub API only after that CI succeeds. Other pushes,
PR runs, failed runs and foreign repositories cannot trigger publication. Manual
dispatch remains available for retrying an existing tag.

The coordinator is the publication Interface. It creates or validates an empty
draft, calls all platform Adapters, verifies the complete update set, and only
then makes the release public. A client must never observe a new latest version
before its metadata and payloads coexist.

### Pinned speech and spreadsheet assets

The desktop downloads the voice model on demand from `assets.stashbase.ai`.
The revision in `server/speech/model-manifest.ts` identifies the original
[`handy-computer` GGUF](https://huggingface.co/handy-computer/parakeet-unified-en-0.6b-gguf/resolve/843b1b175ace04f5a89d379c79e2518c0d065b25/parakeet-unified-en-0.6b-Q8_0.gguf).
Keep `assets/speech/LICENSE` and `NOTICE` alongside the GGUF in its revision
directory. The build installs the original [SheetJS 0.20.3 tarball](https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz)
from `vendor/npm/xlsx-0.20.3.tgz` on the same host.

- Publish new versions to fresh keys in `stashbase-assets`. Check the original
  digest before upload and the anonymous HTTPS response afterwards. Use
  `Cache-Control: public, max-age=31536000, immutable, no-transform`.
  This header alone does not establish a Cloudflare edge cache hit.
- Keep the original GGUF for older clients. For each new revision, verify
  its length and SHA-256, then split the raw bytes in order into 256 MiB
  objects named `part-001.bin`, `part-002.bin` and so on in the same directory.
  The last part may be shorter. Pin each object's URL, length and SHA-256 in
  the manifest and preserve the whole-file digest. Upload with create-only
  writes as `application/octet-stream` without content encoding. Verify each
  public object against its source slice before shipping the client.
- Check open-ended ranges on every part. Require 206 and an exact Content-Range
  relative to that object. Run `pnpm test:speech:native --download` with an
  empty fixture cache for a fresh install. Repeat with a partial download
  ending inside a later part and verify that earlier objects are skipped.
  If a server ignores Range and returns a full 200 response, the client skips
  the saved prefix of that part and retains it across interruptions.
  To restore single-file delivery, use one manifest part with the original R2
  GGUF URL, full length and full hash. Keep all published parts accessible.
- Keep the tarball byte-for-byte intact. For a mirror move, confirm the
  lockfile retains its SHA-512 and install with pnpm's `--frozen-lockfile` flag.
  To roll back SheetJS, restore the upstream tarball URL in both the package
  manifest and the lockfile with the same integrity pin.

#### Edge caching for pinned assets

Cloudflare's [default extensions](https://developers.cloudflare.com/cache/concepts/default-cache-behavior/)
include `.bin` and `.gz` but omit `.tgz` and `.gguf`. A long origin TTL alone leaves
those requests ineligible. The `stashbase.ai` zone uses a
[Cache Rule](https://developers.cloudflare.com/cache/how-to/cache-rules/settings/)
for SheetJS with this custom expression.

```text
(http.host eq "assets.stashbase.ai" and http.request.uri.path eq "/vendor/npm/xlsx-0.20.3.tgz")
```

Select **Eligible for cache**, set Edge TTL to follow the origin header and
bypass when missing (`bypass_by_default`), and respect existing browser TTLs.
Check for later conflicting rules in Cloudflare Trace. Keep the [Gallery index](https://assets.stashbase.ai/modules.json)
and all other paths outside this rule. Update the path for new releases.

The 731,357,568-byte model exceeds the [R2 edge cache limit](https://developers.cloudflare.com/cache/interaction-cloudflare-products/r2/)
of 512 MB on Free, Pro and Business. [Range requests](https://developers.cloudflare.com/cache/reference/range-requests/)
count the full object size. Each separate `.bin` object fits under this limit
and uses default edge caching. The current parts contain 268,435,456,
268,435,456 and 194,486,656 bytes respectively.

Repeat anonymous GETs for the tarball and each part at the same location.
Compare the data center suffix in `CF-Ray` and require `CF-Cache-Status: HIT`
on a warm request. Recheck integrity and open-ended ranges after warming.
To roll back the SheetJS cache change, disable only its exact-path rule.

### Installer Download CDN

The reusable `download-mirror.yml` workflow runs after the coordinator publishes
the GitHub release, independently of Homebrew, or manually for a public stable
tag. GitHub remains the release and in-app update origin.
`scripts/mirror-release-downloads.mjs` mirrors the two DMGs,
Windows installer, Debian package and AppImage into the `stashbase-downloads`
Cloudflare R2 Standard bucket, served at `https://downloads.stashbase.ai`.
It downloads only official asset URLs, checks GitHub's SHA-256 and byte count,
and uses a conditional create plus Content-MD5 for each versioned object. Existing
objects must match their recorded SHA-256 and size; an interrupted mirror can
resume without replacing released bytes. Only after all five installers exist
does it write the latest.json manifest, and only if GitHub still identifies that
tag as latest.
The mirror workflow serializes runs without cancelling uploads.

Repository variable `CLOUDFLARE_ACCOUNT_ID` identifies the account. Repository
secrets `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` must be an R2 Object Read &
Write credential restricted to this bucket. The local Wrangler OAuth session
is for setup, never a CI secret. The website's build and browser resolve the
CDN manifest, then GitHub on failure; the existing GitHub release page remains
the manual fallback. Homebrew and electron-updater continue using GitHub.

Cloudflare setup: bind the download hostname to this bucket with TLS 1.2 or later,
apply `scripts/packaging/download-cors.json` through `wrangler r2 bucket cors set`,
and add a Cache Rule matching only `http.host eq "downloads.stashbase.ai"` with
cache eligibility enabled and origin Cache-Control respected. Versioned files
carry a one-year immutable TTL; the latest.json manifest carries a 60-second TTL.
Do not apply the immutable TTL to the manifest. Keep `r2.dev` disabled. Free/Pro/Business edge
caching accepts files up to 512 MB; exceeding that size requires revisiting
delivery before claiming edge caching for that artifact.

`scripts/packaging/download-mirror.test.mjs` exercises integrity rejection,
immutable conflicts, interrupted-upload recovery, publication ordering and old-tag
retries. Website tests live in `stashbase-web`'s `test:downloads` command.
Live R2 upload, public full-file checksum, Range/CORS and a repeated cache-hit
check are separate deployment evidence; unit fixtures do not establish them.

Bootstrap evidence (2026-10-22): the bucket, TLS 1.2 download domain, scoped
Cache Rule, read-only public CORS and repository variable/secrets were configured.
The CLI mirrored all five public 2.16.17 installers with digest checks; a repeat
run reused every immutable object. All five public URLs returned correct byte
counts and HTTP 206 ranges matching local bytes, with CORS headers. The Apple
Silicon DMG also passed a full public SHA-256 comparison after an initial
full-fetch timeout; its cached response and the manifest returned HIT. The built
website preview resolved all four buttons and analytics destinations to this
live CDN. Production source deployment and the first hosted Download CDN workflow
run remain pending; this bootstrap does not establish either.
For a local retry using already downloaded artifacts, the CLI accepts
`--source-dir release.nosync/download-cdn-v2.16.17`; the same SHA-256 checks still
apply, and the caller-owned directory is preserved.

## Source CI

The [source workflow](../.github/workflows/ci.yml) owns job and stage deadlines
across two parallel matrix jobs (`source-build` and `speech-native`):
`source-build` covers the renderer/host audit, Python extractors, OpenCode
verification, and Electron smoke; `speech-native` runs real-model speech
verification with a cached pinned model via `pnpm test:speech:native --download`.
The direct native check uses Metal on Apple Silicon and CPU elsewhere.
Stage deadlines bound individual hangs. Release packaging has separate job
limits. Workflow concurrency serializes publication without cancelling signing
or asset uploads; source runs on the same ref are also serialized.

- The macOS (Apple Silicon and Intel), Windows, and Linux `source-build` matrix
  retains host/Python suites, native OpenCode verification, platform builds,
  and real Electron lifecycle smoke. Linux runs the complete renderer gate
  (`pnpm check:web`) plus `pnpm test:docs`, `pnpm check:host-architecture`, and
  `pnpm test:icons`; Windows and macOS run targeted core renderer behavior
  checks (`app.onboarding.test.tsx`, `catalog-api.test.ts`,
  `use-project-entry-receiver.test.ts`) and `pnpm build:web` without repeating
  the full JSDOM/coverage/Story sweep. Whole-test deadlines and cold
  Workspace/Settings readiness waits are explicit in configuration and their
  owning tests; content and first-reply assertions remain required.
- `pnpm check:web` is the release-blocking renderer gate, run once on Linux:
  boundaries, size, conventions, unused exports, duplication, formatting, lint,
  coverage, structural Story accessibility, typecheck, production build, and
  catalog build. Every gate runs to completion and reports failures. Keep its
  commands in the runner, not duplicated as extra CI steps.
- Linux checks test inventory and the release gate once. Each Mac checks the
  signing contract and native Mach-O architecture. Windows checks optional
  signing and MSIX staging. These contracts depend only on the JS dependencies.
  Each platform keeps its packaging-input and desktop update tests.
- PR builds verify emitted external imports against production dependencies.
  After the service build, [check-built-workers.mjs](../scripts/packaging/check-built-workers.mjs)
  checks known runtime lookups and worker entries, then parses Noor's workbook
  with the emitted worker outside the checkout. Keep the SheetJS import
  static inside the worker. New dynamic lookups need explicit packaging
  evidence. The package-input suite stages the installed speech provider
  on each runner and verifies resolution from the packaged binding's location.
- After dependency installation succeeds, documentation, package-input and inventory
  checks and Python setup continue after earlier test failures. Once Python setup
  succeeds, host checks continue too, so a broken documentation link cannot hide
  unrelated host failures. Every failed step still fails the source job. Electron
  smoke requires successful fresh renderer, service and Electron builds;
  cancellation stops subsequent work.
- Each platform builds the renderer and Electron boundary once, then reuses
  those outputs for `test:electron:smoke:built`. Host type checks and service
  builds do not repeat renderer work. Local `pnpm check:all` follows the same
  build-once rule; standalone smoke builds its own prerequisites.
  Daily local `pnpm check` is the smaller J01 core gate described in
  [Testing](../CONTRIBUTING.md#testing), not a replacement for source CI.
- The two-window Electron smoke invokes update actions through the authorized
  preload and IPC. All platforms verify save, recovery and replacement downloads.
  The Mac runner checks Squirrel's delayed handoff, Windows exercises the NSIS
  argument builder with process launch intercepted, and Linux checks AppImage
  relaunch. The update strategy suite covers deb shutdown ordering. Actual
  installed updates remain a separate N-to-N+1 check.
- The native OpenCode smoke reports the active operation when interrupted.
  Its fixture aborts SSE readers and disposes the panel before stopping the
  broker/process, bounds graceful process termination, and closes gateway
  connections so a failed assertion cannot leave source CI waiting indefinitely.
- Source CI does not build installers or frozen sidecars. Windows package
  verification remains mandatory in `release-windows.yml` before
  upload. Packaging failures are therefore detected at the release stage;
  source CI alone does not prove packaged delivery.
- Linux source Electron may use `--no-sandbox` under hosted Xvfb. Packaged apps
  and non-Linux launches must not inherit that flag.

## Frontend Toolchain

The renderer is built by an exact pinned Vite+ release. The version is declared
in the root and `renderer` manifests, held by a workspace override so no
transitive resolution can drift, and recorded again in the source block of
`toolchain/vite-plus.json`.

- Vite+ supplies the bundler and the checkers. Vite and Rolldown are bundled
  into the pinned release; Vitest, Oxlint, and the formatter come with it as
  aligned dependencies. `toolchain/vite-plus.json` is the committed inventory
  of exactly which tool versions that release resolves to.
- `pnpm-lock.yaml` remains the package-management authority. Vite+ installs
  nothing, and the workflows give its setup action no installation or Node
  ownership.
- Stable repository scripts delegate to pinned `renderer` tasks rather than
  invoking a tool directly, so the pinned release is the only path to the
  renderer's build, test, lint, and format behavior.
- Vite+ task-result caching is disabled repository-wide in the root
  `vite.config.ts` and again through the setup action's inputs. A green run
  must come from work that actually ran.
- Frontend builds retain only pnpm's content-addressed dependency store cache.
  No workflow caches frontend build outputs or test results. Native component
  reuse is separate and follows the input rules below.
- The setup action is pinned by commit, requests the exact Vite+ version, and
  declines Node management and dependency installation. The Node and package
  manager runtimes are provisioned by their own earlier steps.
- CI verifies the resolved-tool inventory before the renderer gate runs.
  `scripts/check-vite-plus-toolchain.mjs` asks the pinned release for its
  resolved toolchain and requires a deep match against
  `toolchain/vite-plus.json`, so a silent tool substitution fails the build.

Architecture rule fixtures also invoke the pinned `vp lint`; there is no
independently installed root Oxlint. The editor schema matches the inventory
version. The unused-code stage of `pnpm check:web` runs `pnpm check:unused` across
both workspaces, including the declared host worker and packaging entrypoints.

**Remaining lint scope:** Oxlint 1.79 introduces experimental React Compiler
diagnostics that the category settings also select. The configuration explicitly
defers the compiler rules that flag retained runtimes, imperative editors, and
Story fixtures; the existing Hooks order and exhaustive-dependency rules remain
errors. A clean lint run does not establish React Compiler compatibility. Review
those diagnostics before enabling compilation or adopting that additional policy.

## Native Packaging

- The independently downloaded PDF/OCR extractor keeps its console-enabled stderr channel for
  progress and failure reporting, while its Windows bootloader hides consoles
  owned by both the entry process and frozen multiprocessing workers.
- Base installers contain no Python, only an embedded extractor manifest.
  `scripts/build-extractor-component.mjs` publishes an independent tar.gz and matching JSON manifest per component version/platform;
  packaging verifies their hash, size, and target before embedding the manifest.
  macOS signs every native component binary/framework with Developer ID and
  requires accepted notarization before hashing the archive. Its temporary
  signing keychain joins the user search list for codesign identity resolution;
  the original list is restored on success and failure. Windows/Linux
  use the exact archive digest carried by the installed app. Component runtime
  installation is owned by [Data Lifecycle](architecture.md#optional-local-components).
- App packaging excludes source maps and SQLite development sources while retaining
  its native binary and runtime loaders. Duplicate PDF.js JS builds and bundled
  OpenCode SDK/TOML parser copies are excluded; PDF CMaps/fonts/WASM and DOCX
  worker dependencies remain available. The packaged smoke fetches each kind of
  PDF runtime resource and performs DOCX conversion. OpenCV and the extractor's
  Python environment are preserved.
- Packaging validates the extractor component before assembling the app; it
  downloads the published component unless `STASHBASE_SKIP_COMPONENT_DOWNLOAD=1`
  says a release job already did.
- Local voice typing ships the pinned `transcribe-cpp` binding and Koffi
  unpacked, plus the built speech worker and model notices. Before signing,
  [after-pack.mjs](../scripts/packaging/after-pack.mjs) resolves the platform
  provider from the binding's own dependency tree, checks the version and
  native entry point and copies the full provider under
  `resources/node_modules/@transcribe-cpp` beside `app.asar`. The unpack
  patterns alone cannot ensure collection of optional native dependencies.
  Model weights are excluded and download on demand when the user
  enables dictation from the composer microphone or
  **Settings → General → Voice typing** and are reused across updates. macOS
  requires the microphone usage description and audio-input entitlement. Windows
  packaging stages the x64 Visual C++ 14.40+ runtime DLLs app-locally from the
  build host's Visual Studio redistributable directory, so users need no separate
  runtime installer; missing or incompatible inputs fail packaging. Verify
  capture, native library loading, on-demand download, offline reuse and idle
  unload in each final signed artifact, including a clean Windows VM without a
  preinstalled redistributable. Source model smoke is not evidence of these
  packaged behaviors.
- Every unbundled local dependency loaded by the Electron main process must be
  included in the electron-builder input. The package-input test scans relative
  CommonJS dependencies that cross out of `electron/` so a source-only smoke
  cannot hide a packaged startup failure.
- The exact OpenCode runtime and SDK versions are lockfile inputs. Its native
  postinstall target must be copied to a stable resource outside asar rather
  than entrusted to dependency collection, must never be replaced by a PATH
  binary. Source CI starts that exact target and completes an SDK turn against
  a fake local model gateway. Packaged smoke repeats both the version check and
  model turn against the final signed resource, asserting that the process
  remains alive; no real account or model credential is used. Windows also stages
  a pinned ripgrep executable beside OpenCode, puts its directory on the private
  runtime PATH for native skill reads, and probes that executable in packaged
  smoke. The binary must be present before packaging rather than downloaded by
  OpenCode at runtime.
- Electron packages use electron-builder's official zip download and extraction
  path. Do not point `electronDist` at the unpacked npm installation: that path
  can flatten macOS framework symlinks before Developer ID signing.
- `package.json` owns the Electron fuse policy; electron-builder applies it
  before signing. Keep `runAsNode` enabled because the packaged local service
  and stdio MCP launcher execute Electron's embedded Node runtime. Keep
  `enableNodeOptionsEnvironmentVariable` enabled: disabling it also removes
  `NODE_EXTRA_CA_CERTS`, which current runtime environment handling preserves.
  Removing either capability requires a separate compatibility decision and
  startup/certificate evidence. Disable `enableNodeCliInspectArguments` for
  the Electron main process. In Electron 39.8.8, this fuse does **not** block
  inspection in `ELECTRON_RUN_AS_NODE` mode; it is not a general ban on Node
  debugging or arbitrary code execution.
- Native Electron smoke includes `scripts/packaging/electron-fuses.test.mjs`.
  It uses a disposable runtime, a working-inspector positive control, blocked
  `--inspect`/`--inspect-brk` launches, and retained Node/environment behavior.
  `scripts/smoke-packaged-server.mjs` reads all three configured values from the
  actual packaged binary, starts its local service, and initializes its stdio
  MCP process to read a registered project. These checks run on each native
  release platform; reading fuse bits alone does not establish compatibility.
- Each platform publishes electron-updater metadata beside its artifacts:
  the platform-specific latest-mac.yml, latest.yml, or latest-linux.yml plus generated
  differential-download sidecars. Metadata and artifacts come from the same
  tagged build; clients never infer versions by scraping release tags.
- Artifact upload gates fail closed unless macOS has DMG, ZIP, and metadata;
  Windows has NSIS EXE, blockmap, and metadata; and Linux has deb,
  AppImage, and latest metadata carrying its embedded blockmap size.
  All four platform/architecture extractor archives and manifests must exist on
  their separate immutable component prerelease before application packaging starts.
  Component prereleases never become the latest desktop release.
  Publishing a component set can be rerun: GitHub can apply the publish edit
  and still answer with an error (HTTP 500 on 2026-12-10, release 2.21.0), so
  a rerun that finds the set published verifies its bytes again and edits nothing.
- Versioned release assets are immutable. Platform Adapters upload only to a
  draft and never overwrite an existing name. If a coordinated run leaves an
  incomplete draft, delete that draft and rerun from the same tag rather than
  replacing individual bytes under the version.
- Draft lookup resolves the tag through GitHub GraphQL, then reads and uploads
  through the numeric REST release id. The REST tag endpoint does not expose an
  unpublished draft and must not be used as the draft-existence check.
- Windows provisions the manifest-reading Node runtime and compiler tools inside
  MINGW64. Linux preserves the documented glibc/glibc++ baseline. macOS targets
  12.0 for the desktop application. Intel native search/extraction bundles use
  macOS 15 dependencies; older Intel systems retain project entry and editing,
  while those components report unavailable without blocking application startup.
  Intel OCR uses the last selected ONNX Runtime/OpenCV releases with x64 wheels;
  other platforms keep their existing dependency resolution. Intel OpenCode uses
  the baseline executable so build-runner AVX2 support cannot narrow customer CPUs.
- On Windows, Linux and both Mac architectures, `pnpm smoke:packaged-server`
  must pass before publication. It copies the packaged application outside
  the checkout, starts its embedded Node host with a clean profile and limits
  inherited environment variables. The test driver can use development
  dependencies. Product behavior must come from the copied app.
- The driver installs the verified release PDF/OCR archive into that profile
  using loopback HTTP, checks offline reuse and exercises the shipped host
  and stdio MCP launcher against disposable [Noor samples](../scripts/fixtures/manual-test/template/).
  [Product acceptance](../scripts/packaging/product-acceptance.mjs) checks
  Excel and Dutch CSV hits independently, the saved subtotal and hidden
  sheet, ODS, Word comments and revisions, PDF page coordinates, OCR,
  subtitles, file renames and Agent edits reopened after a host restart.
  OpenCode uses a local model gateway. Tool assertions use deterministic
  MCP calls, with no model account or real customer files.
- The packaged voice job feeds a recorded PCM fixture through the production
  API. The harness reuses the source CI model cache and downloads the pinned
  model on a cache miss. For offline runs pass `--model /path/to/model.gguf`.
  The host verifies the copy before inference. Real capture, page layout,
  installer and upgrade behavior remain [human checks](../release-checklists/ui-sanity.md).
  To reproduce a regression, run the same command with `--app` pointing at
  the earlier app or unpacked directory. Keep the matching extractor archive
  for each package in `release.nosync/` and compare the named failing steps.
- The application icon is generated, never hand-edited. `build/icon.svg` is
  the only source; `pnpm build:icons` renders it through Electron's own
  Chromium into `build/icon.png`, the `build/icons/` set, `build/icon.ico`,
  and `build/icon.icns`, drawing the 16, 32, and 48 px rasters with heavier
  strokes so the mark survives those sizes. Regenerate after any change to the
  SVG and commit the rasters with it; the packagers read the rasters, not the
  SVG.

### Native Component Reuse

`extractor-components.yml` is the single publication owner for PDF/OCR. The
component version is `0.0.0-extractor.<input-sha256>`, independent of the app
version. The digest covers extractor sources, Python constraints, build/signing
recipes and their workflow, the manifest schema, and the resolved archive/schema
Node dependencies. App version bumps and renderer-only lockfile changes do not
invalidate it. Published components retain their original build environment;
runner image rotation alone does not rebuild already published binaries. Change
the component recipe when deliberately refreshing the interpreter/build image.

On a miss, the component workflow builds four native targets, signs/notarizes
macOS, uploads only to a draft, verifies every archive against its manifest and
publishes a non-latest prerelease. On a hit, it requires a complete public set.
Incomplete drafts fail closed and must be deleted before retrying. Platform app
jobs download the selected component, verify its identity/size/hash, embed its
manifest, and run the existing real PDF/OCR plus offline-reuse packaged smoke.
They do not sign, rebuild or re-upload an unchanged extractor. The runtime keeps
using the same installed component across app updates that pin the same manifest.

`native-components.yml` prepares unsigned Python bundles on pushes to `main`
that change the cache inputs or the warm-up workflow. It can also run manually.
Release jobs still rebuild on a miss. The workflow produces no installer and
uses no signing credentials. The shared `prepare-native-components` action is
also used by the component publication workflow; app release jobs ship no
Python and do not run it. GitHub release tags can restore the default branch's
caches; a cache written only under one tag is not shared with the next tag.
Only extractor builds on `main` save these component caches.

Keys include OS, architecture, hosted image version, component inputs, and the
shared build recipe; Python also includes the interpreter patch version and
the full dependency constraints. They exclude the application version and use
no fallback keys. Changed inputs, image rotation, eviction, or an unfinished
warm-up result in an ordinary cold build. UI-only releases can reuse unchanged
components. Cache hit status is recorded in the Actions job summary.

Python runtime and isolated build dependencies use `python/constraints.txt`,
generated with `pnpm lock:python` (requires `uv`). The input digest check rejects
requirements edits without a refreshed resolution. Review dependency updates
in the generated file; the resolver retains existing pins where compatible.
The build reconciles its environment before freezing instead of accepting any
already-installed PyInstaller version. Source setup uses the same constraints.
`pnpm test:package-inputs` runs both scripts' initialization with controlled
subprocesses from checkout paths containing spaces, apostrophes, Unicode, `%`
and `#`, then verifies the constraint with a real pip no-index dry run. It also
checks distinct checkouts retain their own constraints without a shared temporary
file or PowerShell invocation; it does not freeze or package a sidecar.
After regenerating constraints, validate a clean resolution with Python 3.13's
`pip install --dry-run --ignore-installed -c python/constraints.txt -r python/requirements-extract.txt -r python/build-requirements.txt`.
Universal uv resolution and an existing environment can miss index-level Python
compatibility restrictions. RapidOCR stays on 1.2.3 because later releases
declare Python <3.13; the hosted cold component builds verify actual installation.

Save Python bundles before macOS signing mutates the extractor. Unsigned caches
only accelerate a new component build. Every application release validates its
selected published component and runs the packaged smoke. Reuse is not evidence
that the newly assembled application passed. Hosted cold/warm component
publication and measured end-to-end savings remain to be verified after this
pipeline change is deployed.

The compression policy remains electron-builder's default `normal`. Compare
cold and warm release jobs and archive size/upload time before changing it;
lower compression can trade build time for larger downloads. Actual Windows
and Linux cache restoration, frozen Python execution, macOS signing after
restoration, and end-to-end time savings require hosted release evidence.

Local validation of the packaging filters against the extracted 2.15.10 arm64
payload removed 13,181,805 bytes. Current built services over that filtered
resource tree passed Electron main-dependency loading, PDF resource requests,
DOCX worker loading/conversion and project file flows. The source-built real
Electron lifecycle smoke also passed. This was an isolated resource harness,
not a newly signed installer; compressed download size and all-platform hosted
publication remain unmeasured for this change.

## macOS Developer ID Distribution

The macOS Adapter builds arm64 on `macos-15` and x64 on `macos-15-intel`.
Each runner verifies its signed application and independent extractor. Artifacts are staged separately, then `scripts/merge-macos-artifacts.mjs`
checks both application versions, architectures, and payload hashes
before creating one latest-mac.yml containing both ZIP/DMG pairs. Only the
combined set is uploaded to the draft; parallel jobs must never upload competing
metadata under the same name. Homebrew selects the DMG and checksum by CPU.
The v2.9.11 source commit passed [CI on all four native targets](https://github.com/liliu-z/stashbase/actions/runs/35709192270)
after its Ubuntu and Windows jobs were rerun once: the first attempt failed the
renderer coverage gate on a Milkdown timer firing after the revision test
environment was torn down, with every renderer test passing, and the Windows
project-file suite on temp-folder cleanup while the index daemon was still
exiting; the same source had passed on `main` at the same time, and the
v2.9.10 `main` push had hit the same coverage error. Its first
[coordinated run](https://github.com/liliu-z/stashbase/actions/runs/35711691238)
passed both macOS architectures' signing, notarization, and mounted-DMG checks,
the Windows and Linux packaged runtime checks, the complete update-set
verification, publication, and the Homebrew cask update. The v2.9.8 release
needed a [second run](https://github.com/liliu-z/stashbase/actions/runs/35362942755)
from the same tag after its Intel signing job received no timestamp for one
nested Python binary; the incomplete draft was deleted first. Every platform
asset, all three latest metadata files with their blockmaps, and the four
extractor archives with manifests are on the public release; the Windows set is
the NSIS installer, its blockmap, and latest.yml, which lists the installer
alone. Local checks of the downloaded arm64 DMG matched the cask's checksum,
reported 2.9.11, and passed strict/deep codesign, Gatekeeper's notarized
Developer ID assessment, and stapler validation; that package was not launched
from the release session. Real Intel macOS 12–14 entry/editing,
representative OCR quality, live release-component delivery, the packaged
in-app runtime update, a packaged Windows installer launch, and N→N+1 updates
remain release checks.
Artifact tests exercise checksum rejection and the installed electron-updater's
architecture selection; the generated Homebrew cask passes Ruby syntax validation.

Published macOS apps use a Developer ID Application identity, Hardened Runtime,
secure timestamps, Apple notarization, and a stapled ticket. The after-sign
notarization hook retries only CloudKit ticket connection losses after an
accepted submission; the mounted-DMG verifier applies the same bounded retry
to ticket validation. Other signing and notarization failures stop the release.
Release packaging fails closed when signing or notarization credentials are missing, incomplete,
or ambiguous. The `afterPack` adapter validates versioned framework symlinks
before signing. It preserves the original bundle in clean CI workspaces and
uses a metadata-free clone only for local File Provider workspaces; no package,
Homebrew, or recovery step may mutate or ad-hoc re-sign the app afterward. The
bundled OpenCode/Bun executable is declared as an additional nested signing
target and alone receives the unsigned-executable-memory entitlement it needs
under Hardened Runtime; the main app and ordinary helpers must not inherit that
exception. Its per-file signing adapter must stay synchronous because the
pinned signing library consumes that callback without awaiting a Promise. The
mounted release DMG must pass `codesign`, Gatekeeper `spctl`, and stapler
validation before upload.

## Windows Distribution and Optional Authenticode

Windows releases do not require a signing certificate. Without both
`WIN_CSC_LINK` and `WIN_CSC_KEY_PASSWORD`, the workflow publishes an unsigned
NSIS installer so packaging and the stable updater channel remain usable;
initial installation can therefore show Windows' unknown-publisher warning.
The updater still verifies the installer hash declared by the release-generated
**latest.yml**. Windows publishes the NSIS installer with its blockmap and
metadata only; there is no zip or portable build, because the updater consumes
the installer and an extracted archive runs without an uninstall entry and
fails outright when launched from inside the archive. Never replace an artifact
or metadata file under a published version.

Signing remains an optional fail-closed upgrade. If either signing secret is
present, both are required; when both are present electron-builder forces
signing, the workflow checks every NSIS executable with
`Get-AuthenticodeSignature`, and the packaged updater records its publisher
verification contract. A build installed from that signed channel must not be
downgraded to unsigned replacement updates.

## Microsoft Store MSIX

The Windows Adapter also stages the complete, smoke-tested `win-unpacked`
directory under `app/` and runs Windows SDK MakeAppx with schema and semantic
validation enabled. `build/windows-store/AppxManifest.xml` owns the Partner
Center identity, desktop entry point, `runFullTrust` capability and `stashbase://`
protocol. `scripts/packaging/windows-store.mjs` maps the stable application
version to `major.minor.patch.0`; the Store owns the final revision segment.
The icon generator derives the three Store assets from `build/icon.svg`.

`scripts/package-windows-store.ps1` rejects a stale Windows executable and
fails if staging or MakeAppx fails. The Windows job uploads the unsigned MSIX,
SHA-256 and the generated source record as the `store-msix-package` Actions artifact,
retained for 90 days. The source record binds the actual tag checkout, commit,
Actions run and package digest. Store submission verifies that record against the
selected release and downloaded bytes before creating or changing a submission.
The workflow run must come from this repository's approved main or exact-tag
workflow; its `head_sha` identifies that workflow ref, not necessarily the
Windows Adapter's tag checkout. This permits a delayed automatic release or a
manual tagged rebuild from newer main without weakening package identity checks.
It does not add MSIX to the NSIS updater feed or publish it as a direct installer.
Microsoft signs Store submissions; this artifact is not a signed sideload package.

For another submission build, dispatch `.github/workflows/build-msix.yml` with
an existing release tag containing this support. It uses the exact-commit CI
gate and the same Windows Adapter, without uploading or modifying GitHub Release
assets. The selected tag must already have its published extractor component.
Ordinary releases produce the Store artifact in the coordinator run as well.

### Store automation and channel completion

`release-channels.yml` runs after public publication, even when the Homebrew or
CDN follow-up fails. It does not delay other channels for Store certification.
It also runs every six hours and supports manual dispatch with an optional tag
and original artifact run ID. A successful Actions run can still mean Store
certification is pending: `release/all-channels` remains pending until every
channel passes. The job summary and `release-channel-status` JSON artifact show
the individual results. Missing configuration, rejected submissions, mismatched
versions and failed network checks fail visibly; no issue/email is sent by code.
All invocations share a serial concurrency group with the maximum pending queue,
so monitoring does not replace a queued release carrying its artifact run ID.

One-time Store setup (credentials can be configured during initial certification;
automatic updates wait for the first manually submitted version to be published):

1. Associate the Partner Center account with a Microsoft Entra directory and
   associate an application with submission access, following Microsoft's
   [submission API prerequisites](https://learn.microsoft.com/en-us/windows/uwp/monetize/create-and-manage-submissions-using-windows-store-services).
   In **Account settings > Tenants**, create or associate the directory. Then
   use **User management > Microsoft Entra applications** to add a dedicated
   release application with the API's required **Manager** role. Review the
   access grant with the account owner before applying it. If either navigation
   item is absent, check **My access** and resolve the account's directory/role
   access first; creating an unrelated Azure app alone does not authorize Store
   submissions.
2. Add `MS_STORE_TENANT_ID`, `MS_STORE_CLIENT_ID`, and `MS_STORE_CLIENT_SECRET`
   as repository Actions secrets. Never put the secret in chat, source, logs,
   command arguments or reports. Record its expiry with the account operator.
3. After this workflow is on `main`, dispatch **Release channels** for the
   desired public stable tag with the original coordinated Release run ID.
   Normal future releases supply both inputs automatically.

Credential record (2026-11-25): **StashBase GitHub Release** is associated with
Partner Center with the Manager (Windows) role, and all three repository Actions
secret names are present. The current client key was created on 2026-11-25 and
expires on **2028-11-25**, as shown in the application's **Keys > Expires** column.
Rotate it before expiry: create a replacement, update `MS_STORE_CLIENT_SECRET`,
verify authentication, then remove the old key. Secret presence alone does not
establish successful API authentication; verify it in the hosted channel run.

#### Check an existing release during certification

After the workflow is available on `main`, run a check without creating a new
application release or modifying the pending Store submission:

```bash
gh workflow run release-channels.yml --repo liliu-z/stashbase --ref main \
  -f tag=v2.19.1 -f check-only=true
gh run list --repo liliu-z/stashbase --workflow release-channels.yml --limit 5
```

Use the desired public stable tag in later checks. In the Actions UI, choose
**Release channels > Run workflow** and leave **check-only** enabled. This mode
obtains a Microsoft token, reads the existing submission, checks the public
channels, and writes the report and aggregate GitHub status. It never creates,
updates, uploads, commits or deletes a Store submission. GitHub does not reveal
saved secret values; test authentication in this hosted job rather than trying
to retrieve secrets into a local shell.

Bootstrap evidence (2026-11-25): the hosted
[read-only check](https://github.com/liliu-z/stashbase/actions/runs/45552682340)
authenticated successfully and verified v2.19.1 on GitHub, the five CDN
installers, both Homebrew architectures and all four website download buttons.
Store submission `1152921505702500089` returned `Certification`; the aggregate
`release/all-channels` status correctly remained pending. No Store submission
was changed. The [scheduled check on 2026-11-26](https://github.com/liliu-z/stashbase/actions/runs/45738410131)
then verified all public channels and Store status Published with package 2.19.1.0;
the aggregate status reached success. The v2.19.2
[coordinated run](https://github.com/liliu-z/stashbase/actions/runs/45855601916)
then passed Windows packaging and source-provenance checks, uploaded the MSIX and
committed API-created submission 1152921505702517725. Its initial status was
CommitStarted; that is submission evidence, not Store publication or installation.

| Report result | Meaning and next action |
|---|---|
| Other channels pass; Store pending | Certification/publication is still in progress. Keep the current submission; the six-hour monitor will check again. |
| All channels pass | The matching Store package is published and all checked download channels agree. Installed-app update acceptance is still separate. |
| Authentication or permission failure | Check the Entra application, Partner Center role and the three Actions secrets. Rerun the check after fixing configuration. |
| Certification failure | Read the certification report in Partner Center and address its findings before another submission. |
| CDN, Brew or website mismatch | Repair the named channel and rerun the check; do not rebuild or overwrite the released application assets. |

#### Every subsequent application release

Follow the [release sequence](#release-runbook) with one patch/minor/major choice
and one version-bump commit. All desktop packages use that version, and the
Store package uses `X.Y.Z.0`. The public GitHub release drives the CDN manifest,
website download buttons and Homebrew cask. After those jobs, **Release channels**
submits or tracks the Store update and reports each channel's state. Microsoft
certification proceeds independently; other platforms do not wait for it.

While the first submission is in certification, automatic Store processing only
tracks it. New Store submissions wait for the first published version. Later,
the latest stable release waits if an older version occupies the submission
slot, then proceeds when it becomes available. Inspect the report after each
release; an Actions success with a pending Store row is not all-channel completion.
To resume an upload manually, disable **check-only** and supply the original
artifact run ID (or reuse its saved receipt). Ordinary release calls and scheduled
runs use submission/tracking mode; manual checks default to read-only.

`scripts/store-release.mjs` owns Store submission, tracking, and CDN Store
version publication (`/microsoft-store.json` in `stashbase-downloads`, enabled by
`--publish-cdn` on non-read-only runs). It only writes `/microsoft-store.json`
from Partner Center's verified `Published` x64 submission (skipping unchanged or
older versions), so Store builds never announce releases that are still in
certification. It validates the
Partner Center identity and the tagged commit's artifact workflow, verifies the
MSIX hash and embedded identity/version, creates an upload ZIP, and retains the
last published listing, pricing, age ratings, declarations and certification
notes. Only packages and immediate publishing are changed. An unsupported
Pricing Version 2 value fails closed for operator handling instead of inventing
a replacement price. Changes to declarations or listing content still require
review of their owning Partner Center fields.

GitHub deployments in the `microsoft-store` environment persist a non-secret
receipt: tag, commit, original artifact run, package hash and submission ID.
An initial source-only receipt lets scheduled runs resume after waiting for older
certification. A mistaken source can be corrected by supplying another approved
workflow run only while neither a package hash nor a submission ID is recorded.
Read-only checks never replace the source. Once either binding exists, the source
is immutable; package provenance and identity checks still precede submission.
The submission ID is recorded before modifying or uploading the new draft.
Retries use that same receipt and immutable artifact, while an already committed
submission is only read. A pending draft without a matching receipt is never
adopted, changed or deleted. A lost create response or receipt-write failure
requires inspection of the unowned draft in Partner Center. Do not mix portal
edits with API-owned submissions; follow Microsoft's recovery guidance if that
has happened. The code does not delete or cancel submissions automatically.

While an older version is in certification, the latest release waits for the
single Store submission slot. The scheduled check submits the current latest
version once the slot clears; intermediate releases may be superseded. Rejection
stops automatic progression for operator review. An expired artifact is an
explicit failure; do not substitute rebuilt bytes under a bound receipt.
Prefer the next version, or finish the already reviewed submission manually.

`scripts/check-release-channels.mjs` verifies public platform assets, all three
updater metadata files and sidecars, CDN manifest digests and public file sizes,
both Homebrew architectures and checksums, and all four direct-installer platforms
in a fresh browser. Once the Store channel reaches `success`, it also verifies
that the CDN Store manifest at https://downloads.stashbase.ai/microsoft-store.json matches the published
product ID and release version. A Microsoft Store website button must point to this product's
listing; its static version label may lag while certification runs and never
substitutes for the Windows installer check. The browser uses no account/profile and
blocks telemetry. Store completion requires a matching x64 package in the last
published submission, allowing the Store-owned fourth version segment. Store
SAS URLs, tokens and full submission JSON are never included in receipts/reports.
Only structured error codes are retained; full certification reports remain in
Partner Center. Reports do not establish an installed-app N-to-N+1 update.

For a read-only local audit, run `node scripts/store-release.mjs --tag vX.Y.Z
--read-only`, then `node scripts/check-release-channels.mjs --tag vX.Y.Z`.
Browser checks require the pinned Playwright Chromium installation. `--skip-website`
is available for HTTP-only diagnostics and deliberately leaves that row pending.
An absent Store credential/report is a failure, not an implicit skip. Scheduled
checks do not alter CDN objects or the Brew tap: repair those by rerunning their
failed publication job, then rerun **Release channels**. Never republish the app
or overwrite released bytes to fix a channel's follow-up.

Partner Center product `9N1Z6TB2H2P5` receives the extracted `.msix` through its
Packages page. Package acceptance is separate from certification. Complete the
listing, screenshots, privacy policy, age ratings, pricing and capability
justification before submitting. `runFullTrust` is needed for local project
files, extractor processes and native Agent subprocesses.

Local staging/updater tests and unpackaged payload smoke do not establish MSIX
installation or package-identity behavior. Verify installation and launch on
Windows, first completed Agent replies, OAuth/billing return, native notifications,
file persistence and Store updates in the signed/installed package. Record those
results in J01; do not describe a successful MakeAppx run as Store approval.

References: [Microsoft Store signing](https://learn.microsoft.com/en-us/windows/apps/publish/faq/get-started-with-the-microsoft-store),
[manual MSIX manifest](https://learn.microsoft.com/en-us/windows/msix/desktop/desktop-to-uwp-manual-conversion),
[Store versions](https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/package-version-numbering?pivots=store-installer-msix).

## Release Asset Upload

Every platform Adapter uploads through `scripts/upload-release-assets.mjs`, so
one Module owns the upload rules for macOS, Linux, and Windows. The draft
lookup in `scripts/github-release-api.mjs` is the only place that decides a
release may receive assets, and it accepts a draft alone.

- Assets upload one at a time. An attempt that stalls is aborted after fifteen
  minutes so it cannot hold a job open until the run is cancelled.
- GitHub answers a large upload with `500 Error saving asset` intermittently,
  and a save that fails that way can leave a placeholder asset record behind.
  Each attempt therefore discards any record for that name that never reached
  `uploaded`, then retries the same asset with a bounded backoff that tolerates
  roughly twenty minutes of refusals before failing the job. A fault that
  outlasts the budget is a GitHub outage, and the job fails rather than
  publishing a partial update set.
- An asset already stored is kept only when both size and SHA-256 match this
  build. Different bytes or a missing digest stop the release, including
  same-sized update metadata from another build. Versioned assets are immutable.
- A rejection GitHub will not reconsider is not retried.

Assertions live in `scripts/github-release-api.test.mjs` behind
`pnpm test:updates`.

## Maintainer Handoff

Version choice and pushing the explicit standalone version-bump commit remain
maintainer-controlled. Successful exact-commit source CI automatically starts
tagging and coordinated publication. Public application publication occurs only
after all platform jobs and asset checks pass.
Do not commit packaged artifacts; outputs belong under `release.nosync/`.

Use the [release test plan](../scripts/fixtures/manual-test/PLAYBOOK.md) on
the candidate before the release push. After workflows finish, verify the
release assets and tap update, then record the [human checks](../release-checklists/ui-sanity.md)
for first use, provider connections, packages and N→N+1 updates. Keep pending
human evidence visible in the handoff. Publication and verification have
separate statuses.

Search by meaning and its retrieval quality evaluation were retired
(2026-12-10). Deterministic keyword search checks and packaged integration
checks remain in place.

## Implementation Map

| Role | Stable entry points |
|---|---|
| Source CI | `.github/workflows/ci.yml` |
| Renderer gate runner | `scripts/renderer/check-web.mjs` behind `pnpm check:web` |
| Frontend toolchain Interface | the pinned Vite+ version in `package.json`, `renderer/package.json`, and `pnpm-workspace.yaml`, against the resolved inventory in `toolchain/vite-plus.json` |
| Toolchain verifier | `scripts/check-vite-plus-toolchain.mjs`, with the workflow contract in `scripts/vite-plus-ci.test.mjs` |
| Tag gate Interface | `.github/workflows/release-ci-gate.yml` and `scripts/require-green-ci.mjs` |
| Publication coordinator | `.github/workflows/release.yml`, `scripts/select-release-tag.mjs` |
| Independent PDF/OCR publication | `.github/workflows/extractor-components.yml`, `scripts/prepare-extractor-release.mjs`, `scripts/packaging/extractor-release.mjs` |
| Platform Adapters | `.github/workflows/release-macos.yml`, `release-linux.yml`, `release-windows.yml` |
| Release asset upload Module | `scripts/upload-release-assets.mjs` over the draft lookup and upload rules in `scripts/github-release-api.mjs` |
| Native build reuse | `.github/workflows/native-components.yml`, `.github/actions/prepare-native-components/action.yml`, `python/constraints.txt`, `scripts/lock-python.mjs`; contracts in `scripts/packaging/native-cache.test.mjs` |
| Packaging Module | `scripts/package-desktop.mjs`, signing contracts, `scripts/sign-macos-app.cjs`, `scripts/update-artifact-contract.mjs`, `scripts/build-python-sidecar.mjs`, `scripts/after-pack-macos.cjs` |
| Application icon | `scripts/icons/build.mjs` behind `pnpm build:icons`, rendering `build/icon.svg` in `scripts/icons/render.mjs` with the size table and containers in `scripts/icons/encode.mjs` |
| Packaged verification | `scripts/smoke-packaged-server.mjs` (including the explicit OpenCode resource version probe) and platform release verifiers |
| Focused evidence | `scripts/packaging/inputs.test.mjs`, `scripts/icons/encode.test.mjs`, `server/__tests__/opencode-native-smoke.test.ts`, `scripts/require-green-ci.test.mjs`, signing contract tests, `scripts/update-release-contract.test.mjs`, `electron/update-install-strategy.test.cjs`, the platform workflows, and the N→N+1 release check |

## Release Runbook

When asked to release, run this sequence unattended after the one version
choice:

1. Inspect `git status` and `git log --oneline -10`; group pending work into
   focused commits on `main`. Complete the applicable pre-commit gates.
   Run [Noor's writing loop](../scripts/fixtures/manual-test/PLAYBOOK.md)
   once on the candidate product code, plus only the scenarios triggered by
   the release diff or reported failures. Reuse this candidate's results across a version-only bump.
   Record blocked checks and actual failures separately.
2. Ask whether the `package.json` version bump is patch, minor, or major.
3. Commit only the bump as `chore: bump to <version>`, as the final commit in
   the push. Do not create a release branch or push the same source first.
4. Push `main` once. The `CI` workflow validates that exact final commit; on
   success, the Release workflow creates its immutable tag, prepares the draft,
   publishes or reuses the independent component set, packages all platforms,
   verifies the update set, publishes the app, and updates Homebrew. Do not
   manually publish a draft. `HOMEBREW_TAP_TOKEN` needs tap push access.
5. If CI fails without requiring source changes, rerun the failed jobs. If fixes
   must follow the bump, wait for their exact `main` commit to pass CI, create
   the version tag at that successful commit, and manually dispatch `release.yml`.
   For a packaging/upload failure, delete the incomplete application draft and dispatch `release.yml` with the
   same tag. Delete an incomplete component draft as well if component publication
   failed; retain already public components. Never clobber versioned assets.
   A failed `publish-downloads` job leaves the GitHub release public; rerun that
   job or dispatch `download-mirror.yml` with the tag instead of redispatching
   `release.yml`, which refuses a tag that is no longer a draft.
6. After Actions finish, verify the public app assets, all three update metadata
   files and generated sidecars, the separate four-platform component set pinned
   by the application, and the tap update. Report the
   [human checklist](../release-checklists/ui-sanity.md) per platform and
   provider, including N→N+1 updates before calling the update path verified.
   Inspect **Release channels** and the `release/all-channels` commit status;
   Store pending is distinct from all channels complete. See
   [Store automation and channel completion](#store-automation-and-channel-completion)
   for configuration, receipts, scheduled tracking and channel-specific recovery.

Release notes identify separate arm64/x64 installers, the older Intel component
limitations, Developer ID signing, and notarization. The macOS workflow requires the signing certificate secrets
`MAC_CSC_LINK` and `MAC_CSC_KEY_PASSWORD` plus the App Store Connect Team API
key secrets `APPLE_API_KEY_P8`, `APPLE_API_KEY_ID`, and `APPLE_API_ISSUER`.
Windows signing is optional; configure both `WIN_CSC_LINK` and
`WIN_CSC_KEY_PASSWORD` together when it is introduced.

### macOS signing credential setup

Create a Developer ID Application identity, install its certificate with the
matching private key, and export a password-protected `.p12` for
`MAC_CSC_LINK` / `MAC_CSC_KEY_PASSWORD`. A certificate without its private key
cannot sign a build. The separate App Store Connect Team API `.p8` key supplies
notarization authentication via the three `APPLE_API_*` secrets above.
The workflow decodes the key into a protected temporary file and supplies its
absolute path as `APPLE_API_KEY`; it does not pass base64 key text as that path.
See Apple's [certificate setup](https://developer.apple.com/help/account/certificates/create-developer-id-certificates/)
and [API-key setup](https://developer.apple.com/documentation/appstoreconnectapi/creating-api-keys-for-app-store-connect-api)
when provisioning credentials. Never print or commit private keys.

`build/entitlements.mac.plist` and its inherited/native-runtime variants own
actual entitlements, including `com.apple.security.cs.disable-library-validation`.
Narrowing this exception requires packaged native compatibility evidence.
Current OpenCode executable-memory exceptions are described above; do not
apply older general entitlement advice over the per-file signing contract.

Local macOS package and cask preview only; it never uploads or publishes:

```bash
pnpm dist:brew --dry-run
```

On a fresh machine, install and authenticate `gh`. Never commit a DMG or other
package; `release.nosync/` is the only output root.

Known macOS failures:

- `SecKeychainUnlock: The user name or passphrase you entered is not correct`
  from `security set-key-partition-list` while electron-builder imports the
  identity into its temporary keychain means the hosted image's keychain
  services refuse a pre-session unlock; the macOS 26.6 image does, where
  26.5 did not. The macOS Adapter therefore runs on the pinned `macos-15`
  image rather than `macos-latest`. A retry on the refusing image does not
  help; lift the pin only after a dispatched run on the newer image signs
  and notarizes.
- `bundle format is ambiguous` means a framework no longer has Apple's required
  versioned-bundle layout. The pre-sign structure check must identify a
  flattened top-level link before `codesign`; ensure packaging uses the official
  Electron zip extraction path rather than copying `node_modules/electron/dist`.
- `resource fork / Finder information detritus` means iCloud/File Provider
  metadata reached the bundle. Keep both defenses: `.nosync` output and the
  local-only `afterPack` `ditto --noextattr` clone before signing. CI must retain
  electron-builder's original bundle because it does not have File Provider
  metadata. `xattr -cr` alone is not sufficient in a local File Provider
  workspace because the provider can reapply tags.
- `Unable to find next certificate in the chain` means the Developer ID G2
  intermediate certificate is absent from the signing keychain. Install the
  Apple-published intermediate before exporting or using the identity.
- `A timestamp was expected but was not found` from `codesign --timestamp` on
  one nested binary means Apple's timestamp service did not answer that
  request from the runner; nothing in the bundle or the identity is wrong.
  Delete the incomplete draft and dispatch the coordinator again from the same
  tag rather than signing without a timestamp, which notarization would reject.
- `NSURLErrorDomain Code=-1005` from `api.apple-cloudkit.com` during stapling or
  ticket validation is a lost connection to Apple's ticket service. The macOS
  hook and mounted-DMG verifier retry only that error with bounded delays; if
  it persists, keep the release draft unpublished and retry the coordinated
  release after removing the incomplete application draft.
- A rejected notarization must stop publication. Retrieve the notary log,
  repair every unsigned nested Mach-O or invalid entitlement, and rebuild from
  source; never patch an already signed bundle.

## Validation for Pipeline Changes

Run:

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

Exercise the reusable tag/CI gate against matching, missing, active, failed,
and annotated-tag cases. Exercise missing, partial, conflicting, and complete
macOS credentials plus absent, partial, and complete optional Windows signing
credentials through focused contract tests. Any native manifest or packaging
change must pass the platform verifier and `pnpm smoke:packaged-server` before
publication. A change to the pinned frontend toolchain, the setup action, or the
renderer gate set regenerates `toolchain/vite-plus.json` from the release itself
rather than by hand.
