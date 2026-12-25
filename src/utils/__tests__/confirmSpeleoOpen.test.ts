import { beforeEach, expect, it, vi } from 'vitest';
import { confirmSpeleoFileOpen } from '../confirmSpeleoOpen';
import { useSpeleoStore } from '../../store/speleoStore';
import type { SpeleoProjectSummary } from '../../types/ipc.generated';

const mocks = vi.hoisted(() => ({ confirm: vi.fn(), invoke: vi.fn() }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ confirm: mocks.confirm }));
vi.mock('../ipc', () => ({ invokeIpc: mocks.invoke }));
const project: SpeleoProjectSummary = {
  id: 'synthetic', name: 'Synthetic', permission: 'READ_AND_WRITE',
  lock_holder: 'editor@example.com', type_tag: 'STALAGMIGHT', latest_commit_sha: null,
};
beforeEach(() => {
  mocks.confirm.mockReset();
  mocks.invoke.mockReset();
});
it('retains local metadata preflight without showing an advance lock warning', async () => {
  mocks.invoke.mockResolvedValue({ project, verification: 'unavailable' });
  expect(await confirmSpeleoFileOpen('/synthetic.stalx', () => true, true)).toBe(true);
  expect(mocks.invoke).toHaveBeenCalledWith('speleodb_project_access_at', { path: '/synthetic.stalx', localOnly: true });
  expect(mocks.confirm).not.toHaveBeenCalled();
});
it('ends the edit session on screen when a verified answer says its lock is gone (#840 S2)', async () => {
  const link = { editState: 'editing' };
  const refreshLinkStatus = vi.fn(async () => {});
  useSpeleoStore.setState({
    link: link as never, remoteProjectId: project.id, refreshLinkStatus,
    session: { loggedIn: true, userEmail: 'me@example.com', endpoint: 'https://x/' },
  });
  mocks.invoke.mockResolvedValue({ project: { ...project, lock_holder: null }, verification: 'unavailable' });
  await confirmSpeleoFileOpen('/synthetic.stalx');
  expect(refreshLinkStatus, 'nobody was asked').not.toHaveBeenCalled();
  mocks.invoke.mockResolvedValue({ project, verification: 'verified' });
  await confirmSpeleoFileOpen('/synthetic.stalx');
  expect(refreshLinkStatus).toHaveBeenCalledTimes(1);
});
it('suppresses a probe that lost request ownership', async () => {
  mocks.invoke.mockResolvedValue({ project });
  expect(await confirmSpeleoFileOpen('/synthetic.stalx', () => false)).toBe(false);
});
