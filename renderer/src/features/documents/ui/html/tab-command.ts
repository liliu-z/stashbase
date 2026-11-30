/** Forward only tab navigation from the focused, visible preview. The normal
 * Documents command handler retains ownership of scope and tab transitions. */
export function forwardHtmlTabCommand(
  frame: HTMLIFrameElement | null,
  message: Record<string, unknown>,
): boolean {
  if (
    message.type !== 'stashbase-tab-command' ||
    (message.step !== 1 && message.step !== -1) ||
    !frame ||
    frame.ownerDocument.activeElement !== frame ||
    frame.closest('[inert]')
  ) {
    return false;
  }
  frame.dispatchEvent(
    new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      key: 'Tab',
      shiftKey: message.step === -1,
    }),
  );
  return true;
}
