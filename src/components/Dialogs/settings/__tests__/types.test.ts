import { describe, it, expect } from 'vitest';
import { isFieldChanged } from '../types';

// ---------------------------------------------------------------------------
// isFieldChanged
// ---------------------------------------------------------------------------

describe('isFieldChanged', () => {
  it('returns false for empty changedFields set', () => {
    expect(isFieldChanged(new Set(), 'general.auto_save')).toBe(false);
  });

  it('returns true when path is in changedFields', () => {
    const changed = new Set(['general.auto_save', 'units.length']);
    expect(isFieldChanged(changed, 'general.auto_save')).toBe(true);
  });

  it('returns false when path is not in changedFields', () => {
    const changed = new Set(['general.auto_save']);
    expect(isFieldChanged(changed, 'units.length')).toBe(false);
  });

  it('returns true when any of multiple paths matches', () => {
    const changed = new Set(['units.length']);
    expect(isFieldChanged(changed, 'general.auto_save', 'units.length')).toBe(true);
  });

  it('returns false when none of multiple paths match', () => {
    const changed = new Set(['general.auto_save']);
    expect(isFieldChanged(changed, 'units.length', 'units.depth')).toBe(false);
  });

  it('handles exact string matching (no prefix matching)', () => {
    const changed = new Set(['general.auto_save']);
    expect(isFieldChanged(changed, 'general.auto')).toBe(false);
    expect(isFieldChanged(changed, 'general.auto_save_interval')).toBe(false);
  });
});
