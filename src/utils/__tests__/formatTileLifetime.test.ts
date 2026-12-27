import { describe, it, expect } from 'vitest';
import { formatTileLifetime } from '../formatTileLifetime';

describe('formatTileLifetime', () => {
  it('writes a lifetime in its largest whole unit', () => {
    expect(formatTileLifetime(7_776_000)).toBe('90 days');
    expect(formatTileLifetime(86_400)).toBe('1 day');
    expect(formatTileLifetime(6 * 3_600)).toBe('6 hours');
    expect(formatTileLifetime(600)).toBe('10 minutes');
  });

  it('rounds down, so it never claims a tile stays longer than it does', () => {
    expect(formatTileLifetime(36 * 3_600)).toBe('1 day');
    expect(formatTileLifetime(86_399)).toBe('23 hours');
    expect(formatTileLifetime(5)).toBe('1 minute');
  });
});
