/** The outline of a chip or icon that holds a find match, or the current one. */
export const matchClass = (on: boolean, current: boolean): string =>
  on ? (current ? ' dw-match-outline dw-match-outline-current' : ' dw-match-outline') : '';
