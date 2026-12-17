# Account and Settings

## Scope and Access

Settings, first-send access, and external-client setup share configuration and
recovery rules. Local browsing, editing, preview, and keyword search require no
account.

| Capability | Access source |
|---|---|
| StashBase Agent | StashBase account with free or subscribed agent credits |
| Codex / Claude / Antigravity | The native runtime's own installation and authentication |
| External HTTP MCP | Current Settings token; separate opt-in for Docker access |

Selecting an agent is not login or install consent. Credentials live only in
Settings—never in project files, environment variables, renderer storage, or
agent history. Lost authentication refreshes host-owned account state (clearing
credentials only on confirmed invalidation, never on network errors) and never
replays billing actions or prompts automatically.

## Settings Organization

Settings has seven sections (**Account**, **Appearance**, **Editor**,
**Agents**, **Notifications**, **General**, **Advanced**); unavailable platform
capabilities stay named and disabled.

- **Account:** signed-in identity, primary email and Google linking/unlinking,
  credits and subscription management, invitations/rewards, and sign-out—always
  available independently of agent runtime readiness.
- **Appearance:** user-wide theme mode (system/light/dark), independent light
  and dark palette presets (all meeting WCAG AA text contrast and applied to
  native chrome from first paint), interface size, and reduce motion. Custom
  CSS, custom colors, and per-project themes are out of scope.
- **Editor:** document font (built-in Serif/Sans or validated local system font;
  font list stays local), code font, reading text size, line spacing/width, page
  texture (shared with the document Appearance menu), spellcheck language, focus
  mode, typewriter scrolling, and grapheme-based word/character count.
- **Notifications:** user-wide desktop policy (**Off**, **Only when needed**
  default for approvals/questions/failures, **All** adding finished chats), plus
  system notification settings handoff (never equating API support with OS
  permission). The system tray exposes **Open StashBase**, live **Running**
  sessions (independent of notification opt-out), and **Quit**, with OS
  Dock/taskbar badges for background attention.
- **Agents:** global default permission mode (**Auto** / **Turbo** for new
  projects; scheduled tasks run unattended in **Turbo** mode) plus install,
  sign-in, and update controls for StashBase Agent, Codex, Claude, and
  Antigravity:
  - Install/update uses each provider's official native installer/updater
    (never uninstalling user CLIs; broken leftover launchers repair through the
    official installer on explicit Connect; startup discovery never installs).
  - Already signed-in runtimes skip opening a browser; active sign-ins offer
    **Cancel**, surface the browser-callback sign-in page with **Open sign-in
    page** and **Copy link** (from stdout for Codex, stdout/ACP logs for
    Antigravity, and the `BROWSER` launcher handoff for Claude), and reveal a
    delayed terminal fallback command (`claude auth login`, `codex login`,
    `agy login`) with **Copy command** while polling detects external sign-in
    automatically.
  - Antigravity uses ACP browser auth (default personal Google flow or
    configured Gemini Enterprise); background checks never rewrite native
    settings on `modelProvider` API-key conflicts, while explicit user recovery
    (**Switch to Google sign-in**) atomically removes `"modelProvider"` from
    `~/.gemini/antigravity-cli/settings.json` and starts Google sign-in.
  - Expired/refused auth persists until an explicit successful sign-in clears it;
    provider-refused accounts explain the refusal with a recheck action.
