/**
 * The find box: query, a badge for each match mode that is on (so a hidden
 * option never explains "No results" by surprise), the match count, previous /
 * next, and the options menu, which holds everything else.
 *
 * The input is instant; the query reaches the view pipeline debounced
 * (`useQueryDraft`). Enter / Shift+Enter go to the next / previous match
 * (Enter right after typing just applies the query, which already selects the
 * first match from the active row). Escape clears the query, then closes find.
 */
import { useMemo, type KeyboardEvent, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { useDataWorkspaceStore } from '../store';
import { compileSearch } from '../model/search';
import type { DataView } from '../types';
import { formatNumber } from '../../../i18n/format';
import { ChevronDownIcon, ChevronUpIcon, CloseIcon } from '../../common/icons';
import { SearchIcon } from './toolbarIcons';
import { FIELD_BOX_CLASS, FIELD_INPUT_CLASS, iconButtonClass } from './ToolbarMenu';
import { formatShortcut } from '../../../utils/shortcuts';
import { FindOptionsMenu } from './FindOptionsMenu';
import { MATCH_MODES, type MatchMode, type MatchModeKey } from './matchModes';
import type { FindNavigation } from './useFindNavigation';
import type { QueryDraft } from './useQueryDraft';

interface FindBarProps {
  view: DataView;
  nav: FindNavigation;
  draft: QueryDraft;
  inputRef: RefObject<HTMLInputElement>;
  /** Find was closed with Escape: hand focus back to the grid. */
  onClosed: () => void;
  optionsOpen: boolean;
  onOptionsOpenChange: (open: boolean) => void;
  onToggleReplace: () => void;
  onToggleMode: (key: MatchModeKey) => void;
}

export function FindBar({ view, nav, draft, inputRef, onClosed, optionsOpen, onOptionsOpenChange, onToggleReplace, onToggleMode }: FindBarProps) {
  const { t } = useTranslation();
  const search = useDataWorkspaceStore((s) => s.search);
  const currentMatch = useDataWorkspaceStore((s) => s.currentMatch);
  const setSearch = useDataWorkspaceStore((s) => s.setSearch);
  const closeSearch = useDataWorkspaceStore((s) => s.closeSearch);

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    // Enter that confirms an IME composition is not a command.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      if (draft.flush()) return;
      if (e.shiftKey) nav.prev();
      else nav.next();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (draft.text !== '') draft.commit('');
      else {
        // Emptied by hand just now: close on the empty query, not the one before it.
        draft.flush();
        closeSearch();
        onClosed();
      }
    }
  };

  const compiled = useMemo(
    () => compileSearch({ query: search.query, matchCase: search.matchCase, wholeWord: search.wholeWord, regex: search.regex }),
    [search.query, search.matchCase, search.wholeWord, search.regex],
  );
  const total = view.matches.length;

  let count: { text: string; tone: 'normal' | 'error'; title?: string } | null = null;
  if (compiled.error) {
    count = { text: t('dataToolbar.find.regexError'), tone: 'error', title: compiled.error };
  } else if (search.open && search.query !== '') {
    if (total === 0) count = { text: t('dataToolbar.find.noResults'), tone: 'error' };
    else if (currentMatch < 0) {
      const n = `${formatNumber(total)}${view.matchLimitReached ? '+' : ''}`;
      count = { text: t('dataToolbar.find.noCurrent', { count: total, n }), tone: 'normal' };
    }
    else {
      const key = view.matchLimitReached ? 'dataToolbar.find.countLimit' : 'dataToolbar.find.count';
      count = { text: t(key, { current: formatNumber(currentMatch + 1), total: formatNumber(total) }), tone: 'normal' };
    }
  }

  const badge = (m: MatchMode) => {
    const title = t('dataToolbar.find.modeOn', { mode: t(m.label), shortcut: formatShortcut(m.shortcut) });
    return (
      <button
        key={m.key}
        type="button"
        className={`${iconButtonClass(true)} font-mono hover:bg-accent-30`}
        title={title}
        aria-label={title}
        onMouseDown={(e) => e.preventDefault() /* keep focus in the input */}
        onClick={() => onToggleMode(m.key)}
        data-match-mode={m.key}
        data-testid={`data-find-badge-${m.testId}`}
      >
        <span className={m.glyphClass}>{m.glyph}</span>
      </button>
    );
  };

  return (
    <div
      className={`${FIELD_BOX_CLASS} w-full`}
      role="search"
      data-testid="data-find"
    >
      <span className="shrink-0 text-text-secondary">
        <SearchIcon size={14} />
      </span>
      <input
        ref={inputRef}
        type="text"
        value={draft.text}
        onChange={(e) => draft.type(e.target.value)}
        onKeyDown={onKeyDown}
        onBlur={() => draft.flush()}
        onFocus={() => {
          if (!useDataWorkspaceStore.getState().search.open) setSearch({ open: true });
        }}
        placeholder={t('dataToolbar.find.placeholder')}
        aria-label={t('dataToolbar.find.aria')}
        aria-invalid={compiled.error ? true : undefined}
        spellCheck={false}
        autoComplete="off"
        className={FIELD_INPUT_CLASS}
        data-testid="data-find-input"
      />
      {draft.text !== '' && (
        <button
          type="button"
          className={iconButtonClass(false)}
          title={t('dataToolbar.find.clear')}
          aria-label={t('dataToolbar.find.clear')}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            draft.commit('');
            inputRef.current?.focus();
          }}
          data-testid="data-find-clear"
        >
          <CloseIcon size={10} />
        </button>
      )}
      {MATCH_MODES.filter((m) => search[m.key]).map(badge)}
      {/* Room is reserved only while there is a count: an idle find box stays
          narrow enough for the toolbar to keep its labels. */}
      <span
        className={`shrink-0 whitespace-nowrap text-center tabular-nums ${count ? 'ml-1 min-w-[3.5rem]' : ''} ${
          count?.tone === 'error' ? 'text-error' : 'text-text-secondary'
        }`}
        title={count?.title}
        aria-live="polite"
        data-testid={compiled.error ? 'data-find-error' : 'data-find-count'}
      >
        {count?.text ?? ''}
      </span>
      <button
        type="button"
        className={iconButtonClass(false)}
        title={t('dataToolbar.find.prev')}
        aria-label={t('dataToolbar.find.prev')}
        disabled={total === 0}
        onMouseDown={(e) => e.preventDefault()}
        onClick={nav.prev}
        data-testid="data-find-prev"
      >
        <ChevronUpIcon size={14} />
      </button>
      <button
        type="button"
        className={iconButtonClass(false)}
        title={t('dataToolbar.find.next')}
        aria-label={t('dataToolbar.find.next')}
        disabled={total === 0}
        onMouseDown={(e) => e.preventDefault()}
        onClick={nav.next}
        data-testid="data-find-next"
      >
        <ChevronDownIcon size={14} />
      </button>
      <FindOptionsMenu open={optionsOpen} onOpenChange={onOptionsOpenChange} onToggleReplace={onToggleReplace} />
    </div>
  );
}
