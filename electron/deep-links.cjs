/**
 * Deep-link and custom-protocol return handler (`stashbase://`) for Electron.
 *
 * Keeps OAuth return acknowledgements, billing return focus, protocol
 * registration, and second-instance argv dispatch cohesive and testable
 * outside `electron/main.cjs`.
 */

const {
  classifyProtocolLaunch,
  isBillingReturnUrl,
  isOAuthReturnUrl,
  isStashBaseProtocolUrl,
} = require('./multi-window.cjs');

/**
 * @param {{
 *   app: {
 *     isPackaged: boolean;
 *     whenReady(): Promise<void>;
 *     focus(options?: { steal?: boolean }): void;
 *     setAsDefaultProtocolClient(protocol: string): boolean;
 *   };
 *   platform?: string;
 *   windowsStore?: boolean;
 *   oauthReturnToken: string;
 *   getPort(): number | null;
 *   requestJson: (port: number | null, path: string, timeoutMs: number, options?: object) => Promise<{
 *     reachable?: boolean;
 *     statusCode?: number;
 *     body?: Record<string, unknown>;
 *   }>;
 *   windowRegistry: { windowForId(id: string): unknown };
 *   isLiveMainWindow(win: unknown): boolean;
 *   focusWindow(win: unknown): boolean;
 *   focusLastMainWindow(): boolean;
 *   setLastMainWindow(win: unknown): void;
 *   ensureInitialWindow(): Promise<unknown>;
 *   warn?: (message: string) => void;
 * }} deps
 */
function createDeepLinkController(deps) {
  const platform = deps.platform ?? process.platform;
  const windowsStore = deps.windowsStore ?? Boolean(process.windowsStore);
  const warn = deps.warn ?? ((message) => console.warn(message));

  function focusOAuthReturn() {
    return deps.app.whenReady().then(async () => {
      const acknowledged = await deps.requestJson(deps.getPort(), '/api/account/oauth/app-return', 1000, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-stashbase-oauth-return-token': deps.oauthReturnToken,
        },
      });
      if (!acknowledged.reachable || acknowledged.statusCode !== 200) {
        warn('[electron] could not acknowledge OAuth return to the callback page');
      }
      if (platform === 'darwin') deps.app.focus({ steal: true });
      const targetId = typeof acknowledged.body?.windowId === 'string'
        ? acknowledged.body.windowId
        : null;
      const target = targetId ? deps.windowRegistry.windowForId(targetId) : null;
      if (deps.isLiveMainWindow(target) && deps.focusWindow(target)) {
        deps.setLastMainWindow(target);
        return;
      }
      if (!deps.focusLastMainWindow()) {
        await deps.ensureInitialWindow();
        deps.focusLastMainWindow();
      }
    });
  }

  // This data-free link only focuses the app. The hosted status API owns rights.
  function focusBillingReturn() {
    return deps.app.whenReady().then(async () => {
      if (platform === 'darwin') deps.app.focus({ steal: true });
      if (!deps.focusLastMainWindow()) {
        await deps.ensureInitialWindow();
        deps.focusLastMainWindow();
      }
    });
  }

  function registerProtocol() {
    // macOS/Linux cannot route a URL to `electron <project>`: launch arguments
    // are a Windows-only registration option. Never replace an installed app's
    // handler with generic Electron from a source checkout.
    if (!deps.app.isPackaged || windowsStore) return;
    const registered = deps.app.setAsDefaultProtocolClient('stashbase');
    if (!registered) warn('[electron] could not register the stashbase:// return protocol');
  }

  function handleOpenUrl(event, url) {
    if (isStashBaseProtocolUrl(url)) event.preventDefault();
    if (isBillingReturnUrl(url)) {
      void focusBillingReturn();
    } else if (isOAuthReturnUrl(url)) {
      void focusOAuthReturn();
    }
  }

  function handleSecondInstance(argv) {
    const protocolLaunch = classifyProtocolLaunch(argv);
    if (protocolLaunch === 'billing-return') {
      void focusBillingReturn();
      return;
    }
    if (protocolLaunch === 'oauth-return') {
      void focusOAuthReturn();
      return;
    }
    // A malformed or unsupported stashbase: URL must not fall through to the
    // ordinary second-launch focus/create behavior.
    if (protocolLaunch === 'inert') return;
    if (!deps.focusLastMainWindow()) {
      void deps.ensureInitialWindow().then(() => { deps.focusLastMainWindow(); });
    }
  }

  function handleInitialProtocolLaunch(protocolLaunch) {
    if (protocolLaunch === 'oauth-return') void focusOAuthReturn();
    if (protocolLaunch === 'billing-return') void focusBillingReturn();
  }

  return {
    registerProtocol,
    focusOAuthReturn,
    focusBillingReturn,
    handleOpenUrl,
    handleSecondInstance,
    handleInitialProtocolLaunch,
  };
}

module.exports = { createDeepLinkController };
