/**
 * Per-shot survey credit on the frontend: who surveyed and explored each shot,
 * and when. Mirrors the Rust model in `src-tauri/crates/models/src/credit.rs`.
 *
 * Every shot carries its own `credit` (absent = none); a line holds none of
 * its own and only aggregates its shots, exactly as `Line::credit_summary`
 * does on the backend.
 */
import type {
  CreditedPerson,
  Person,
  Line,
  LineCreditSummary,
  Shot,
  SurveyCredit,
} from '../types/ipc.generated';
import { dedupePeople, isValidPerson, personKey } from './people';

/** The credit of a shot that has none. Frozen: never mutate it. */
export const EMPTY_CREDIT: SurveyCredit = Object.freeze({
  surveyors: [],
  explorers: [],
  date: null,
}) as unknown as SurveyCredit;

/** A shot's credit, or the empty credit when it has none. */
export function shotCredit(shot: Pick<Shot, 'credit'>): SurveyCredit {
  return shot.credit ?? EMPTY_CREDIT;
}

/** True when a credit names nobody and no date. */
export function isCreditEmpty(credit: SurveyCredit | undefined | null): boolean {
  return !credit || (credit.surveyors.length === 0 && credit.explorers.length === 0 && credit.date === null);
}

/**
 * Person identity lives in `utils/people` (one implementation, the backend's
 * `Person::same_as`); re-exported so credit code keeps one import.
 */
export { dedupePeople, personKey, samePerson } from './people';

/** Count shared allocations in encounter order to preserve each person's first spelling. */
export function creditCounts(credits: Iterable<SurveyCredit | undefined>): Map<SurveyCredit, number> {
  const counts = new Map<SurveyCredit, number>();
  for (const value of credits) {
    const credit = value ?? EMPTY_CREDIT;
    counts.set(credit, (counts.get(credit) ?? 0) + 1);
  }
  return counts;
}

/** Aggregate a run of shot credits, mirroring `LineCreditSummary::from_credits`. */
export function summarizeCredits(credits: Iterable<SurveyCredit>): LineCreditSummary {
  return summarizeCreditCounts(creditCounts(credits)).summary;
}

export function summarizeCreditCounts(counts: ReadonlyMap<SurveyCredit, number>): {
  summary: LineCreditSummary;
  undated: number;
} {
  const surveyors = new Map<string, CreditedPerson>();
  const explorers = new Map<string, CreditedPerson>();
  let dateMin: string | null = null;
  let dateMax: string | null = null;
  let shotCount = 0;
  let undated = 0;
  const tally = (acc: Map<string, CreditedPerson>, people: readonly Person[], shots: number): void => {
    const seenHere = new Set<string>();
    for (const person of people) {
      if (!isValidPerson(person)) continue;
      const key = personKey(person);
      if (seenHere.has(key)) continue;
      seenHere.add(key);
      const entry = acc.get(key);
      if (entry) entry.shots += shots;
      else acc.set(key, { person, shots });
    }
  };
  for (const [credit, shots] of counts) {
    shotCount += shots;
    tally(surveyors, credit.surveyors, shots);
    tally(explorers, credit.explorers, shots);
    // ISO `YYYY-MM-DD` dates order lexicographically.
    if (credit.date) {
      if (dateMin === null || credit.date < dateMin) dateMin = credit.date;
      if (dateMax === null || credit.date > dateMax) dateMax = credit.date;
    } else {
      undated += shots;
    }
  }
  return {
    summary: {
      surveyors: [...surveyors.values()],
      explorers: [...explorers.values()],
      date_min: dateMin,
      date_max: dateMax,
      shot_count: shotCount,
    },
    undated,
  };
}

/**
 * Who surveyed and explored a line and when, aggregated over its shots:
 * each person with how many shots credit them (first-appearance order), the
 * earliest and latest date, and the shot count. Reads `line.shots`, so on a
 * binary-loaded project it materializes that one line's shots.
 */
export function lineCreditSummary(line: Pick<Line, 'shots'>): LineCreditSummary {
  return summarizeCredits(line.shots.map(shotCredit));
}

