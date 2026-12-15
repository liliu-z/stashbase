# Human release checklist

Start with the first-use checks below on every release. Test source onboarding
early if needed, then use actual assets for package and updater evidence as
soon as they are available. Report each stage separately.

The [AI writing run](../scripts/fixtures/manual-test/PLAYBOOK.md) uses an
existing connection. A human verifies the real first connection, login and
OS experience here. No need to repeat the writing exercise.

`Jxx` labels refer to the stable product flows in
[`design-docs/journeys/README.md`](../design-docs/journeys/README.md).

Record one result per package and platform.

- Tag and commit SHA:
- CI run URL (successful for the exact commit):
- Coordinated Release workflow URL:
- Package/asset name and source:
- Platform and OS version:
- Tester and date:
- Start/end time:
- Result per check: pass / fail / blocked / not applicable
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

## P0 · First use and real connections · every release

- [ ] **H1 · J01 · Clean install on each supported OS.** Use a clean OS
  user or VM with no inherited provider login. Install or unpack the release
  asset through the platform's normal path. Confirm one window appears and
  quits cleanly with no orphan process/port. On macOS, confirm Gatekeeper
  accepts the downloaded Developer ID-signed, notarized app without a security
  override; preserve the automated `codesign`, `spctl`, and stapler results
  with the release evidence.
- [ ] **H2 · J01 · Start without an account.** Choose **Continue without
  signing in**, open two disposable projects in turn, edit and search locally.
  No second login prompt just for opening the next project.
- [ ] **H3 · J01/J06 · Send before signing in.** In a new chat, select
  StashBase Agent and type a short request. Attach a small sample and cancel
  sign-in once. Verify text and attachment survive and nothing was sent.
  Remove the attachment, click **Send** again and complete real sign-in.
  Expect exactly one finished reply without another click. Reopen and
  verify the account and conversation return. Count this
  as the StashBase result below.
- [ ] **H4 · J01/J06 · Verify each supported Agent.** From an empty test
  project use Connect, install where required, finish real authorization and
  send one short request, e.g. “Give me one title for a Friday review.”
  Require visible output and a completed turn. Reopen to check login reuse.
  Distribute providers across testers. Record the OS and any pre-existing
  login separately. A Ready badge or a simulated provider cannot establish
  first use. Missing credentials or quota leave that row blocked.

| Agent | OS and runtime | Clean connect + first reply | Reopen | Evidence or blocker |
|---|---|---|---|---|
| StashBase Agent (H3) | | | | |
| Claude | | | | |
| Codex | | | | |
| Antigravity | | | | |

For source diagnosis use [Real Agent Onboarding](../CONTRIBUTING.md#real-agent-onboarding)
and its interactive launcher. A fresh dev profile can still reuse browser or
OS credentials. For changed connection flows also try the affected failure
(cancelled browser, broken CLI, expired login or network loss on a test device).
Recover without restarting the app or repeating a completed write.

- [ ] **H5 · J01 · Real N → N+1 upgrade.** Start from the previous published
  version N on the ordinary stable channel and update to candidate N+1. Leave a
  harmless unsaved edit open and run **Check for updates** in
  **Settings → General**. Confirm background download finishes without
  interrupting work until **Restart to update** appears in the sidebar. Click
  it once and confirm save-barrier handling, installation, relaunch, the N+1
  version, and exactly one running instance. Exercise macOS (installed DMG
  app), Windows (NSIS), and Linux (AppImage, plus deb when shipped, recording
  the expected administrator prompt). Record the observed N and N+1 versions
  plus installed asset names. With no update pending on N+1, go offline on a
  test device and let a scheduled check fail. Verify the sidebar stays quiet,
  then reconnect and use **Retry** in Settings without relaunching the app.
- [ ] **Windows Store channel.** On a Store-installed copy, verify the Store
  update path independently of NSIS. Launch from Start after updating, check
  the installed version and reopen a saved draft. Record the channel.
- [ ] **Desktop CLI discovery.** Launch from Finder, Start or the Linux app
  menu with the terminal closed. Check the configured Agent can reconnect
  when the shell adds paths that the desktop session does not inherit.

## Packaged & OS-integration checks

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
