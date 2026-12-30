/** The key went to a field the user is typing in: a plain or Alt shortcut must not take it. */
export function isTypingTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    (target instanceof HTMLElement && target.isContentEditable)
  );
}

const NOT_TEXT = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file']);

/** The key would go into the target as text. A checkbox or a radio is a field, but takes none. */
export function takesText(target: EventTarget | null): boolean {
  return isTypingTarget(target) && !(target instanceof HTMLInputElement && NOT_TEXT.has(target.type));
}
