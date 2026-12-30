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
import { lineDisplayName, type IdentityLine } from './stationIdentity';

export interface StationEntry {
  /** The slot on the station's physical node (submitted to the backend). */
  ref: StationRef;
  /** The physical node's Station ID, stable while the project is open. */
  id: number;
  /** Displayed Station ID when a loop-closure end shows its kept end's identity
   *  while remaining a distinct physical node. Absent for normal/junction nodes. */
  shownId?: number;
  /** Line name of a loop-closure end's own line when it shows another station. */
  loopEndLineName?: string;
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
  /** `name` as typed words are compared: folded, its separators as spaces. */
  key: string;
  /** Every line through the station, its own first (indices into `lines`). */
  lines: number[];
}

export interface StationIndex {
  lines: IndexedLine[];
  stations: IndexedStation[];
  /** Canonical searchable stations, keyed by displayed Station ID. */
  byId: Map<number, StationEntry>;
  /** Every physical station node (canonical nodes plus distinct loop-closure
   *  ends), keyed by physical node ID (`data.stationIds[g]`). */
  byNodeId: Map<number, StationEntry>;
  /** Every slot (`line_id:station_index`), including shared junctions and loop
   *  ends, mapped to its physical StationEntry. */
  byRef: Map<string, StationEntry>;
}

const refKey = (ref: StationRef): string => `${ref.line_id}:${ref.station_index}`;

/** Look up the physical station entry for any positional StationRef. */
export function stationByRef(index: StationIndex, ref: StationRef): StationEntry | undefined {
  return index.byRef.get(refKey(ref));
}

/** Look up a station entry by physical node ID (or canonical Station ID). */
export function stationById(index: StationIndex, id: number): StationEntry | undefined {
  return index.byNodeId.get(id) ?? index.byId.get(id);
}

/** What separates a line from a station in typed text: `23:12`, `Main / 12`, `Main 12`. */
const SEPARATORS = /[\s/:;>,]+/;

/** Longer text is no name (a spreadsheet block pasted into the wrong field),
 *  and every separator in it is one more way to read it. */
const MAX_TEXT = 400;
const MAX_WORDS = 24;

const fold = (text: string): string => text.trim().toLocaleLowerCase();
const wordsOf = (text: string): string[] => fold(text).split(SEPARATORS).filter(Boolean);

const cache = new WeakMap<SurveyData, { lines: readonly IdentityLine[] | null | undefined; index: StationIndex }>();

/** The project's stations, ready to search. Built once per survey data. */
export function stationIndexOf(data: SurveyData, projectLines?: readonly IdentityLine[] | null): StationIndex {
  const cached = cache.get(data);
  if (cached && cached.lines === projectLines) return cached.index;

  // A map, not `lineNameOf` per line: that looks each one up from the start.
  const nameOf = new Map<number, string | null>();
  for (const line of data.lines) nameOf.set(line.id, line.name);
  for (const line of projectLines ?? []) nameOf.set(line.id, line.name);
  const lines: IndexedLine[] = [];
  const lineAt = new Map<number, number>();
  const lineIndex = (id: number): number => {
    let at = lineAt.get(id);
    if (at === undefined) {
      const name = lineDisplayName(nameOf.get(id));
      at = lines.push({ id, name, words: wordsOf(name) }) - 1;
      lineAt.set(id, at);
    }
    return at;
  };

  const byId = new Map<number, StationEntry>();
  const byNodeId = new Map<number, StationEntry>();
  const byRef = new Map<string, StationEntry>();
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
    const lineId = data.stationLineIds[g]!;
    const index = data.stationIndices[g]!;
    const line = lineIndex(lineId);
    const known = foundById.get(id);
    if (known) {
      if (!known.lines.includes(line)) known.lines.push(line);
      byRef.set(`${lineId}:${index}`, known.entry);
      continue;
    }
    const name = displayStationName(data.stationNames.get(g)) || String(index);
    const entry: StationEntry = {
      ref: { line_id: lineId, station_index: index },
      id,
      name,
      lineId,
      lineName: lines[line]!.name,
      depth: data.stationCoords[g * 3 + 2]!,
    };
    const station = { entry, key: wordsOf(name).join(' '), lines: [line] };
    stations.push(station);
    foundById.set(id, station);
    byId.set(id, entry);
    byNodeId.set(id, entry);
    byRef.set(`${lineId}:${index}`, entry);
  }
  for (const g of elsewhere) {
    const shown = data.stationShown.get(g);
    const physicalId = data.stationIds[g]!;
    const known = foundById.get(shown?.id ?? physicalId);
    if (!known) continue;
    const lineId = data.stationLineIds[g]!;
    const index = data.stationIndices[g]!;
    const line = lineIndex(lineId);
    if (!known.lines.includes(line)) known.lines.push(line);
    // A loop-closure end is a separate physical node from the kept end whose
    // identity it displays: keep its own physical node ID, ref and depth so a
    // map pick joins the exact physical station clicked.
    if (shown?.loop_end && physicalId !== known.entry.id) {
      let physicalEntry = byNodeId.get(physicalId);
      if (!physicalEntry) {
        physicalEntry = {
          ref: { line_id: lineId, station_index: index },
          id: physicalId,
          shownId: known.entry.id,
          loopEndLineName: lines[line]!.name,
          name: known.entry.name,
          lineId: known.entry.lineId,
          lineName: known.entry.lineName,
          depth: data.stationCoords[g * 3 + 2]!,
        };
        byNodeId.set(physicalId, physicalEntry);
      }
      byRef.set(`${lineId}:${index}`, physicalEntry);
    } else {
      byRef.set(`${lineId}:${index}`, known.entry);
    }
  }

  const index = { lines, stations, byId, byNodeId, byRef };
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

