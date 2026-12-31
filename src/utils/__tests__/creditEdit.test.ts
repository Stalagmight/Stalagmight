/**
 * utils/creditEdit: the TS mirror of `CreditEdit::apply` and the aggregate a
 * credit field shows over several shots (partial people, a date or a range).
 */
import { describe, expect, it } from 'vitest';
import {
  NO_PENDING,
  aggregateCredits,
  applyCreditEdit,
  pendAdd,
  pendDate,
  pendRemove,
  previewCreditEdit,
  toCreditEdit,
} from '../creditEdit';
import { summarizeCredits } from '../lineCredit';
import type { SurveyCredit } from '../../types/ipc.generated';

const credit = (surveyors: string[], explorers: string[] = [], date: string | null = null): SurveyCredit => ({
  surveyors: surveyors.map((name) => ({ name })),
  explorers: explorers.map((name) => ({ name })),
  date,
});

describe('applyCreditEdit (CreditEdit::apply)', () => {
  it('sets, then removes, then adds, by identity, keeping order', () => {
    const after = applyCreditEdit(credit(['Ann', 'Bo']), {
      set_surveyors: [{ name: 'Cy' }, { name: 'Ann' }, { name: 'ann ' }],
      remove_surveyors: [{ name: 'CY' }],
      add_surveyors: [{ name: 'Bo' }, { name: 'ann' }],
    });
    expect(after.surveyors).toEqual([{ name: 'Ann' }, { name: 'Bo' }]);
  });

  it('trims, drops nameless people and empty emails, clamps long text', () => {
    const long = 'x'.repeat(300);
    const after = applyCreditEdit(credit([]), {
      add_explorers: [{ name: '  Ann  ', email: '  ' }, { name: '   ' }, { name: long }],
    });
    expect(after.explorers[0]).toEqual({ name: 'Ann' });
    expect(after.explorers).toHaveLength(2);
    expect(after.explorers[1]!.name).toHaveLength(256);
  });

  it('clamps names and emails at complete UTF-8 code points before deduplication', () => {
    const prefix = '洞'.repeat(170);
    const exact = prefix + 'ab';
    const team = [exact, prefix + '水', prefix + '山'].map((text) => ({ name: text, email: text }));
    const expected = [{ name: exact, email: exact }, { name: prefix, email: prefix }];
    expect(applyCreditEdit(credit([]), { set_surveyors: team }).surveyors).toEqual(expected);
    const pending = team.reduce((p, person) => pendAdd(p, 'explorers', person), NO_PENDING);
    expect(pending.add.explorers).toEqual(expected);
  });

  it('preserves both untouched roles beyond the edit limit', () => {
    const team = Array.from({ length: 201 }, (_, i) => `P${i}`);
    const before = credit(team, team);
    expect(applyCreditEdit(before, { set_date: '2026-03-02' })).toEqual({ ...before, date: '2026-03-02' });
  });

  it('keeps all 201 remaining members of a large role after a removal', () => {
    const team = Array.from({ length: 202 }, (_, i) => `P${i}`);
    const after = applyCreditEdit(credit(team), { remove_surveyors: [{ name: 'P0' }] });
    expect(after).toEqual(credit(team.slice(1)));
  });

  it('keeps distinct long names verbatim when a replacement removes another person', () => {
    const prefix = 'x'.repeat(299);
    const kept = credit([prefix + 'A', prefix + 'B']);
    const before = credit([prefix + 'A', 'Remove', prefix + 'B']);
    expect(applyCreditEdit(before, { set_surveyors: kept.surveyors })).toEqual(kept);
    const changed = { name: prefix + 'A', email: 'new@example.org' };
    expect(applyCreditEdit(before, { set_surveyors: [changed] }).surveyors)
      .toEqual([{ name: 'x'.repeat(256), email: changed.email }]);
  });

  it('preserves only exact same-role promotions in the detail preview', () => {
    const stored = { name: 'x'.repeat(300), email: 'stored@example.org' };
    const shots = [credit([]), { ...credit([]), explorers: [stored] }];
    const add = { add_explorers: [stored], add_surveyors: [stored] };
    const aggregate = aggregateCredits(shots, [add]);
    expect(aggregate.explorers).toEqual([{ person: stored, count: 2, total: 2 }]);
    expect(aggregate.surveyors[0]?.person.name).toHaveLength(256);
    const changed = { ...stored, email: 'new@example.org' };
    const preview = previewCreditEdit(shots, { add_explorers: [changed] });
    expect(preview.aggregate.explorers[0]?.person.name).toHaveLength(256);
  });

  it('reserves places for existing people when replacing a full role', () => {
    const team = Array.from({ length: 202 }, (_, i) => `P${i}`);
    const before = credit(team, team.slice(0, 200));
    expect(applyCreditEdit(before, {
      set_surveyors: before.surveyors.slice(1),
      set_explorers: [{ name: 'New' }, ...before.explorers],
    })).toEqual(credit(team.slice(1), team.slice(0, 200)));
  });

  it('counts both roles and refuses the entire preview when any shot would exceed 512', () => {
    const team = Array.from({ length: 512 }, (_, i) => `P${i}`);
    const full = credit(team);
    const smaller = credit(team.slice(1));
    const edit = { add_explorers: [{ name: 'Explorer' }] };
    expect(applyCreditEdit(smaller, edit)).toEqual(credit(team.slice(1), ['Explorer']));
    expect(applyCreditEdit(full, edit)).toEqual(full);
    expect(previewCreditEdit([smaller, full], edit)).toEqual({
      aggregate: aggregateCredits([smaller, full]),
      changed: false,
      overLimit: true,
    });
    const withDate = { ...edit, set_date: '2026-03-02' };
    expect(previewCreditEdit([full], withDate).overLimit).toBe(true);
    expect(previewCreditEdit([smaller], withDate)).toMatchObject({ changed: true, overLimit: false });
  });

  it('sets, clears or keeps the date', () => {
    const base = credit(['Ann'], [], '2026-03-02');
    expect(applyCreditEdit(base, { set_date: '2026-04-01' }).date).toBe('2026-04-01');
    expect(applyCreditEdit(base, { set_date: null }).date).toBeNull();
    expect(applyCreditEdit(base, {}).date).toBe('2026-03-02');
  });

  it('caps a role at 200 people', () => {
    const many = Array.from({ length: 250 }, (_, i) => ({ name: `P${i}` }));
    expect(applyCreditEdit(credit([]), { add_surveyors: many }).surveyors).toHaveLength(200);
  });
});

