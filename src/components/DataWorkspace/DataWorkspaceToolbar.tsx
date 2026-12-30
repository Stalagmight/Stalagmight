/**
 * The Data workspace's own toolbar, above the grid:
 *   find box (match-mode badges, count, prev / next, options), with the replace
 *   box under it while replace is open | row type | Lines | Filter |
 *   Columns | Tint | View | ... Map
 *   then the active filter chips (while anything narrows the view).
 * The find box shrinks first (to its narrowest, then up to MAX_FIND_PX when
 * there is room); only when the labelled row still does not fit on one line
 * do the menu buttons drop their labels (icon + chevron, label kept as the
 * accessible name and tooltip) - measured, see useToolbarCompact.
 * Reads the model / view from the shell's contexts and the workspace store.
 */
import { useUIStore } from '../../store/uiStore';
import { Button } from '../common/Button';
import { useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useDataModel, useDataView, type DataModel } from './DataModelContext';
import { useDataWorkspaceStore } from './store';
import type { DataView } from './types';
import { lineGroups } from './model/lineScope';
import { FindBar } from './toolbar/FindBar';
import { ReplaceRow } from './toolbar/ReplaceRow';
import { LinesPicker } from './toolbar/LinesPicker';
import { FilterMenu } from './toolbar/FilterMenu';
import { ColumnsMenu } from './toolbar/ColumnsMenu';
import { TintMenu } from './toolbar/TintMenu';
import { MapToggle, RowTypeControl, ViewMenu } from './toolbar/ViewControls';
import { FilterChips } from './toolbar/FilterChips';
import { soleGroup } from './toolbar/scopeText';
import { useFindNavigation } from './toolbar/useFindNavigation';
import { MATCH_MODES, toggleMatchMode, type MatchModeKey } from './toolbar/matchModes';
import { showReplace, useFindShortcuts } from './toolbar/useFindShortcuts';
import { useQueryDraft } from './toolbar/useQueryDraft';
import { useReplace } from './toolbar/useReplace';
import { installRevealPolicy } from './toolbar/revealPolicy';
import { ToolbarCompactContext } from './toolbar/ToolbarMenu';
import { useToolbarCompact } from './toolbar/useToolbarCompact';

installRevealPolicy();

/** The key belongs to an IME composition, not to a command. */
const isComposing = (e: KeyboardEvent) => e.nativeEvent.isComposing || e.keyCode === 229;

export function DataWorkspaceToolbar() {
  const model = useDataModel();
  const view = useDataView();
  if (!model || !view) return null;
  return <Toolbar model={model} view={view} />;
}