/**
 * The stations `text` could mean, best first, `limit` at most. Equal matches
 * keep the survey's order: by line, then along the line.
 */
export function searchStations(index: StationIndex, text: string, limit: number): StationMatches {
  const trimmed = text.trim();
  if (trimmed.length > MAX_TEXT) return NOTHING;
  if (trimmed.startsWith('#')) {
    const typed = trimmed.slice(1).trim();
    if (!/^\d+$/.test(typed)) return NOTHING;
    const found = index.stations.filter((s) => String(s.entry.id).startsWith(typed)).map((s) => s.entry);
    const exact = index.byId.get(Number(typed)) ?? null;
    if (exact) found.sort((a, b) => Number(b === exact) - Number(a === exact));
    return { entries: found.slice(0, limit), total: found.length, exact };
  }

  const words = wordsOf(trimmed);
  if (words.length === 0 || words.length > MAX_WORDS) return NOTHING;
  const asStation = { line: [], station: words.join(' ') };
  // "23:12" and "Main / 12" say which part is the line (the whole may still be
  // a station named "A/7"); "Main 12" could be the line "Main 12" as well as
  // its station 12, so every way to cut it is read.
  const said = [...trimmed.matchAll(/[/:;]/g)].map(({ index: at }) => ({
    line: wordsOf(trimmed.slice(0, at)),
    station: wordsOf(trimmed.slice(at + 1)).join(' '),
  }));
  let hits = said.length > 0 ? rank(index, [asStation, ...said]) : [];
  if (hits.length === 0) {
    const cuts = words.map((_, at) => ({ line: words.slice(0, at + 1), station: words.slice(at + 1).join(' ') }));
    hits = rank(index, [asStation, ...cuts]);
  }
  if (hits.length === 0) return NOTHING;

  const [first, second] = hits;
  return {
    entries: hits.slice(0, limit).map((h) => h.entry),
    total: hits.length,
    // "Main 12" with a Main and a Main North: the line named best wins.
    exact: first!.outright && second?.rank !== first!.rank ? first!.entry : null,
  };
}

interface Hit {
  entry: StationEntry;
  /** Lower is better. */
  rank: number;
  /** The text names this station whole, not the start of it or its line only. */
  outright: boolean;
}

/** One way to read the text: these words name the line, the rest the station. */
interface Reading {
  line: string[];
  station: string;
}

/** Every station a reading fits, best first (equal ones in survey order). */
function rank(index: StationIndex, readings: readonly Reading[]): Hit[] {
  const read = readings
    .filter((r) => r.line.length > 0 || r.station !== '')
    .map((r) => ({ ...r, ranks: r.line.length > 0 ? index.lines.map((l) => lineRank(l, r.line)) : null }));
  const hits: Hit[] = [];
  for (const { entry, key, lines } of index.stations) {
    let best: Hit | null = null;
    for (const { station, ranks } of read) {
      let line = 0;
      if (ranks !== null) {
        const found = bestOf(lines, ranks, station !== '');
        if (found === null) continue;
        line = found;
      }
      let value: number;
      let outright = false;
      if (station === '') {
        // The line alone lists all of it. Its whole name beats a station that
        // merely ends the same ("Traverse 2" is that line first, then station
        // 2 of every Traverse).
        value = line === 0 ? -1 : 60 + line;
      } else if (key === station) {
        value = ranks === null ? 12 : line;
        // Prefixes and substrings still belong in the list. Only whole
        // words (ranks 0 and 1, plus 0.5 for a shared station) can settle
        // on blur or Ctrl+Enter: "3:1" must not join Traverse 23.
        outright = line < 2;
      } else if (key.startsWith(station)) value = ranks === null ? 30 : 20 + line;
      else if (key.includes(station)) value = ranks === null ? 50 : 40 + line;
      else continue;
      if (best === null || value < best.rank) best = { entry, rank: value, outright };
    }
    if (best) hits.push(best);
  }
  return hits.sort((a, b) => a.rank - b.rank);
}

/** The best of a station's lines, or null when none is named. With `ownFirst`,
 *  a shared station found under a line it does not belong to comes after that
 *  line's own; without, a line is listed as it runs, shared stations included. */
function bestOf(lines: readonly number[], ranks: readonly (number | null)[], ownFirst: boolean): number | null {
  let best = null as number | null;
  lines.forEach((line, at) => {
    const rank = ranks[line] ?? null;
    const value = rank === null ? null : rank + (ownFirst && at > 0 ? 0.5 : 0);
    if (value !== null && (best === null || value < best)) best = value;
  });
  return best;
}
