/**
 * "The same change for the others" (#917). Forty unreadable cells are often one
 * habit: a unit typed after each number, a decimal comma, a dash for "not
 * measured". When the user corrects one cell of a paste preview, `habitOf`
 * names the change if it is one of those, and `applyHabit` makes it to another
 * cell's text. Nothing here is applied unasked: the preview offers it.
 *
 * Only ways of WRITING a value repeat. A corrected number says nothing about
 * the other cells: 0 changed to 3.2 must never offer 3.2 for every other zero,
 * so a text that reads as a number, and a dash replaced by a real reading, make
 * no offer.
 */

export type PasteHabit =
  /** Text around the number, and / or a decimal comma. */
  | { kind: 'number'; before: string; after: string; comma: boolean }
  /** The same words each time ("-", "n/a", "Jmp"). */
  | { kind: 'text'; from: string; to: string }
  /** The stored value was kept in place of a locked, an empty or a refused cell. */
  | { kind: 'keep'; what: 'locked' }
  | { kind: 'keep'; what: 'blank' }
  | { kind: 'keep'; what: 'text'; from: string };

const NUMBER = /[-+]?\d+(?:[.,]\d+)*/g;

/** The one number in a text, and what is written around it. */
function around(text: string): { before: string; number: string; after: string } | null {
  const found = [...text.matchAll(NUMBER)];
  const [only] = found;
  if (found.length !== 1 || !only) return null;
  return {
    before: text.slice(0, only.index).trim(),
    number: only[0],
    after: text.slice(only.index + only[0].length).trim(),
  };
}

const COMMA = /^([-+]?\d+),(\d+)$/;

/** The habit behind correcting `from` to `to`, or null. `numeric`: the column
 *  holds numbers. */
export function habitOf(from: string, to: string, numeric: boolean): PasteHabit | null {
  const was = from.trim();
  const now = to.trim();
  if (was === '' || was === now) return null;
  if (!numeric) return { kind: 'text', from: was, to: now };
  const parts = around(was);
  if (parts) {
    const { before, number, after } = parts;
    const comma = COMMA.test(number) && now === number.replace(',', '.');
    if (!comma && now !== number) return null;
    return before === '' && after === '' && !comma ? null : { kind: 'number', before, after, comma };
  }
  // Words where a number belongs: "none" or zero is a convention, any other
  // number is a reading of this one cell.
  return /\d/.test(was) || (now !== '' && Number(now) !== 0) ? null : { kind: 'text', from: was, to: now };
}

/** `text` with the habit's change made, or null when it is not written that way. */
export function applyHabit(habit: PasteHabit, text: string): string | null {
  const t = text.trim();
  if (habit.kind === 'text') return t === habit.from ? habit.to : null;
  if (habit.kind !== 'number') return null;
  const parts = around(t);
  if (!parts || parts.before !== habit.before || parts.after !== habit.after) return null;
  if (!habit.comma) return parts.number;
  return COMMA.test(parts.number) ? parts.number.replace(',', '.') : null;
}
