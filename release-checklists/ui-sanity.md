# Packaged UI Release Sanity

Run this short pass against release-candidate packages after source CI and the
platform packaging workflows succeed. It covers **installers, code signing,
real N → N+1 upgrades, OS permissions, and native desktop integration** that no
automated suite can fake.

**Division of labor with manual testing:**
- [`scripts/fixtures/manual-test/PLAYBOOK.md`](../scripts/fixtures/manual-test/PLAYBOOK.md)
  owns product behavior, the P0 core writing loop, and change-driven feature
  checks.
- This file (`release-checklists/ui-sanity.md`) covers only packaged/native
  release gates. Do not duplicate routine feature flows here.

`Jxx` labels refer to the stable product flows in
[`design-docs/journeys/README.md`](../design-docs/journeys/README.md).

Record one result per package/platform:

- Tag and commit SHA:
- CI run URL (successful for the exact commit):
- Coordinated Release workflow URL:
- Package/asset name and source:
- Platform and OS version:
- Tester and date:
- Start/end time (target: 10–15 minutes):
- Result: pass / fail / not applicable
- Evidence or issue links:
- Notes and every not-applicable reason:

Use a disposable folder and non-sensitive test documents. Do not paste tokens,
credentials, personal documents, or private agent output into screenshots or
issue reports. Check an item only after observing the result; record a concise
reason when a platform cannot exercise it.

Before launching any test package, follow the
[telemetry suppression instructions](../docs/usage-statistics.md#testing-and-development).
Start the app with `STASHBASE_TELEMETRY_DISABLED=1` and verify local telemetry
preferences report `available: false` before exercising flows. Reapply the
override to each new process, including update verification. Never use
production PostHog as the test event sink.

## Packaged & OS-integration checks

- [ ] **J01 · Install, signing & clean launch** — Install or unpack the release
  asset through the platform's normal path. Confirm one window appears and
  quits cleanly with no orphan process/port. On macOS, confirm Gatekeeper
  accepts the downloaded Developer ID-signed, notarized app without a security
  override; preserve the automated `codesign`, `spctl`, and stapler results
  with the release evidence.
- [ ] **J01 · Real N → N+1 upgrade** — Start from the previous published
  version N on the ordinary stable channel and update to candidate N+1. Leave a
  harmless unsaved edit open and run **Check for updates** in
  **Settings → General**. Confirm background download finishes without
  interrupting work until **Restart to update** appears in the sidebar. Click
  it once and confirm save-barrier handling, installation, relaunch, the N+1
  version, and exactly one running instance. Exercise macOS (installed DMG
  app), Windows (NSIS), and Linux (AppImage, plus deb when shipped, recording
  the expected administrator prompt). Record the observed N and N+1 versions
  plus installed asset names.
- [ ] **J02 · Native pickers & OS drag-and-drop** — Exercise the real native
  folder picker (cancel once without changing the registry, then open a
  disposable folder) and drag real OS files/folders onto supported drop targets.
- [ ] **J01 / J03 · Native menus & shortcuts** — Spot-check native menus and
  platform shortcuts (`Cmd/Ctrl+P` Quick Open, `Cmd/Ctrl+Shift+P` Command
  Palette, Settings, multi-window close, and Quit). Confirm **View** exposes no
  Reload or Force Reload bypass, and **Help → Report an Issue** opens the
  GitHub issue tracker directly.
- [ ] **J04 · Signed PDF/OCR component download & offline reuse** — With a
  fresh component cache, prepare a PDF and image in the installed release.
  Confirm the published release component downloads automatically, waiting
  preparation resumes, and macOS accepts the signed/notarized extractor binary.
  Interrupt one initial download to verify contextual Retry recovery, then
  restart offline after installation and prepare another fixture from cache.
- [ ] **J03 / J04 · Packaged native media & format playback** — Open real PDF,
  DOCX, image, and audio fixtures in the packaged app; confirm production
  rendering and that audio play/pause/seeking produces sound and keeps control
  state.
- [ ] **J06 · OS notifications, permission settings & tray/Dock badges** —
  Configure **Settings → Notifications** across its three modes
  (**Off**, **Only when needed**, **All**) and verify persistence across
  relaunch:
  - Background the app while an agent awaits approval/input or finishes/fails a
    turn; click the native notification physically and confirm the owning
    window/chat focuses without approving anything. Foreground requests stay
    quiet; resolved/stopped/closed requests revoke stale clicks.
  - Decline or disable OS notifications, use **Settings → Notifications** to
    open OS notification settings (or verify manual instructions on unsupported
    Linux desktops), re-enable, and confirm a new background event notifies.
  - Check the menu-bar/tray with multiple windows: only active work appears
    under **Running**, selecting a session focuses its window without approving,
    tray state still works when notifications are **Off**, and Dock/taskbar
    attention badges clear on resolution, focus, opt-out, or quit. Check macOS
    template icons (light/dark/Retina), Windows Start Menu/tray/taskbar, and
    Linux desktop environment (record the DE).
- [ ] **J06 · Packaged voice capture & OS microphone permission** — Trigger the
  on-demand offline dictation model download from the composer microphone or
  **Settings → General → Voice typing**, grant OS microphone permission, and
  confirm one short recording transcribes locally and unloads cleanly.

If a check fails, keep the candidate unpublished or stop the rollout, attach
sanitized evidence, and file the smallest reproducible issue. Re-run the failed
item and any adjacent native boundary after a replacement package is built.
