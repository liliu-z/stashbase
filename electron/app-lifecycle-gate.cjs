'use strict';

/**
 * Single desktop application lifecycle gate shared across window creation,
 * open-project persistence, scheduled-task gating, and host-exit diagnostics.
 *
 * Replaces scattered top-level flags (`quitRequested`, `quitting`, and
 * `desktopUpdateWindows.isActive()`) so every Electron main subsystem consults
 * one consistent phase authority.
 */
function createAppLifecycleGate({ isUpdateActive = () => false } = {}) {
  let quitRequested = false;
  let quitting = false;

  const isUpdating = () => Boolean(isUpdateActive());
  const isClosing = () => quitRequested || quitting;

  function scheduledDispatchBlockReason() {
    if (isClosing()) return 'StashBase is closing.';
    if (isUpdating()) return 'StashBase is installing an update.';
    return null;
  }

  return {
    requestQuit() {
      quitRequested = true;
    },
    clearQuitRequest() {
      quitRequested = false;
    },
    beginQuitting() {
      if (quitting) return false;
      quitting = true;
      return true;
    },
    isQuitRequested: () => quitRequested,
    isQuitting: () => quitting,
    isClosing,
    isUpdating,
    canCreateWindow: () => !isUpdating(),
    canRememberOpenProjects: () => !quitRequested && !isUpdating(),
    isUnexpectedServerExit: () => !quitRequested,
    scheduledDispatchBlockReason,
    isSchedulerPaused: () => scheduledDispatchBlockReason() !== null,
  };
}

module.exports = { createAppLifecycleGate };
