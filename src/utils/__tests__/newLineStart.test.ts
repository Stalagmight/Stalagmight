import { describe, expect, it } from 'vitest';
import { makeData } from '../../components/DataWorkspace/model/__tests__/fixtures';
import { compareStartDepth, unjoinedStart } from '../newLineStart';

describe('compareStartDepth', () => {
  it('agrees at the precision the depths are shown with', () => {
    expect(compareStartDepth(11.04, 11, 1)).toBe('same');
    expect(compareStartDepth(11.04, 11, 2)).toBe('close');
  });

  it('asks to check past the backend spread, half a metre', () => {
    expect(compareStartDepth(11, 11.5, 1)).toBe('close');
    expect(compareStartDepth(11, 11.6, 1)).toBe('apart');
    expect(compareStartDepth(12.2, 11, 1)).toBe('apart');
  });
});

describe('unjoinedStart', () => {
  /** One line from (0, 0) to (30, 0). */
  const survey = () => {
    const data = makeData([{ id: 1, name: 'Main', shots: [{ length: 30 }] }]);
    data.stationCoords.set([0, 0, 5, 30, 0, 5]);
    return data;
  };
  const toShot = (p: { x: number; y: number }) => Math.hypot(p.x - Math.min(30, Math.max(0, p.x)), p.y);

  it('is the map center for the first line, to the centimetre', () => {
    expect(unjoinedStart({ x: 1.23456, y: -0.0001 }, null)).toEqual({ x: 1.23, y: 0 });
    expect(Object.is(unjoinedStart({ x: 0, y: -0.0001 }, null).y, 0)).toBe(true);
  });

  it('is the map center while that is clear of the survey', () => {
    expect(unjoinedStart({ x: 10, y: 40 }, survey())).toEqual({ x: 10, y: 40 });
  });

  it.each([{ x: 0, y: 0 }, { x: 15, y: 0 }, { x: 31, y: 2 }])(
    'steps aside from a station or a shot at %o, so it never looks joined',
    (center) => {
      const at = unjoinedStart(center, survey());
      expect(toShot(at)).toBeGreaterThanOrEqual(5);
      expect(Math.hypot(at.x - center.x, at.y - center.y)).toBeLessThanOrEqual(20.01);
    },
  );
});
