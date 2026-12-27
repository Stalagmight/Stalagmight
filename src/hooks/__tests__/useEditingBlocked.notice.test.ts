/** Why editing is off names what to change: the view where the mode edits (Survey, Data), else the mode. */
import { afterEach, describe, expect, it } from 'vitest';
import i18n from '../../i18n';
import { useSpeleoStore } from '../../store/speleoStore';
import { useUIStore, type AppMode } from '../../store/uiStore';
import { editingBlockedNoticeNow } from '../useEditingBlocked';

const initial = useUIStore.getState();
afterEach(() => useUIStore.setState(initial, true));

describe('editingBlockedNoticeNow', () => {
  it.each<[AppMode, string]>([
    ['survey', 'editGate.readOnlyViewNotice'],
    ['data', 'editGate.readOnlyViewNotice'],
    ['plan', 'editGate.readOnlyModeNotice'],
  ])('in %s with the Closures Computed View on', (appMode, key) => {
    useSpeleoStore.setState({ projectLinkKind: 'local', link: null } as never);
    useUIStore.setState({ appMode, geometryMode: 'closureAdjusted' } as never);
    expect(editingBlockedNoticeNow()).toBe(i18n.t(key));
  });
});
