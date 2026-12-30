/**
 * The ways a find can match its text: listed in the options menu, shown as a
 * badge in the find box while on, toggled by Alt+<key>.
 */
import { useDataWorkspaceStore } from '../store';
import type { SearchState } from '../types';

export type MatchModeKey = keyof Pick<SearchState, 'matchCase' | 'wholeWord' | 'regex'>;

export interface MatchMode {
  key: MatchModeKey;
  glyph: string;
  glyphClass: string;
  /** i18n key. */
  label: string;
  shortcut: string;
  /** The key's `code`: with Option held, macOS types another character. */
  code: string;
  testId: string;
}

export const MATCH_MODES: readonly MatchMode[] = [
  { key: 'matchCase', glyph: 'Aa', glyphClass: '', label: 'dataToolbar.find.matchCase', shortcut: 'Alt+C', code: 'KeyC', testId: 'match-case' },
  { key: 'wholeWord', glyph: 'ab', glyphClass: 'underline underline-offset-2', label: 'dataToolbar.find.wholeWord', shortcut: 'Alt+W', code: 'KeyW', testId: 'whole-word' },
  { key: 'regex', glyph: '.*', glyphClass: '', label: 'dataToolbar.find.regex', shortcut: 'Alt+R', code: 'KeyR', testId: 'regex' },
];

export function toggleMatchMode(key: MatchModeKey): void {
  const { search, setSearch } = useDataWorkspaceStore.getState();
  setSearch({ [key]: !search[key], open: true });
}