- **General:** software updates, usage statistics/privacy opt-out, and offline
  **Voice typing** model management. Launch detects an existing local speech
  model without auto-downloading; when absent, either the composer microphone or
  General settings starts on-demand download with progress, Stop/Resume, and
  Retry, reusing verified models across app updates ([Voice Typing](agent-sessions.md#voice-typing)).
- **Advanced:** external MCP configuration (HTTP credentials revealed only when
  selected; Docker access opt-in; port changes require Docker off).

PDF/OCR setup is automatic on demand; bug reporting lives under **Help**;
development simulators use a separate dev-only entry.

## Shared State and Recovery

- **Scope & durability:** project agent preferences follow the project (falling
  back to per-agent user-wide defaults); account, appearance, notifications, and
  telemetry are user-wide across windows. Failed reads never become empty
  config; failed writes preserve unrelated settings; later mutations supersede
  pending checks.
- **Shared browser sign-in:** one wait state serves all surfaces in a window and
  survives closing Settings. Stopping the local wait does not revoke browser
  auth; new attempts or sign-out retire older continuations across windows.
  Desktop auth, credits, and telemetry follow OS proxy/PAC settings via the
  private native relay without falling back to direct fetch or leaking secrets.
- **Cold-launch sign-in modal & email/Google methods:** signed-out cold launches
  open a centered sign-in modal (**Welcome to StashBase**, Google primary with
  expandable six-digit in-app email code through Better Auth, and a subtle
  **Continue without signing in** skip) once per host lifetime across windows.
  Skipping, closing, signing in, or signing out keeps the rest of that app run
  quiet; the next signed-out cold launch prompts again. Sidebar, Welcome
  titlebar, and Settings keep **Sign in** reachable. Desktop sessions stay
  independent of website sessions. Connecting/disconnecting Google or verifying
  an email requires a fresh mailbox code in a separate modal; Google identities
  already owned by another account cannot be linked (no auto-merge). Packaged
  apps return via `stashbase://`; source runs stay on the browser result page
  without stealing the installed app's protocol handler.
- **Browser sign-in results:** Google sign-in and the return to the app use a
  consistent card that shows the current step and destination. Only the app
  can confirm desktop sign-in. If a packaged app does not open automatically,
  the result page offers **Open StashBase**. Google connection results identify
  the account action separately from signing in.
- **Credits & reservations:** sidebar, Welcome titlebar, and Settings share one
  credit snapshot refreshed on menu open, focus, turn completion, and bounded
  polling. Temporary holds for active/unsettled calls are excluded from the
  available percentage and noted separately; unconfirmed fees refund
  automatically after five minutes of uncertainty. The account menu, Agent settings
  and chat switch offer display positive balances below one percent as `<1%`.
  An exhausted balance displays as `0%`.
- **External MCP:** rotating the token invalidates the old one; disabling Docker
  access closes active connections promptly without affecting local work.

## Other Settings Decisions

- **Application updates:** direct builds check automatically (15-minute cadence
  with 5-minute foreground/wake throttle, plus manual Check at any time),
  download in the background, and announce **Restart to update** only when
  ready—never auto-relaunching. If a check fails before an update is found,
  Settings offers **Retry** and automatic checks continue on schedule. The
  sidebar only shows that failure to a reader who retried there. Download
  and installation failures still appear in the sidebar.
  Background checks over a ready download stay
  quiet so the offer stays clickable (clicking joins the in-flight check rather
  than dropping the request), while an action triggered from the notice keeps
  checking/download/install progress visible in place. Restart rechecks for a
  newer release (offering **Install downloaded version** if the check fails),
  settles open document/voice saves, and awaits prior server shutdown before
  relaunch. Microsoft Store builds receive updates through the Store only,
  checking the Store version feed without downloading outside the Store.
- **Usage statistics & diagnostics:** default-on under one opt-out switch (with
  `STASHBASE_TELEMETRY_DISABLED=1` and test-runner suppression). Uses random
  installation IDs (linked on sign-in, retired on sign-out/switch; never
  collecting hardware IDs, prompts, document content, or credentials). Bounded
  offline delivery follows OS proxy settings and erases queued data on opt-out.
  See [Usage statistics](../../docs/usage-statistics.md).
- **Bug reporting:** retired as an in-app window (`J09`); **Help -> Report an
  Issue** opens the GitHub issue tracker directly.

## StashBase Agent Subscriptions

- Signed-out cold launches present the dismissible sign-in modal for free
  monthly StashBase Agent credits. Plus and Pro add hosted StashBase Agent
  capacity; local editing, search, and external agents remain independent.
- **Billing flows:** **Subscribe** opens Stripe Checkout and **Manage** opens
  the Stripe Customer Portal in the system browser using verified Stripe URLs
  without embedding desktop tokens. Opening billing never sends a draft.
  Settings polls for updated rights after Checkout/Portal return (browser return
  alone never grants rights); failed billing never discards local work.
- **Plans & changes:** Stripe owns prices/promotions; the hosted API owns
  entitlements, trials, prorated upgrades, end-of-period downgrades,
  cancellations, and monthly credit grants. Free credits reset on a monthly
  window with no rollover; paid allowances replace the free ceiling. Customer
  copy states credit usage as percentages/allowances, not raw dollar balances.

### Invitations and rewards

- Eligible accounts can share an invitation link/code, and recipients can check
  and bind an invitation before Checkout (invitation rewards do not combine with
  promotion codes or automatic trials unless chosen).
- Reward grants and activity display current balances, statuses, and expiry
  dates. Bonus credits are shown separately from the monthly base credit
  percentage and can fund StashBase Agent replies when base credits are empty.

## Related Journeys

[J01](../journeys/README.md#j01-complete-onboarding-and-reach-first-value),
[J06](../journeys/README.md#j06-start-and-continue-an-agent-chat),
[J08](../journeys/README.md#j08-connect-an-external-agent-through-mcp),
[J09](../journeys/README.md#j09-prepare-and-hand-off-a-bug-report).

[Chat](../journeys/chat.md) owns first-send interaction. Implementation:
[credentials](../../code-review/architecture.md#credentials-and-external-access),
[updates](../../code-review/architecture.md#native-lifecycle-and-updates), and
[reporting](../../code-review/architecture.md#bug-report).
