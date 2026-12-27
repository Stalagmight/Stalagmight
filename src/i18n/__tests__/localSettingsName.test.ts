import { describe, expect, it } from 'vitest';
import i18n from '../index';
import en from '../locales/en.json';

/**
 * The dialog that holds one project's own settings is called "Local settings"
 * (#891). Its code name is still `project-settings`, so copy that points the
 * user at it can drift back to "Project Settings", a name nothing on screen has.
 */
const NAME = 'Local settings';

/** Names the project's settings on the SpeleoDB server, not this dialog (nothing draws it today). */
const OTHER_PLACES = ['speleodb.projectDialog.open'];

function strings(node: unknown, path: string): [string, string][] {
  if (typeof node === 'string') return [[path, node]];
  if (typeof node !== 'object' || node === null) return [];
  return Object.entries(node).flatMap(([key, child]) => strings(child, path ? `${path}.${key}` : key));
}

describe('the Local settings dialog has one name', () => {
  it.each(['singleView.menu.projectSettings', 'detailPanel.projectSettings.open', 'dialogs.projectSettings.title'])(
    '%s is that name',
    (key) => expect(i18n.t(key)).toBe(NAME),
  );

  it.each(['settings.validation.defaultsNote', 'map.issueScale.note', 'dialogs.projectSettings.saveFailed'])(
    '%s calls it that',
    (key) => expect(i18n.t(key)).toContain(NAME),
  );

  it('no string calls it "Project Settings"', () => {
    const stale = strings(en, '').filter(([key, text]) => /project settings/i.test(text) && !OTHER_PLACES.includes(key));
    expect(stale).toEqual([]);
  });
});
