/**
 * Shorten a long line name in its middle, so two names that differ only at the
 * end stay apart ("Downstream Su…Passage B"). Lengths count user-perceived
 * characters, so an accented letter or an emoji is never cut in half.
 */
type Segmenter = { segment(input: string): Iterable<{ segment: string }> };
let segmenter: Segmenter | null | undefined;

/** Split into grapheme clusters (code points where Intl.Segmenter is missing). */
export function graphemes(text: string): string[] {
  if (segmenter === undefined) {
    const Ctor = (Intl as unknown as { Segmenter?: new (l?: string, o?: { granularity: string }) => Segmenter })
      .Segmenter;
    segmenter = Ctor ? new Ctor(undefined, { granularity: 'grapheme' }) : null;
  }
  if (!segmenter) return Array.from(text);
  return Array.from(segmenter.segment(text), (s) => s.segment);
}

/**
 * `name` cut in two for a place whose width only the layout knows: the head
 * shrinks to an ellipsis, the tail keeps its room (`Downstream Su…ge A`). A
 * name short enough to be told apart by its start has no tail.
 */
export function splitForEllipsis(name: string): { head: string; tail: string } {
  const g = graphemes(name);
  if (g.length <= SPLIT_MIN) return { head: name, tail: '' };
  return { head: g.slice(0, -TAIL).join(''), tail: g.slice(-TAIL).join('') };
}
const SPLIT_MIN = 14;
const TAIL = 4;

/** `name` in at most `max` graphemes; unchanged when it fits. */
export function elideMiddle(name: string, max: number): string {
  const g = graphemes(name);
  if (g.length <= max) return name;
  const budget = Math.max(1, max - 1);
  const prefix = Math.ceil(budget / 2);
  const suffix = budget - prefix;
  const tail = suffix > 0 ? g.slice(g.length - suffix).join('').trimStart() : '';
  return `${g.slice(0, prefix).join('').trimEnd()}…${tail}`;
}
