/**
 * Formatting utilities for consistent display of survey data.
 */

/** The arrow between a shot's two station names (`4 → 5`, U+2192). */
export const SHOT_ARROW = '\u2192';

/**
 * A station as the user sees it: its name (unique within its line), or with
 * line context `Main Line / 17`. Never the positional `line:index` handle,
 * which is an internal session address (SPEC 4.1). Both names pass through
 * {@link displayStationName}, so a hostile file cannot reorder the text.
 *
 * @example
 * formatStationLabel('17')              // "17"
 * formatStationLabel('17', 'Main Line') // "Main Line / 17"
 */
export function formatStationLabel(stationName: string, lineName?: string | null): string {
  const station = displayStationName(stationName);
  const line = displayStationName(lineName);
  return line ? `${line} / ${station}` : station;
}

/**
 * A shot as the user sees it: its from and to station names, or with line
 * context `Main Line: 4 → 5` (SPEC 4.2). Never the shot's id or position.
 *
 * @example
 * formatShotLabel('4', '5')              // "4 → 5"
 * formatShotLabel('4', '5', 'Main Line') // "Main Line: 4 → 5"
 */
export function formatShotLabel(fromName: string, toName: string, lineName?: string | null): string {
  const shot = `${displayStationName(fromName)} ${SHOT_ARROW} ${displayStationName(toName)}`;
  const line = displayStationName(lineName);
  return line ? `${line}: ${shot}` : shot;
}

/**
 * Whether a code point would reorder, hide or break the text around it: C0/C1
 * controls, the bidi marks, embeddings, overrides and isolates, and the two
 * noncharacters U+FFFE/U+FFFF (illegal in XML, so the image export drops them).
 */
function isUnsafeForDisplay(codePoint: number): boolean {
  return (
    codePoint <= 0x1f ||
    (codePoint >= 0x7f && codePoint <= 0x9f) ||
    codePoint === 0xfffe ||
    codePoint === 0xffff ||
    codePoint === 0x061c ||
    codePoint === 0x200e ||
    codePoint === 0x200f ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2066 && codePoint <= 0x2069)
  );
}

/**
 * A station or line name as it may be shown. Names come from the file - a
 * shared or downloaded `.stalx` - so a right-to-left override or a newline in
 * one must not be able to reorder or disguise the text displayed beside it.
 */
export function displayStationName(name: string | null | undefined): string {
  if (!name) return '';
  let out = '';
  for (const ch of name) {
    if (!isUnsafeForDisplay(ch.codePointAt(0) ?? 0)) out += ch;
  }
  return out;
}

/** Longest station name an edit stores, in code points: Rust
 *  `MAX_STATION_NAME_CHARS` (src-tauri/crates/models/src/station_name.rs). */
export const MAX_STATION_NAME_CHARS = 256;

/** Rust `char::is_whitespace` (the Unicode White_Space property). Not JS `\s`
 *  or `String.prototype.trim`, which also take U+FEFF and Rust does not. */
function isRustWhitespace(codePoint: number): boolean {
  return (
    (codePoint >= 0x09 && codePoint <= 0x0d) ||
    codePoint === 0x20 ||
    codePoint === 0x85 ||
    codePoint === 0xa0 ||
    codePoint === 0x1680 ||
    (codePoint >= 0x2000 && codePoint <= 0x200a) ||
    codePoint === 0x2028 ||
    codePoint === 0x2029 ||
    codePoint === 0x202f ||
    codePoint === 0x205f ||
    codePoint === 0x3000
  );
}

/** Drop Rust-whitespace code points from both ends (`str::trim`), or only the
 *  end (`str::trim_end`). */
function trimRustWhitespace(cps: readonly string[], start = true): readonly string[] {
  let lo = 0;
  let hi = cps.length;
  const ws = (ch: string | undefined) => ch !== undefined && isRustWhitespace(ch.codePointAt(0) ?? 0);
  if (start) while (lo < hi && ws(cps[lo])) lo++;
  while (hi > lo && ws(cps[hi - 1])) hi--;
  return lo === 0 && hi === cps.length ? cps : cps.slice(lo, hi);
}

/**
 * A station name as the backend stores it from an edit - an exact mirror of
 * Rust `sanitize_station_name`, so the UI can tell a no-op edit before sending
 * it - or null when nothing is left (the edit removes the name).
 *
 * Unsafe code points (`isUnsafeForDisplay`, the set Rust
 * `is_unsafe_in_station_name` drops) go, except that a whitespace control (a
 * tab or newline from a pasted cell) becomes a space. Then surrounding
 * whitespace is trimmed and the result is cut to MAX_STATION_NAME_CHARS code
 * points, dropping whitespace left at the cut.
 */
export function sanitizeStationName(raw: string): string | null {
  const cleaned: string[] = [];
  for (const ch of raw) {
    const cp = ch.codePointAt(0) ?? 0;
    if (!isUnsafeForDisplay(cp)) cleaned.push(ch);
    else if (isRustWhitespace(cp)) cleaned.push(' ');
  }
  let name = trimRustWhitespace(cleaned);
  if (name.length > MAX_STATION_NAME_CHARS) name = trimRustWhitespace(name.slice(0, MAX_STATION_NAME_CHARS), false);
  return name.length > 0 ? name.join('') : null;
}

/**
 * A station ID with its name, when it has one (e.g. the MNemo station number
 * a DMP import recorded). The name is not unique - MNemo restarts at 0 in
 * every section - so here it is shown beside the positional ID. Only the
 * opt-in Station names map label (exclusive with the Station IDs label) shows
 * a name instead of the ID.
 *
 * @example
 * formatStationIdWithName(5, 3, '17') // returns "5:3 · 17"
 * formatStationIdWithName(5, 3)       // returns "5:3"
 */
export function formatStationIdWithName(
  sectionId: number,
  stationIndex: number,
  name?: string | null,
): string {
  const id = formatStationId(sectionId, stationIndex);
  const shown = displayStationName(name);
  return shown ? `${id} · ${shown}` : id;
}

export const formatStationId = (line: number, position: number) => `${line}:${position}`;
export const formatShotId = formatStationId;
