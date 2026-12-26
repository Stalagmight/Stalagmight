/**
 * Finding one station of the project by what a diver would type: its name
 * ("12"), its line ("Traverse 23"), both ("Traverse 23 / 12", or just
 * "23:12"), or its Station ID ("#512"). The New Line form's "Starts at" field
 * (#920) lists what this returns.
 *
 * One entry per STATION, not per slot: a junction is listed once, on the line
 * it belongs to, and is found under every line that passes it. Names, line
 * names and Station IDs are the app's own (SPEC 4.1/4.2, `stationIdentity`);
 * the positional handle (`ref`) is only what the backend is sent.
 */
import type { StationRef } from '../types/project';
import type { SurveyData } from '../types/survey-data';
import { displayStationName } from './formatters';
import { lineNameOf, type IdentityLine } from './stationIdentity';

export interface StationEntry {
  /** The slot on the station's own line. */
  ref: StationRef;
  /** The Station ID (`#512`), stable while the project is open. */
  id: number;
  name: string;
  lineId: number;
  lineName: string;
  /** Depth in metres, as the Data table's Depth column shows it. */
  depth: number;
}

interface IndexedLine {
  id: number;
  name: string;
  words: string[];
}

interface IndexedStation {
  entry: StationEntry;
  /** `name`, folded for matching. */
  key: string;
  /** Every line through the station, its own first (indices into `lines`). */
  lines: number[];
}

export interface StationIndex {
  lines: IndexedLine[];
  stations: IndexedStation[];
  byId: Map<number, StationEntry>;
}

/** What separates a line from a station in typed text: `23:12`, `Main / 12`, `Main 12`. */
const SEPARATORS = /[\s/:>,]+/;

const fold = (text: string): string => text.trim().toLocaleLowerCase();
const wordsOf = (text: string): string[] => fold(text).split(SEPARATORS).filter(Boolean);

const cache = new WeakMap<SurveyData, { lines: readonly IdentityLine[] | null | undefined; index: StationIndex }>();

/** The project's stations, ready to search. Built once per survey data. */
export function stationIndexOf(data: SurveyData, projectLines?: readonly IdentityLine[] | null): StationIndex {
  const cached = cache.get(data);
  if (cached && cached.lines === projectLines) return cached.index;

  const lines: IndexedLine[] = [];
  const lineAt = new Map<number, number>();
  const lineIndex = (id: number): number => {
    let at = lineAt.get(id);
    if (at === undefined) {
      const name = lineNameOf({ surveyData: data, lines: projectLines ?? null }, id);
      at = lines.push({ id, name, words: wordsOf(name) }) - 1;
      lineAt.set(id, at);
    }
    return at;
  };

  const byId = new Map<number, StationEntry>();
  const stations: IndexedStation[] = [];
  const foundById = new Map<number, IndexedStation>();
  // Slots that show a station of another line, or a loop's other end: they
  // add their line to that station instead of listing it twice.
  const elsewhere: number[] = [];
  for (let g = 0; g < data.stationCount; g++) {
    if (data.stationShown.has(g)) {
      elsewhere.push(g);
      continue;
    }
    const id = data.stationIds[g]!;
    const line = lineIndex(data.stationLineIds[g]!);
    const known = foundById.get(id);
    if (known) {
      if (!known.lines.includes(line)) known.lines.push(line);
      continue;
    }
    const index = data.stationIndices[g]!;
    const name = displayStationName(data.stationNames.get(g)) || String(index);
    const entry: StationEntry = {
      ref: { line_id: data.stationLineIds[g]!, station_index: index },
      id,
      name,
      lineId: data.stationLineIds[g]!,
      lineName: lines[line]!.name,
      depth: data.stationCoords[g * 3 + 2]!,
    };
    const station = { entry, key: fold(name), lines: [line] };
    stations.push(station);
    foundById.set(id, station);
    byId.set(id, entry);
  }
  for (const g of elsewhere) {
    const known = foundById.get(data.stationShown.get(g)?.id ?? data.stationIds[g]!);
    if (!known) continue;
    const line = lineIndex(data.stationLineIds[g]!);
    if (!known.lines.includes(line)) known.lines.push(line);
  }

  const index = { lines, stations, byId };
  cache.set(data, { lines: projectLines, index });
  return index;
}

