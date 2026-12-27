import { describe, it, expect } from 'vitest';
import { getDeleteShotDialog, getDeleteShotsDialog, rangeDeleteCase } from '../contextMenuHelpers';

describe('getDeleteShotDialog', () => {
  it('asks about the line when the shot is its only one', () => {
    expect(getDeleteShotDialog(1, 10, 1)).toEqual({
      dialog: 'confirm-delete',
      data: { type: 'last-shot', lineId: 1, shotId: 10 },
    });
  });

  it('opens Delete Shot for any other shot, which works out the choice from its place', () => {
    for (const total of [2, 5]) {
      expect(getDeleteShotDialog(1, 10, total)).toEqual({ dialog: 'delete-shot-choice', data: { lineId: 1, shotId: 10 } });
    }
  });
});

describe('getDeleteShotsDialog', () => {
  it('deletes the line when every shot is selected', () => {
    expect(getDeleteShotsDialog(1, 10, 13, 4, 4)).toEqual({ dialog: 'confirm-delete', data: { type: 'line', lineId: 1 } });
  });

  it('opens Delete Shots for part of the line', () => {
    expect(getDeleteShotsDialog(1, 10, 12, 3, 4)).toEqual({
      dialog: 'bulk-delete',
      data: { lineId: 1, startShotId: 10, endShotId: 12 },
    });
  });
});

describe('rangeDeleteCase', () => {
  it.each([
    [0, 4, 5, 'whole'],
    [0, 0, 1, 'whole'],
    [0, 2, 5, 'prefix'],
    [3, 4, 5, 'suffix'],
    [1, 3, 5, 'interior'],
    [2, 2, 5, 'interior'],
  ])('shots %d..%d of %d are %s', (first, last, total, kind) => {
    expect(rangeDeleteCase(first, last, total)).toBe(kind);
  });
});
