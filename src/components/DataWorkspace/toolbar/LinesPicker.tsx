/**
 * The Lines button: which lines the table shows, picked by Section or one by
 * one in its menu (`LinesMenu`). Filtered to one Section, the button carries
 * its name. Alt+L opens the menu from anywhere in Data; Escape then goes back
 * to where the keyboard was.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useDataWorkspaceStore } from '../store';
import type { DataModelCtx } from '../types';
import { isScreenBusy, useUIStore } from '../../../store/uiStore';
import { takesText } from '../isTypingTarget';
import { dismissExclusiveLayers, otherDropdownOpen } from '../../../hooks/exclusiveLayers';
import { LinesIcon } from '../../common/icons';
import { elideMiddle } from '../model/elideMiddle';
import { lineGroups, resolveScope } from '../model/lineScope';
import { LinesMenu } from './LinesMenu';
import { ToolbarMenu } from './ToolbarMenu';
import { groupName, soleGroup } from './scopeText';

export const LINES_MENU_WIDTH = 340;
/** Graphemes of a Section's name on the button before its middle gives way. */
const BUTTON_NAME_MAX = 20;

/** Open on Alt+L while Data has the screen, in place of any menu of the
 *  workspace. A text field keeps the key: Option+L types a character on a Mac. */
function useLinesShortcut(open: () => void): void {
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== 'KeyL' || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || takesText(e.target)) return;
      const ui = useUIStore.getState();
      if (ui.appMode !== 'data' || isScreenBusy(ui) || otherDropdownOpen()) return;
      e.preventDefault();
      e.stopPropagation();
      openRef.current();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
}

export function LinesPicker({ ctx }: { ctx: DataModelCtx }) {
  const { t } = useTranslation();
  const scope = useDataWorkspaceStore((s) => s.filters.scope);
  const [open, setOpen] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [rowCount, setRowCount] = useState(0);
  const groups = useMemo(() => lineGroups(ctx.project), [ctx.project]);
  const total = ctx.data.lines.length;
  const shown = useMemo(
    () => (scope === null ? null : resolveScope(scope, ctx.project).shown),
    [scope, ctx.project],
  );
  const shownCount = shown?.size ?? total;
  const sole = soleGroup(scope, groups)?.group;

  // Where the keyboard was when Alt+L opened the menu.
  const openedFrom = useRef<HTMLElement | null>(null);
  const setOpenByHand = (on: boolean) => {
    openedFrom.current = null;
    setOpen(on);
  };
  useLinesShortcut(() => {
    if (open) return;
    openedFrom.current = dismissExclusiveLayers();
    setOpen(true);
  });

  return (
    <ToolbarMenu
      testId="data-lines-button"
      menuTestId="data-lines-menu"
      icon={<LinesIcon size={14} />}
      label={
        scope === null
          ? t('dataToolbar.lines.button')
          : sole
            ? elideMiddle(groupName(t, sole), BUTTON_NAME_MAX)
            : t('dataToolbar.lines.buttonCount', { shown: shownCount, total })
      }
      compactLabel={scope === null ? undefined : <span className="tabular-nums">{`${shownCount}/${total}`}</span>}
      title={t('dataToolbar.lines.title', { shortcut: t('dataWorkspace.shortcuts.lines') })}
      active={scope !== null}
      width={LINES_MENU_WIDTH}
      maxHeightCap={480}
      remeasureKey={rowCount}
      open={open}
      onOpenChange={setOpenByHand}
      scrollRef={listRef}
      initialFocus={searchRef}
    >
      {(close) => (
        <LinesMenu
          ctx={ctx}
          groups={groups}
          scope={scope}
          shown={shown}
          listRef={listRef}
          searchRef={searchRef}
          onRowCount={setRowCount}
          close={close}
          openedFrom={openedFrom.current}
        />
      )}
    </ToolbarMenu>
  );
}
