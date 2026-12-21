import { describe, it, expect } from 'vitest';
import {
  EDIT_DISABLED,
  EDIT_REVERIFY_DIVERGED,
  READ_ONLY_FILE,
  isEditDisabledError,
  isEditRefusalError,
  isReverifyDivergedError,
} from '../editErrors';

describe('isEditDisabledError', () => {
  it('matches a prefixed read-only edit-gate rejection', () => {
    expect(
      isEditDisabledError(`${EDIT_DISABLED}: Move station is disabled: this SpeleoDB project is open read-only.`)
    ).toBe(true);
  });

  it('is false for unrelated errors, null, and undefined', () => {
    expect(isEditDisabledError('Some other failure')).toBe(false);
    expect(isEditDisabledError('')).toBe(false);
    expect(isEditDisabledError(null)).toBe(false);
    expect(isEditDisabledError(undefined)).toBe(false);
  });

  it('only matches at the start of the string (mirrors the backend prefix)', () => {
    expect(isEditDisabledError(`prefix ${EDIT_DISABLED}`)).toBe(false);
  });
});

describe('isReverifyDivergedError', () => {
  it('matches a prefixed #202 re-verify divergence rejection', () => {
    expect(
      isReverifyDivergedError(
        `${EDIT_REVERIFY_DIVERGED}: the SpeleoDB lock or server version changed - reconcile before editing.`,
      ),
    ).toBe(true);
  });

  it('is distinct from the plain read-only gate and unrelated errors', () => {
    // A plain read-only rejection must NOT read as a divergence (different routing).
    expect(isReverifyDivergedError(`${EDIT_DISABLED}: Move station is disabled.`)).toBe(false);
    expect(isReverifyDivergedError('Some other failure')).toBe(false);
    expect(isReverifyDivergedError(null)).toBe(false);
    expect(isReverifyDivergedError(undefined)).toBe(false);
  });
});

describe('isEditRefusalError', () => {
  it('matches all store-handled read-only and lock-loss refusals', () => {
    expect(isEditRefusalError(`${EDIT_DISABLED}: read-only`)).toBe(true);
    expect(isEditRefusalError(`${READ_ONLY_FILE}: newer file`)).toBe(true);
    expect(isEditRefusalError(`${EDIT_REVERIFY_DIVERGED}: lock lost`)).toBe(true);
  });

  it('is false for non-refusal errors, empty string, null, and undefined', () => {
    expect(isEditRefusalError('Validation failed')).toBe(false);
    expect(isEditRefusalError('')).toBe(false);
    expect(isEditRefusalError(null)).toBe(false);
    expect(isEditRefusalError(undefined)).toBe(false);
  });
});
