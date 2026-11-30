/** Forward only tab navigation from the focused, visible preview. The normal
 * Documents command handler retains ownership of scope and tab transitions. */
export function forwardHtmlTabCommand(
  frame: HTMLIFrameElement | null,
  message: Record<string, unknown>,
): boolean {
  const step = message.step === 1 || message.step === -1 ? message.step : null;
  const number =
    typeof message.number === 'number' &&
    Number.isInteger(message.number) &&
    message.number >= 1 &&
    message.number <= 9
      ? message.number
      : null;
  if (
    message.type !== 'stashbase-tab-command' ||
    (step === null) === (number === null) ||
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
      key: number === null ? 'Tab' : String(number),
      shiftKey: step === -1,
    }),
  );
  return true;
}
