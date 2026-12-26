import { afterEach, describe, expect, it } from 'vitest';
import '../../i18n';
import { editingBlockedNoticeNow } from '../useEditingBlocked';
import { useSpeleoStore } from '../../store/speleoStore';
import { useUIStore, type AppMode } from '../../store/uiStore';

const notice = (appMode: AppMode, geometryMode: 'measured' | 'closureAdjusted') => {
  useSpeleoStore.setState({ link: null, projectLinkKind: 'local' } as never);
  useUIStore.setState({ appMode, geometryMode });
  return editingBlockedNoticeNow();
};

describe('why an edit is refused', () => {
  afterEach(() => useUIStore.setState({ appMode: 'survey', geometryMode: 'measured' }));

  it('names the view in the modes that edit, and the mode in the ones that never do', () => {
    expect(notice('survey', 'closureAdjusted')).toMatch(/^Closures Computed View is read-only/);
    expect(notice('data', 'closureAdjusted')).toMatch(/^Closures Computed View is read-only/);
    expect(notice('plan', 'measured')).toMatch(/^This mode is read-only/);
    expect(notice('data', 'measured')).toBeNull();
  });
});
