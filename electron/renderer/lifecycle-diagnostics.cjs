/** Main owns these observations so a dead renderer need not report its own exit.
 * Only ephemeral identities and OS exit facts cross into the consent-owned spool. */
function isExpectedShutdownExit(details, isQuitting) {
  if (details.reason === 'clean-exit') return true;
  if (!isQuitting) return false;
  if (details.reason === 'killed') return true;
  // POSIX SIGTERM teardown (15, or 128 + 15) during app shutdown is expected.
  if (details.reason === 'abnormal-exit' && (details.exitCode === 15 || details.exitCode === 143)) return true;
  return false;
}
function attachWindowDiagnostics(win, { windowId, appSessionId, hostInstanceId, record, quitting = () => false }) {
  let pid;
  const webContentsId = win.webContents.id;
  const context = (stage, reason) => ({
    process: 'renderer', window_id: windowId, app_session_id: appSessionId,
    ...(hostInstanceId() ? { host_instance_id: hostInstanceId() } : {}),
    web_contents_id: webContentsId, ...(pid ? { pid } : {}), stage, reason,
  });
  win.webContents.on('did-finish-load', () => {
    pid = win.webContents.getOSProcessId() || undefined;
    record({ message: 'Renderer loaded' }, 'window-lifecycle', context('loaded', 'navigation'), 'info');
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    const expected = isExpectedShutdownExit(details, Boolean(quitting()));
    record({ message: `Renderer exited: ${details.reason}`, exitCode: details.exitCode },
      'window-lifecycle', context('exit', details.reason), expected ? 'info' : 'error');
  });
  win.on('closed', () => {
    record({ message: 'Window closed' }, 'window-lifecycle', context('closed', quitting() ? 'app_shutdown' : 'window_closed'), 'info');
  });
}
function attachChildProcessDiagnostics(app, { appSessionId, hostInstanceId, record, quitting = () => false }) {
  app.on('child-process-gone', (_event, details) => {
    // The network service owns every renderer's loopback socket. Its exit can
    // drop all chats while both the renderer and the host remain alive. Only
    // recognize Chromium's fixed identifier; never collect utility names.
    const network = details.type === 'Utility' && details.serviceName === 'network.mojom.NetworkService';
    const isQuitting = Boolean(quitting());
    const expected = isExpectedShutdownExit(details, isQuitting);
    if (expected && (!network || isQuitting)) return;
    record({ message: `Child process exited: ${details.reason}`, exitCode: details.exitCode },
      'native', { process: network ? 'network-service' : details.type, stage: 'exit', reason: details.reason, app_session_id: appSessionId,
        ...(hostInstanceId() ? { host_instance_id: hostInstanceId() } : {}) }, expected ? 'info' : 'error');
  });
}
function attachPowerDiagnostics(powerMonitor, { appSessionId, hostInstanceId, record }) {
  for (const stage of ['suspend', 'resume']) {
    powerMonitor.on(stage, () => {
      const host = hostInstanceId();
      record({ message: stage === 'suspend' ? 'System suspended' : 'System resumed' }, 'power-lifecycle', {
        process: 'electron-main', app_session_id: appSessionId,
        ...(host ? { host_instance_id: host } : {}), stage,
      }, 'info');
    });
  }
}
module.exports = { attachWindowDiagnostics, attachChildProcessDiagnostics, attachPowerDiagnostics };
