import { describe, expect, it } from 'vitest';
import { elideMiddle, graphemes, splitForEllipsis } from '../elideMiddle';

describe('elideMiddle', () => {
  it('keeps a name that fits', () => {
    expect(elideMiddle('Downstream Sump Passage A', 30)).toBe('Downstream Sump Passage A');
  });

  it('elides the middle so names differing at the end stay apart', () => {
    const a = elideMiddle('Downstream Sump Passage Number One Alpha', 20);
    const b = elideMiddle('Downstream Sump Passage Number One Bravo', 20);
    expect(a).not.toBe(b);
    expect(graphemes(a).length).toBeLessThanOrEqual(20);
    expect(a.startsWith('Downstream')).toBe(true);
    expect(a.endsWith('Alpha')).toBe(true);
    expect(a).toContain('…');
  });

  it('never cuts a grapheme cluster', () => {
    const out = elideMiddle('Cueva 👩‍👩‍👧 Sistema 👩‍👩‍👧 Final', 10);
    expect(graphemes(out).length).toBeLessThanOrEqual(10);
    expect(out).not.toMatch(/\uFFFD/);
  });
});

describe('splitForEllipsis', () => {
  it('keeps the end of a long name apart, and nothing of a short one', () => {
    expect(splitForEllipsis('Downstream Sump Passage B')).toEqual({ head: 'Downstream Sump Passa', tail: 'ge B' });
    expect(splitForEllipsis('Main Line')).toEqual({ head: 'Main Line', tail: '' });
  });

  it('never cuts a grapheme cluster', () => {
    const name = 'Long passage to the 👩‍👩‍👧';
    const { head, tail } = splitForEllipsis(name);
    expect(head + tail).toBe(name);
    expect(graphemes(tail)).toHaveLength(4);
  });
});