/** How well `words` name a line: 0 its whole name, 1 whole words of it, 2 the
 *  start of its words, 3 anywhere in it; null when they don't. */
function lineRank(line: IndexedLine, words: readonly string[]): number | null {
  let rank = words.length === line.words.length && words.every((w, i) => w === line.words[i]) ? 0 : 1;
  for (const word of words) {
    if (line.words.includes(word)) continue;
    if (line.words.some((w) => w.startsWith(word))) rank = Math.max(rank, 2);
    else if (line.words.some((w) => w.includes(word))) rank = 3;
    else return null;
  }
  return rank;
}

export interface StationMatches {
  /** The best matches, best first. */
  entries: StationEntry[];
  /** How many stations matched in all. */
  total: number;
  /** The one station the text names outright ("23:12", "#512"), which needs no
   *  picking from the list. Null when it could mean several. */
  exact: StationEntry | null;
}

const NOTHING: StationMatches = { entries: [], total: 0, exact: null };

/** Ranks below this name both the station and its line (or its ID) outright. */
const OUTRIGHT = 10;

/**
 * The stations `text` could mean, best first, `limit` at most. Equal matches
 * keep the survey's order: by line, then along the line.
 */
export function searchStations(index: StationIndex, text: string, limit: number): StationMatches {
  const trimmed = text.trim();
  if (trimmed.startsWith('#')) {
    const typed = trimmed.slice(1).trim();
    if (!/^\d+$/.test(typed)) return NOTHING;
    const found = index.stations.filter((s) => String(s.entry.id).startsWith(typed)).map((s) => s.entry);
    const exact = index.byId.get(Number(typed)) ?? null;
    if (exact) found.sort((a, b) => Number(b === exact) - Number(a === exact));
    return { entries: found.slice(0, limit), total: found.length, exact };
  }

  const words = wordsOf(trimmed);
  if (words.length === 0) return NOTHING;
  // Every way to read the words as "line, then station": the first `at` name
  // the line, the rest the station (a station name may hold spaces itself).
  const splits = words.map((_, at) => ({ station: words.slice(at).join(' '), ranks: ranksOf(index, words.slice(0, at)) }));
  const wholeLine = ranksOf(index, words);

  const hits: { entry: StationEntry; rank: number }[] = [];
  for (const { entry, key, lines } of index.stations) {
    let best = Infinity;
    const name = key.split(SEPARATORS).join(' ');
    splits.forEach(({ station, ranks }, at) => {
      const part = name === station ? 0 : name.startsWith(station) ? 1 : name.includes(station) ? 2 : null;
      if (part === null) return;
      if (at === 0) {
        best = Math.min(best, [12, 30, 50][part]!);
        return;
      }
      const line = bestOf(lines, ranks);
      if (line !== null) best = Math.min(best, [0, 20, 40][part]! + line);
    });
    // The line alone: all of it, along the line. Its whole name beats a
    // station name that merely ends the same ("Traverse 2" is that line first,
    // then station 2 of every Traverse).
    const line = bestOf(lines, wholeLine);
    if (line !== null) best = Math.min(best, line === 0 ? -1 : 60 + line);
    if (best < Infinity) hits.push({ entry, rank: best });
  }
  if (hits.length === 0) return NOTHING;
  hits.sort((a, b) => a.rank - b.rank);

  const [first, second] = hits;
  const outright = first!.rank >= 0 && (first!.rank < OUTRIGHT || first!.rank === 12);
  return {
    entries: hits.slice(0, limit).map((h) => h.entry),
    total: hits.length,
    // "Main 12" with a Main and a Main North: the line named best wins.
    exact: outright && second?.rank !== first!.rank ? first!.entry : null,
  };
}

/** {@link lineRank} of every line for `words`. */
function ranksOf(index: StationIndex, words: readonly string[]): (number | null)[] {
  return words.length === 0 ? [] : index.lines.map((line) => lineRank(line, words));
}

function bestOf(lines: readonly number[], ranks: readonly (number | null)[]): number | null {
  let best: number | null = null;
  for (const line of lines) {
    const rank = ranks[line] ?? null;
    if (rank !== null && (best === null || rank < best)) best = rank;
  }
  return best;
}
