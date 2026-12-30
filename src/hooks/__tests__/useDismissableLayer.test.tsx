import { cleanup, renderHook } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import type { RefObject } from 'react';
import { dismissExclusiveLayers, exclusiveLayerOpen } from '../exclusiveLayers';
import { useDismissableLayer } from '../useDismissableLayer';

/**
 * Contract this pins, in two layers.
 *
 * 1. (Relied on by Select's fix for #268) a scroll whose target is a `scrollSafe`
 *    element does NOT dismiss. Select marks the trigger's own scroll container
 *    scroll-safe so the focus-into-view scroll that opening triggers can't
 *    self-dismiss the dropdown.
 * 2. Of the rest, only scrolls that can actually MOVE the layer dismiss it: the page
 *    itself, and ancestors of the layer or its trigger. A scroll in an unrelated
 *    subtree is ignored - a map right-click used to close its own context menu
 *    because selecting the station scrolled the data table and the sections panel.
 */

const ref = <T extends HTMLElement>(el: T | null): RefObject<T | null> => ({ current: el });

describe('useDismissableLayer', () => {
  let panel: HTMLDivElement; // the trigger's scroll container
  let trigger: HTMLButtonElement;
  let dropdown: HTMLDivElement; // the portaled surface
  let onDismiss: MockInstance;

  beforeEach(() => {
    panel = document.createElement('div');
    trigger = document.createElement('button');
    panel.appendChild(trigger);
    dropdown = document.createElement('div');
    document.body.append(panel, dropdown);
    onDismiss = vi.fn();
  });

  afterEach(() => {
    panel.remove();
    dropdown.remove();
  });

  const mount = (scrollSafe?: HTMLElement[]) =>
    renderHook(() =>
      useDismissableLayer({
        open: true,
        onDismiss: onDismiss as unknown as () => void,
        contains: [ref(trigger), ref(dropdown)],
        ...(scrollSafe ? { scrollSafe: scrollSafe.map(ref) } : {}),
      }),
    );

  it('dismisses on a scroll of an ancestor outside the safe set', () => {
    mount([dropdown]);
    document.body.dispatchEvent(new Event('scroll')); // body is an ancestor of both refs
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('dismisses when the scroll is inside anchorScope, even though the layer is not', () => {
    // The DataTable header/connection menus: pinned to cursor coordinates and
    // rendered as a `position:fixed` SIBLING of the grid, so the grid scroll that
    // strands them contains neither the menu nor the page. Without anchorScope
    // the ancestor test cannot see this, and the menu floats over a header that
    // scrolled away.
    const panel = document.createElement('div');
    const scroller = document.createElement('div');
    panel.appendChild(scroller); // the grid, inside the panel
    panel.appendChild(dropdown); // the fixed menu, a sibling of the grid
    document.body.appendChild(panel);
    renderHook(() =>
      useDismissableLayer({
        open: true,
        onDismiss: onDismiss as unknown as () => void,
        contains: [ref(dropdown)],
        anchorScope: ref(panel),
      }),
    );
    scroller.dispatchEvent(new Event('scroll'));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    panel.remove();
  });

  it('ignores the late report of a scroll that ended before it opened', () => {
    renderHook(() =>
      useDismissableLayer({ open: true, onDismiss: onDismiss as unknown as () => void, contains: [ref(dropdown)], anchorScope: ref(panel), survivesUnrelatedScroll: true }),
    );
    panel.dispatchEvent(new Event('scroll'));
    expect(onDismiss).not.toHaveBeenCalled();
    panel.scrollTop = 33;
    panel.dispatchEvent(new Event('scroll'));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('survives an unrelated scroll once the host opts in', () => {
    // The map's context menu: it names the scroller that moves it, so a scroll
    // anywhere else leaves it correct. This is the property map right-clicks
    // depend on - but it must be ASKED for, see the default below.
    const elsewhere = document.createElement('div');
    document.body.appendChild(elsewhere);
    renderHook(() =>
      useDismissableLayer({
        open: true,
        onDismiss: onDismiss as unknown as () => void,
        contains: [ref(dropdown)],
        anchorScope: ref(null),
        survivesUnrelatedScroll: true,
      }),
    );
    elsewhere.dispatchEvent(new Event('scroll'));
    expect(onDismiss).not.toHaveBeenCalled();
    elsewhere.remove();
  });

  /**
   * The default is to CLOSE, and it has to be: a cursor-pinned layer holds
   * coordinates captured at click time with no trigger to re-measure against, so
   * an unrelated scroll can leave it floating over different content while its
   * actions still target what was under the cursor. That is how the GlobalView
   * recent-projects menu came to act on the wrong project after its own list
   * scrolled - it never opted in, and silently inherited "survive".
   */
  it('dismisses on an unrelated scroll by default', () => {
    const elsewhere = document.createElement('div');
    document.body.appendChild(elsewhere);
    mount([dropdown]);
    elsewhere.dispatchEvent(new Event('scroll'));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    elsewhere.remove();
  });

  it('does NOT dismiss when the trigger container is scroll-safe and it scrolls', () => {
    mount([dropdown, panel]); // Select's fix: trigger's scroll ancestor marked safe
    panel.dispatchEvent(new Event('scroll'));
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it('still dismisses on a window/page scroll even when the container is scroll-safe', () => {
    mount([dropdown, panel]);
    window.dispatchEvent(new Event('scroll')); // target is window, not an element ancestor
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('dismisses on resize', () => {
    mount([dropdown, panel]);
    window.dispatchEvent(new Event('resize'));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('dismisses on outside mousedown but not on inside mousedown', () => {
    mount([dropdown]);
    trigger.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    expect(onDismiss).not.toHaveBeenCalled();
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('does NOT dismiss on a mousedown inside a nested Select portal owned by a trigger in `contains` (#462)', () => {
    // A Select's dropdown portals to document.body, so it is never a descendant of
    // `contains` even when the Select's trigger lives inside this layer's own
    // content. `Select` links the two via `aria-controls` on the trigger pointing
    // at the listbox's id - mirror that wiring here rather than a bare unowned
    // listbox, which would pass even with the naive "any listbox" bug this guards.
    const nestedTrigger = document.createElement('button');
    nestedTrigger.setAttribute('aria-controls', 'nested-listbox');
    dropdown.appendChild(nestedTrigger); // dropdown is already inside `contains`
    mount([dropdown]);
    const nestedListbox = document.createElement('div');
    nestedListbox.id = 'nested-listbox';
    nestedListbox.setAttribute('role', 'listbox');
    const option = document.createElement('div');
    option.setAttribute('role', 'option');
    nestedListbox.appendChild(option);
    document.body.appendChild(nestedListbox);
    option.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    expect(onDismiss).not.toHaveBeenCalled();
    nestedListbox.remove();
  });

  it('DOES dismiss on a mousedown inside an unrelated listbox owned by a trigger outside `contains` (#462)', () => {
    // A listbox whose owning trigger is NOT part of this layer (e.g. an unrelated
    // widget elsewhere on the page, such as SectionsPanel's own role="listbox"
    // line list) must still count as a genuine outside click.
    mount([dropdown]);
    const elsewhereTrigger = document.createElement('button');
    elsewhereTrigger.setAttribute('aria-controls', 'unrelated-listbox');
    document.body.appendChild(elsewhereTrigger);
    const unrelatedListbox = document.createElement('div');
    unrelatedListbox.id = 'unrelated-listbox';
    unrelatedListbox.setAttribute('role', 'listbox');
    const option = document.createElement('div');
    option.setAttribute('role', 'option');
    unrelatedListbox.appendChild(option);
    document.body.appendChild(unrelatedListbox);
    option.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    elsewhereTrigger.remove();
    unrelatedListbox.remove();
  });

  it('attaches no listeners while closed', () => {
    renderHook(() =>
      useDismissableLayer({
        open: false,
        onDismiss: onDismiss as unknown as () => void,
        contains: [ref(trigger)],
      }),
    );
    window.dispatchEvent(new Event('scroll'));
    window.dispatchEvent(new Event('resize'));
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    expect(onDismiss).not.toHaveBeenCalled();
  });
});

describe('exclusive layers', () => {
  /** A trigger and its portaled surface; `host` holds the trigger. */
  function layer(host: HTMLElement = document.body, { exclusive = true, cursor = false } = {}) {
    const trigger = document.createElement('button');
    const surface = document.createElement('div');
    surface.tabIndex = -1;
    host.appendChild(trigger);
    document.body.appendChild(surface);
    const onDismiss = vi.fn();
    const contains = cursor ? [ref(surface)] : [ref(trigger), ref(surface)];
    const view = renderHook(
      ({ open }) => useDismissableLayer({ open, onDismiss, contains, exclusive, ...(cursor ? {} : { trigger: contains[0]! }) }),
      { initialProps: { open: false } },
    );
    return { trigger, surface, onDismiss, open: () => view.rerender({ open: true }), close: () => view.rerender({ open: false }) };
  }
  const press = (el: HTMLElement) => el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));

  afterEach(() => {
    cleanup();
    document.body.replaceChildren();
  });

  it('opening one dismisses the others, with no press on the page', () => {
    const [a, b, row] = [layer(), layer(), layer(document.body, { cursor: true })];
    a.open();
    b.open();
    expect(a.onDismiss).toHaveBeenCalledTimes(1);
    expect(b.onDismiss).not.toHaveBeenCalled();
    a.close();
    row.open();
    expect(b.onDismiss).toHaveBeenCalledTimes(1);
    b.close();
    a.open();
    expect(row.onDismiss).toHaveBeenCalledTimes(1);
  });

  it('leaves closed layers and those that did not opt in alone', () => {
    const pinned = layer(document.body, { exclusive: false });
    const closed = layer();
    const a = layer();
    pinned.open();
    closed.open();
    closed.close();
    a.open();
    expect(pinned.onDismiss).not.toHaveBeenCalled();
    expect(closed.onDismiss).not.toHaveBeenCalled();
    // A panel that did not opt in closes nothing either.
    pinned.close();
    pinned.open();
    expect(a.onDismiss).not.toHaveBeenCalled();
  });

  it('keeps every host of a nested layer, and closes its sibling', () => {
    const menu = layer();
    const column = layer(menu.surface);
    const operator = layer(menu.surface);
    const deep = layer(operator.surface);
    menu.open();
    column.open();
    operator.open();
    expect(column.onDismiss).toHaveBeenCalledTimes(1);
    column.close();
    deep.open();
    expect(menu.onDismiss).not.toHaveBeenCalled();
    expect(operator.onDismiss).not.toHaveBeenCalled();
    // A menu elsewhere closes the whole chain.
    layer().open();
    for (const l of [menu, operator, deep]) l.close();
    expect(menu.onDismiss).toHaveBeenCalledTimes(1);
    expect(operator.onDismiss).toHaveBeenCalledTimes(1);
    expect(deep.onDismiss).toHaveBeenCalledTimes(1);
  });

  it('a press in a nested surface is inside its hosts, outside its sibling', () => {
    const menu = layer();
    const column = layer(menu.surface);
    // Not in any listbox, as the search field of a Select.
    const search = document.createElement('input');
    column.surface.appendChild(search);
    menu.open();
    column.open();
    press(search);
    expect(menu.onDismiss).not.toHaveBeenCalled();
    expect(column.onDismiss).not.toHaveBeenCalled();
    press(menu.surface);
    expect(menu.onDismiss).not.toHaveBeenCalled();
    expect(column.onDismiss).toHaveBeenCalledTimes(1);
    press(document.body);
    expect(menu.onDismiss).toHaveBeenCalledTimes(1);
  });

  it('hands the keyboard of a closed surface to the new trigger, and takes it from nowhere else', () => {
    const grid = document.createElement('div');
    grid.tabIndex = 0;
    document.body.appendChild(grid);
    const row = layer(document.body, { cursor: true });
    // As the grid does: its menu gives the keyboard back to it.
    row.onDismiss.mockImplementation(() => grid.focus());
    const [a, b] = [layer(), layer()];
    row.open();
    row.surface.focus();
    a.open();
    row.close();
    expect(document.activeElement).toBe(a.trigger);
    grid.focus();
    b.open();
    expect(document.activeElement).toBe(grid);
  });

  it('closing them all gives the place the keyboard has afterwards', () => {
    const grid = document.createElement('div');
    grid.tabIndex = 0;
    document.body.appendChild(grid);
    const menu = layer();
    const nested = layer(menu.surface);
    const row = layer(document.body, { cursor: true });
    row.onDismiss.mockImplementation(() => grid.focus());
    expect(exclusiveLayerOpen()).toBe(false);
    menu.open();
    nested.open();
    expect(exclusiveLayerOpen()).toBe(true);
    // From the nested surface or its trigger: out to the host's own trigger.
    for (const from of [nested.surface, nested.trigger, menu.surface, menu.trigger]) {
      from.focus();
      expect(dismissExclusiveLayers()).toBe(menu.trigger);
    }
    // From elsewhere: there.
    grid.focus();
    expect(dismissExclusiveLayers()).toBe(grid);
    nested.close();
    menu.close();
    // From a menu pinned to the cursor: where it hands the keyboard back.
    row.open();
    row.surface.focus();
    expect(dismissExclusiveLayers()).toBe(grid);
  });
});
