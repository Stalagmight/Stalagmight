import type { ToolType } from '../store/uiStore';

export interface ToolGroupDef {
  id: string;
  tools: ToolType[];
  defaultTool: ToolType;
}

export const TOOL_GROUPS: ToolGroupDef[] = [
  { id: 'navigate', tools: ['pan', 'zoom'], defaultTool: 'pan' },
  { id: 'comment', tools: ['comment', 'move_comment'], defaultTool: 'comment' },
  { id: 'move', tools: ['move_segment', 'move_shot', 'move_station'], defaultTool: 'move_segment' },
];

export function getGroupForTool(tool: ToolType): ToolGroupDef | undefined {
  return TOOL_GROUPS.find((g) => g.tools.includes(tool));
}

/**
 * Whether a tool belongs to the navigate group (Pan / Zoom) - the group hidden
 * unless `map.controls.show_navigation_tools` is on (#409). Derived from the
 * group table rather than listing the tools again, so a tool added to the group
 * is covered without a second edit.
 */
export function isNavigationTool(tool: ToolType): boolean {
  return getGroupForTool(tool)?.id === 'navigate';
}

