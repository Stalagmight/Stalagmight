/**
 * The open layers that share the screen only with their hosts: opening one
 * closes every other, except the layers its trigger sits in. A `Select` in the
 * Filter menu keeps Filter open and closes the `Select` beside it.
 * `useDismissableLayer({ exclusive: true })` is the way in.
 */
import type { RefObject } from 'react';

export type ElementRef = RefObject<HTMLElement | null>;

/** Read at event time: the refs behind `current` follow the owner's renders. */
export interface ExclusiveLayer {
  contains: RefObject<ElementRef[]>;
  /** What opened it. A layer pinned to the cursor has none, and so no host. */
  trigger: RefObject<ElementRef | undefined>;
  dismiss: () => void;
}

const openLayers = new Set<ExclusiveLayer>();

/**
 * Is `node` in one of `refs`, or in a surface portaled out of them?
 *
 * A dropdown opened from inside a menu renders into `document.body`, so the DOM
 * does not tell whose it is. Its trigger does: that of an open layer, or the
 * element whose `aria-controls` names the listbox. Any other listbox is outside.
 */
export function isInside(refs: ElementRef[], node: Node | null): boolean {
  if (node === null) return false;
  if (refs.some((r) => r.current?.contains(node))) return true;
  for (const layer of openLayers) {
    const trigger = layer.trigger.current?.current ?? null;
    if (trigger === null || trigger.contains(node)) continue;
    if (layer.contains.current?.some((r) => r.current?.contains(node)) && isInside(refs, trigger)) return true;
  }
  const listbox = node instanceof Element ? node.closest('[role="listbox"]') : null;
  if (listbox === null || !listbox.id) return false;
  const owner = document.querySelector(`[aria-controls="${listbox.id}"]`);
  return owner !== null && refs.some((r) => r.current?.contains(owner));
}

/** Is `node` on what the layer shows? On its trigger it outlives the layer. */
function onSurface(layer: ExclusiveLayer, node: Node): boolean {
  if (layer.trigger.current?.current?.contains(node)) return false;
  return layer.contains.current?.some((r) => r.current?.contains(node)) === true;
}

/** Add an opening layer and close the others. Returns its removal. */
export function openExclusiveLayer(layer: ExclusiveLayer): () => void {
  const trigger = layer.trigger.current?.current ?? null;
  const active = document.activeElement;
  let heldKeyboard = false;
  for (const other of [...openLayers]) {
    if (trigger !== null && isInside(other.contains.current ?? [], trigger)) continue;
    if (active !== null && onSurface(other, active)) heldKeyboard = true;
    other.dismiss();
  }
  // Even where the closed layer put it back in the table behind.
  if (heldKeyboard) trigger?.focus({ preventScroll: true });
  openLayers.add(layer);
  return () => void openLayers.delete(layer);
}

/**
 * Close them all. Returns the place the keyboard has once they are gone: where
 * it is, or, from the surface of one, the trigger of the outermost.
 */
export function dismissExclusiveLayers(): HTMLElement | null {
  const layers = [...openLayers];
  let place = document.activeElement;
  let inner = place;
  while (inner !== null) {
    const at = inner;
    const layer = layers.find((l) => onSurface(l, at));
    if (!layer) break;
    inner = layer.trigger.current?.current ?? null;
    place = inner;
  }
  for (const layer of layers) layer.dismiss();
  // A menu pinned to the cursor has no trigger; it hands the keyboard back itself.
  place ??= document.activeElement;
  return place instanceof HTMLElement ? place : null;
}

/** Is one open? What opens by itself, on a hover, waits for its turn. */
export function exclusiveLayerOpen(): boolean {
  return openLayers.size > 0;
}

/** A dropdown is open that opening an exclusive layer would leave open. */
export function otherDropdownOpen(): boolean {
  const surfaces = [...openLayers].flatMap((layer) => (layer.contains.current ?? []).map((r) => r.current));
  return [...document.querySelectorAll('[data-dropdown-open]')].some(
    (el) => !surfaces.some((s) => s !== null && (s.contains(el) || el.contains(s))),
  );
}
