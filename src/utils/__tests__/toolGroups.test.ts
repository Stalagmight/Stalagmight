import { describe, it, expect } from 'vitest';
import {
  TOOL_GROUPS,
  getGroupForTool,
  isNavigationTool,
} from '../toolGroups';

// ---------------------------------------------------------------------------
// TOOL_GROUPS constant
// ---------------------------------------------------------------------------

describe('TOOL_GROUPS', () => {
  it('contains navigate and move groups', () => {
    const ids = TOOL_GROUPS.map((g) => g.id);
    expect(ids).toContain('navigate');
    expect(ids).toContain('move');
  });

  it('navigate group contains pan and zoom', () => {
    const nav = TOOL_GROUPS.find((g) => g.id === 'navigate')!;
    expect(nav.tools).toContain('pan');
    expect(nav.tools).toContain('zoom');
    expect(nav.defaultTool).toBe('pan');
  });

  it('move group contains move_segment, move_shot, move_station', () => {
    const move = TOOL_GROUPS.find((g) => g.id === 'move')!;
    expect(move.tools).toContain('move_segment');
    expect(move.tools).toContain('move_shot');
    expect(move.tools).toContain('move_station');
    expect(move.defaultTool).toBe('move_segment');
  });
});

// ---------------------------------------------------------------------------
// getGroupForTool
// ---------------------------------------------------------------------------

describe('getGroupForTool', () => {
  it('returns navigate group for pan', () => {
    const group = getGroupForTool('pan');
    expect(group).toBeDefined();
    expect(group!.id).toBe('navigate');
  });

  it('returns navigate group for zoom', () => {
    const group = getGroupForTool('zoom');
    expect(group).toBeDefined();
    expect(group!.id).toBe('navigate');
  });

  it('returns move group for move_station', () => {
    const group = getGroupForTool('move_station');
    expect(group).toBeDefined();
    expect(group!.id).toBe('move');
  });

  it('returns undefined for standalone tools', () => {
    expect(getGroupForTool('select')).toBeUndefined();
    expect(getGroupForTool('merge')).toBeUndefined();
    expect(getGroupForTool('measure')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// isNavigationTool (#409)
// ---------------------------------------------------------------------------

describe('isNavigationTool', () => {
  it('returns true for the navigate group members', () => {
    expect(isNavigationTool('pan')).toBe(true);
    expect(isNavigationTool('zoom')).toBe(true);
  });

  it('returns false for every other tool, grouped or standalone', () => {
    expect(isNavigationTool('select')).toBe(false);
    expect(isNavigationTool('measure')).toBe(false);
    expect(isNavigationTool('merge')).toBe(false);
    // move_station and comment ARE grouped - just not in the navigate group, which
    // is the distinction the toolbar filter hangs on.
    expect(isNavigationTool('move_station')).toBe(false);
    expect(isNavigationTool('comment')).toBe(false);
  });
});
