import { describe, expect, it } from 'vitest';
import '../../i18n';
import { shotRowsDelete } from '../shotRowsDelete';

const labels = { shotAt: (_line: number, i: number) => `S${i} → S${i + 1}`, lineName: () => 'Main Line' };
const run = (indices: number[], { total = 6, frozen = [] as number[] } = {}) =>
  shotRowsDelete(
    {
      lineId: 1,
      total,
      shots: indices.map((shotIndex) => ({ shotId: 100 + shotIndex, shotIndex })),
      isFrozen: (i) => frozen.includes(i),
    },
    labels,
  );

describe('shotRowsDelete', () => {
  it('names one shot and opens its dialog', () => {
    expect(run([2])).toEqual({
      label: 'Delete shot S2 → S3...',
      request: { dialog: 'delete-shot-choice', data: { lineId: 1, shotId: 102 } },
    });
  });

  it('takes shots next to each other in any order, as a sorted table gives them', () => {
    expect(run([4, 2, 3])).toEqual({
      label: 'Delete 3 shots...',
      request: { dialog: 'bulk-delete', data: { lineId: 1, startShotId: 102, endShotId: 104 } },
    });
  });

  it('refuses shots with others between them instead of deleting those too', () => {
    expect(run([1, 3])).toEqual({ label: 'Delete 2 shots...', refusal: 'The line has other shots between these' });
  });

  it('refuses a locked shot, alone or in a run', () => {
    expect(run([2], { frozen: [2] })).toEqual({
      label: 'Delete shot S2 → S3...',
      refusal: 'Its geometry is locked: it is part of an adjusted network',
    });
    expect(run([1, 2], { frozen: [2] })).toMatchObject({ refusal: expect.stringContaining('The geometry of one is locked') });
  });

  it('is the line when every shot is selected, locked ones too', () => {
    expect(run([0, 1, 2], { total: 3, frozen: [1] })).toEqual({
      label: 'Delete line Main Line...',
      request: { dialog: 'confirm-delete', data: { type: 'line', lineId: 1 } },
    });
  });

  it('names the shot, not the line, when the line has only that one', () => {
    expect(run([0], { total: 1 })).toEqual({
      label: 'Delete shot S0 → S1...',
      request: { dialog: 'confirm-delete', data: { type: 'last-shot', lineId: 1, shotId: 100 } },
    });
  });
});
