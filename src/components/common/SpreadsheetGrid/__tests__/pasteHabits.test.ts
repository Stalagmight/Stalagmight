/** "The same change for the others": which corrections are a habit, and which
 *  are a reading that must not be copied to other cells. */
import { describe, expect, it } from 'vitest';
import { applyHabit, habitOf } from '../pasteHabits';

const number = (from: string, to: string) => habitOf(from, to, true);

describe('habitOf + applyHabit', () => {
  it('a unit after the number comes off the others written with it', () => {
    const h = number('4.4 m', '4.4')!;
    expect(h).toEqual({ kind: 'number', before: '', after: 'm', comma: false });
    expect(applyHabit(h, '5.1 m')).toBe('5.1');
    expect(applyHabit(h, '5.1m')).toBe('5.1');
    expect(applyHabit(h, '-0.5 m')).toBe('-0.5');
    // Another unit, or none, is not written that way.
    expect(applyHabit(h, '5.1 ft')).toBeNull();
    expect(applyHabit(h, '5.1')).toBeNull();
    expect(applyHabit(h, 'm')).toBeNull();
  });

  it('reads a mark before the number, and a decimal comma, alone or with a unit', () => {
    expect(applyHabit(number('~7', '7')!, '~9.5')).toBe('9.5');
    const comma = number('7,9', '7.9')!;
    expect(comma).toEqual({ kind: 'number', before: '', after: '', comma: true });
    expect(applyHabit(comma, '12,25')).toBe('12.25');
    expect(applyHabit(comma, '1,2,3')).toBeNull();
    expect(applyHabit(number('7,9 m', '7.9')!, '3,1 m')).toBe('3.1');
  });

  it('a dash cleared or turned to zero is a convention', () => {
    expect(applyHabit(number('-', '')!, ' - ')).toBe('');
    expect(applyHabit(number('n/a', '0')!, 'n/a')).toBe('0');
  });

  it('a corrected number is a reading of one cell, never a habit', () => {
    expect(number('0', '3.2')).toBeNull();
    expect(number('0', '0.001')).toBeNull();
    expect(number('7.9?', '7.8')).toBeNull();
    // A dash that turns out to be 0.3 here says nothing about the other dashes.
    expect(number('-', '0.3')).toBeNull();
    expect(number('3-4', '3')).toBeNull();
    expect(number('', '5')).toBeNull();
    expect(number('5 m', '5 m')).toBeNull();
  });

  it('words in a text column repeat as they are', () => {
    const h = habitOf('jmp', 'J', false)!;
    expect(applyHabit(h, 'jmp')).toBe('J');
    expect(applyHabit(h, 'jump!')).toBeNull();
  });
});