/** Names of `people` (or credited people) joined with `separator`; '' for none. */
export function formatPeople(
  people: readonly Person[] | readonly CreditedPerson[],
  separator = ', ',
): string {
  return people
    .map((p) => ('person' in p ? p.person.name : p.name))
    .join(separator);
}

/** A summary's date as text: one day, `first - last`, or null when undated. */
export function formatCreditDateRange(summary: Pick<LineCreditSummary, 'date_min' | 'date_max'>): string | null {
  if (!summary.date_min) return null;
  if (!summary.date_max || summary.date_max === summary.date_min) return summary.date_min;
  return `${summary.date_min} - ${summary.date_max}`;
}

/**
 * The line's surveyors as ONE editable line for the legacy free-text
 * Surveyor inputs, joined with `"; "` so the backend's legacy splitter reads
 * the same people back (a `", "` join of two one-word names would read as one
 * `Last, First` person). Empty when no shot names a surveyor.
 */
export function lineSurveyorText(line: Pick<Line, 'shots'>): string {
  return formatPeople(lineCreditSummary(line).surveyors, '; ');
}

/** The line's earliest survey date (ISO), or '' when no shot has one. */
export function lineFirstDate(line: Pick<Line, 'shots'>): string {
  return lineCreditSummary(line).date_min ?? '';
}

const PLACEHOLDERS = new Set(['unknown', 'none', '?']);

/**
 * Where a text naming people comes from (the backend's `credit::NameSource`),
 * which decides how one role of it is split. `nameList`: a field known to list
 * names - anything from an Ariane file, either half of a legacy text in the
 * Ariane `" / "` form, a Compass or Walls team line - split on `,` and `;`
 * only (`ds, kb` is two people). `freeText`: a legacy surveyor text a person
 * typed, outside the Ariane form - split the same, except that exactly two
 * comma parts of one word each are one `Last, First` person (`Doe, John`).
 */
export type NameSource = 'nameList' | 'freeText';

/** Split one role's text the way the backend's `split_role` does. */
export function splitRole(text: string, source: NameSource): Person[] {
  const trimmed = text.trim();
  const out: Person[] = [];
  const push = (piece: string): void => {
    const name = piece.trim();
    if (!name || PLACEHOLDERS.has(name.toLowerCase())) return;
    out.push({ name });
  };
  const parts = trimmed.split(',').map((p) => p.trim());
  const lastFirst =
    source === 'freeText' && !trimmed.includes(';') && parts.length === 2 && parts.every((p) => p !== '' && !/\s/.test(p));
  if (lastFirst) push(trimmed);
  else for (const name of trimmed.split(/[,;]/)) push(name);
  return dedupePeople(out);
}

/**
 * The `[explorers, surveyors]` halves of legacy text in the Ariane form, or
 * null for text that names surveyors only, exactly as the backend's
 * `credit::legacy_halves`: two `" / "` halves (the Ariane importer's join),
 * or no `" / "` and a text ending in `" /"` once trimmed (explorers only,
 * `"Ida Ice /"`, which survives the trim an older build's Edit Line does).
 */
export function legacyHalves(text: string): [string, string] | null {
  const halves = text.split(' / ');
  if (halves.length === 2) return [halves[0]!, halves[1]!];
  if (halves.length === 1) {
    const trimmed = text.trimEnd();
    if (trimmed.endsWith(' /')) return [trimmed.slice(0, -2), ''];
  }
  return null;
}

/**
 * Split a text naming people into explorers and surveyors, exactly as the
 * backend's `credit::split_roles` does: text in the Ariane form
 * ({@link legacyHalves}) is explorers then surveyors, both halves name lists;
 * anything else is surveyors only, split by `source` - a single name is a
 * surveyor whatever the source.
 */
export function splitRoles(text: string, source: NameSource): { explorers: Person[]; surveyors: Person[] } {
  const halves = legacyHalves(text);
  if (halves) {
    return { explorers: splitRole(halves[0], 'nameList'), surveyors: splitRole(halves[1], 'nameList') };
  }
  return { explorers: [], surveyors: splitRole(text, source) };
}

/** A legacy `lines.surveyor` text, as the backend's `credit::legacy_people` reads it. */
export function legacyPeople(text: string): { explorers: Person[]; surveyors: Person[] } {
  return splitRoles(text, 'freeText');
}
