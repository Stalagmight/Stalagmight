/**
 * Hand the keyboard back after a control that removes itself (a chip, Reapply,
 * Back to survey order) or after the grid under the focus went away: to the
 * grid, or to the first action of the message shown instead of it. Only when
 * nothing else has the focus.
 */
export function keepKeyboardInData(): void {
  requestAnimationFrame(() => {
    const focused = document.activeElement;
    if (focused && focused !== document.body) return;
    const root = document.querySelector('[data-testid="data-workspace"]');
    const target =
      root?.querySelector<HTMLElement>('[role="grid"]') ?? root?.querySelector<HTMLElement>('[data-testid="data-empty"] button');
    target?.focus({ preventScroll: true });
  });
}
