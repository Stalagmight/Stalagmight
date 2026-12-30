import { describe, it, expect } from 'vitest';
import { humanizeSpeleoError } from '../speleoError';

describe('humanizeSpeleoError punctuation (#671)', () => {
  it('strips a trailing period from contextPrefix so prefix + detail never contains ".:"', () => {
    const result = humanizeSpeleoError(
      { message: 'this copy holds changes that have not been uploaded.' },
      'Could not start editing. This project is open read-only.',
    );
    expect(result).toBe(
      'Could not start editing. This project is open read-only: this copy holds changes that have not been uploaded',
    );
    expect(result).not.toContain('.:');
  });

  it('preserves contextPrefix without a trailing period', () => {
    const result = humanizeSpeleoError(
      new Error('Permission denied.'),
      'Unable to open the project',
    );
    expect(result).toBe('Unable to open the project: Permission denied');
  });
});