describe('aggregateCredits', () => {
  it('reads a shared team once per operation across 50,000 shots', () => {
    const team = Array.from({ length: 512 }, (_, i) => ({ name: `P${i}` }));
    let reads = 0;
    const shared: SurveyCredit = {
      get surveyors() {
        if (++reads > 4) throw new Error('shared team scanned again');
        return team;
      },
      explorers: [],
      date: null,
    };
    const total = 50_000;
    const shots = Array<SurveyCredit>(total).fill(shared);
    const aggregate = {
      surveyors: team.map((person) => ({ person, count: total, total })),
      explorers: [],
      date: { kind: 'uniform', date: null },
      total,
    };
    expect(aggregateCredits(shots)).toEqual(aggregate);
    expect(summarizeCredits(shots)).toEqual({
      surveyors: team.map((person) => ({ person, shots: total })),
      explorers: [],
      date_min: null,
      date_max: null,
      shot_count: total,
    });
    const date = '2026-03-02';
    expect(previewCreditEdit(shots, { set_date: date })).toEqual({
      aggregate: { ...aggregate, date: { kind: 'uniform', date } },
      changed: true,
      overLimit: false,
    });
    expect(aggregateCredits(shots, [{ set_date: date }, { set_date: null }])).toEqual(aggregate);
    expect(reads).toBe(4);
  });

  it('counts each person once per shot, in first-appearance order', () => {
    const agg = aggregateCredits([credit(['Ann', 'ann']), credit(['Bo', 'Ann']), credit([], ['Ann'])]);
    expect(agg.total).toBe(3);
    expect(agg.surveyors.map((p) => [p.person.name, p.count, p.total])).toEqual([
      ['Ann', 2, 3],
      ['Bo', 1, 3],
    ]);
    expect(agg.explorers.map((p) => [p.person.name, p.count])).toEqual([['Ann', 1]]);
  });

  it('reports one shared date, no date, or the range with the undated count', () => {
    expect(aggregateCredits([credit([], [], '2026-03-02'), credit([], [], '2026-03-02')]).date).toEqual({
      kind: 'uniform',
      date: '2026-03-02',
    });
    expect(aggregateCredits([credit([]), credit([])]).date).toEqual({ kind: 'uniform', date: null });
    expect(aggregateCredits([credit([], [], '2026-04-11'), credit([], [], '2026-03-02'), credit([])]).date).toEqual({
      kind: 'mixed',
      min: '2026-03-02',
      max: '2026-04-11',
      undated: 1,
    });
    expect(aggregateCredits([credit([], [], '2026-03-02'), credit([])]).date.kind).toBe('mixed');
  });
});

describe('pending edits', () => {
  it('removes a stored name without targeting the person at its input limit prefix', () => {
    const prefix = 'x'.repeat(256);
    const longer = { name: prefix + 'y' };
    const edit = toCreditEdit(pendRemove(NO_PENDING, 'surveyors', longer));
    expect(edit.remove_surveyors).toEqual([longer]);
    expect(applyCreditEdit(credit([prefix, longer.name]), edit)).toEqual(credit([prefix]));
  });

  it('add and remove cancel each other out per role and become one edit', () => {
    let p = pendAdd(NO_PENDING, 'surveyors', { name: 'Ann' });
    p = pendAdd(p, 'explorers', { name: 'Bo' });
    p = pendRemove(p, 'surveyors', { name: 'ann' });
    p = pendDate(p, '2026-03-02');
    expect(toCreditEdit(p)).toEqual({
      remove_surveyors: [{ name: 'ann' }],
      add_explorers: [{ name: 'Bo' }],
      set_date: '2026-03-02',
    });
    expect(toCreditEdit(pendDate(p, undefined))).not.toHaveProperty('set_date');
  });

  it('previews the shots after the edit and says whether anything changes', () => {
    const shots = [credit(['Ann']), credit(['Bo'])];
    const promote = previewCreditEdit(shots, toCreditEdit(pendAdd(NO_PENDING, 'surveyors', { name: 'Ann' })));
    expect(promote.changed).toBe(true);
    expect(promote.aggregate.surveyors.map((p) => [p.person.name, p.count])).toEqual([
      ['Ann', 2],
      ['Bo', 1],
    ]);
    // Removing someone nobody carries changes nothing.
    expect(previewCreditEdit(shots, toCreditEdit(pendRemove(NO_PENDING, 'surveyors', { name: 'Cy' }))).changed).toBe(false);
  });
});
