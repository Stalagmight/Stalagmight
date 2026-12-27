/**
 * #840 S6: `lock_claimed_here` is the signed-in account's claim. The project list
 * can be the same for two accounts, so the id set alone would keep the first one's
 * "You are editing" on the second one's locks.
 */
import { expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';

const invokeIpcMock = vi.hoisted(() => vi.fn());
vi.mock('../../utils/ipc', () => ({ invokeIpc: invokeIpcMock }));

import { useSpeleoLocalStates } from '../useSpeleoLocalStates';
import { useSpeleoStore } from '../../store/speleoStore';

const state = (claimed: boolean) => ({
  'p-1': { has_local_copy: true, has_unpushed_edits: false, last_edit_at: null, is_open: false, state_unknown: false, lock_claimed_here: claimed },
});

it('asks again for the same projects when another account signs in', async () => {
  invokeIpcMock.mockResolvedValueOnce(state(true)).mockResolvedValue(state(false));
  const { result } = renderHook(() => useSpeleoLocalStates(['p-1']));
  await waitFor(() => expect(result.current.states['p-1']?.lock_claimed_here).toBe(true));
  act(() => useSpeleoStore.getState().setSessionFromLogin({ user_email: 'second@example.com', endpoint: 'https://speleodb.example' }));
  expect(result.current).toMatchObject({ loaded: false, states: {} });
  await waitFor(() => expect(result.current.states['p-1']?.lock_claimed_here).toBe(false));
});