function Toolbar({ model, view }: { model: DataModel; view: DataView }) {
  const { t } = useTranslation();
  const rowRef = useRef<HTMLDivElement>(null);
  const { compact, stacked } = useToolbarCompact(rowRef);
  const findRef = useRef<HTMLInputElement>(null);
  const replaceRef = useRef<HTMLInputElement>(null);
  const replaceOpen = useDataWorkspaceStore((s) => s.search.replaceOpen);
  const nav = useFindNavigation(view, model, [findRef, replaceRef]);
  const replace = useReplace(view, model, nav);
  const draft = useQueryDraft();
  const [optionsOpen, setOptionsOpen] = useState(false);
  const openReplace = () => {
    // The menu hangs over the replace box.
    setOptionsOpen(false);
    showReplace(findRef, replaceRef, draft.flush);
  };
  const toggleReplace = () => {
    if (!replaceOpen) return openReplace();
    setOptionsOpen(false);
    useDataWorkspaceStore.getState().setSearch({ replaceOpen: false });
    findRef.current?.focus();
  };
  useFindShortcuts({ findInput: findRef, openReplace, next: nav.next, prev: nav.prev });

  // Ctrl+F reaches the find box with the options menu open: Escape there closes
  // the menu before it clears or closes find. The menu's own keys are its own.
  const onFindKeyCapture = (e: KeyboardEvent<HTMLElement>) => {
    if (isComposing(e) || e.key !== 'Escape' || !optionsOpen || !e.currentTarget.contains(e.target as Node)) return;
    e.preventDefault();
    e.stopPropagation();
    setOptionsOpen(false);
  };
  const toggleMode = (key: MatchModeKey) => {
    // Turned off, its badge goes away: the keyboard must not go with it.
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused.dataset.matchMode === key) findRef.current?.focus();
    toggleMatchMode(key);
  };
  // Alt+C / Alt+W / Alt+R from the find box, the replace box and the options
  // menu: React events pass through the menu's portal to here.
  const onFindKey = (e: KeyboardEvent<HTMLElement>) => {
    if (isComposing(e) || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const mode = MATCH_MODES.find((m) => m.code === e.code);
    if (!mode) return;
    e.preventDefault();
    e.stopPropagation();
    toggleMode(mode.key);
  };

  // Escape closed find: give the keyboard back to the grid, on the active row.
  const onFindClosed = () => {
    findRef.current?.blur();
    replaceRef.current?.blur();
    const { activeRowKey, requestFocus } = useDataWorkspaceStore.getState();
    if (activeRowKey) requestFocus({ rowKey: activeRowKey, align: 'auto' });
  };

  return (
    <ToolbarCompactContext.Provider value={compact}>
      <div
        className="shrink-0 border-b border-border bg-panel text-xs text-text-primary"
        role="group"
        aria-label={t('dataToolbar.aria')}
        data-data-toolbar
        data-compact={compact ? 'true' : undefined}
        data-testid="data-toolbar"
      >
        {/* One line: the find box gives way first (its own minimum is its
            controls + a short input), then the labels go; only a toolbar too
            narrow even for the icons wraps. */}
        <div
          ref={rowRef}
          className={`flex items-start gap-y-1 py-1.5 ${compact ? 'flex-wrap gap-x-0.5 px-1.5' : 'gap-x-2 px-3'}`}
          data-testid="data-toolbar-row"
        >
          <div
            className={`flex flex-col gap-1 ${stacked ? 'basis-full' : 'max-w-[420px] flex-1'}`}
            onKeyDownCapture={onFindKeyCapture}
            onKeyDown={onFindKey}
            data-toolbar-shrink
          >
            <FindBar
              view={view}
              nav={nav}
              draft={draft}
              inputRef={findRef}
              onClosed={onFindClosed}
              optionsOpen={optionsOpen}
              onOptionsOpenChange={setOptionsOpen}
              onToggleReplace={toggleReplace}
              onToggleMode={toggleMode}
            />
            {replaceOpen && (
              <ReplaceRow
                inputRef={replaceRef}
                editingBlocked={model.ctx.editingBlocked}
                matches={view.matches}
                busy={replace.busy}
                onReplaceOne={() => void replace.replaceOne()}
                previewOne={replace.previewOne}
                onSkip={nav.next}
                previewAll={replace.previewAll}
                onReplaceAll={() => void replace.replaceAll()}
                onClosed={onFindClosed}
              />
            )}
          </div>
          <RowTypeControl />
          <LinesPicker ctx={model.ctx} />
          <FilterMenu model={model} />
          <ColumnsMenu revealed={view.revealedColumns} />
          <TintMenu ctx={model.ctx} />
          <ViewMenu ctx={model.ctx} />
          <Button
            className="shrink-0 whitespace-nowrap"
            size="sm"
            disabled={model.ctx.editingBlocked}
            onClick={() => {
              // The table shows one Section: the new line starts in it (the
              // dialog says so, and lets the user change it), or it would be
              // hidden as soon as it is created.
              const scope = useDataWorkspaceStore.getState().filters.scope;
              const section = soleGroup(scope, lineGroups(model.ctx.project))?.group?.section;
              useUIStore.getState().openDialog('import', section ? { caveSectionId: section.id } : {});
            }}
            data-testid="data-add-line"
          >
            {t('dataWorkspace.addLine')}
          </Button>
          <MapToggle />
        </div>
        <FilterChips model={model} view={view} />
      </div>
    </ToolbarCompactContext.Provider>
  );
}
