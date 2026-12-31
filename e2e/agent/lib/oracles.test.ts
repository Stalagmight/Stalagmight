/**
 * Unit tests for the leftover-temp oracle's filename match. The sweep only
 * reports what this predicate selects, so a staging suffix it cannot see is a
 * silently-passing `check_problems` (issue #270): the SpeleoDB dump extract
 * stages at `<file>.download.tmp`, which is NOT `.stalx.tmp`, in exactly the
 * directory the oracle scans.
 */
import { describe, expect, it } from 'vitest';
import { isLeftoverTempName } from './oracles';

describe('isLeftoverTempName', () => {
  it('matches the atomic-save staging file (core/save.rs)', () => {
    expect(isLeftoverTempName('project.stalx.tmp')).toBe(true);
  });

  it('matches the SpeleoDB dump staging file (speleodb/dump.rs)', () => {
    // download_temp_path() appends to the WHOLE file name, so the `.stalx` stays
    // in the middle and the name does not end in `.stalx.tmp`.
    expect(isLeftoverTempName('project.stalx.download.tmp')).toBe(true);
  });

  it.each([
    '.stalagmight-wY50en.tmp',
    '.speleodb-Xa7fL9.tmp',
    '.stalagmight-probe-FW6vC2',
    '.stalagmight-sidecars-4msBC7',
    '.stalagmight-backup-7nJK10.tmp',
    'cave.stalx-journal.set-aside',
    'cave.stalx-wal.set-aside',
    'cave.stalx-shm.set-aside',
    'snapshot.stalx.vacuum.tmp',
    '.survey.tml.345b589ef59c4088b145704ac9c151c8.stalagmight-export.tmp',
  ])('detects an interrupted operation at %s', (name) => {
    expect(isLeftoverTempName(name)).toBe(true);
  });

  it('ignores the project itself and unrelated neighbours', () => {
    expect(isLeftoverTempName('project.stalx')).toBe(false);
    expect(isLeftoverTempName('project.tml')).toBe(false);
    expect(isLeftoverTempName('notes.txt')).toBe(false);
    // A bare `.tmp` from something else is not ours to report.
    expect(isLeftoverTempName('scratch.tmp')).toBe(false);
    expect(isLeftoverTempName('.stalagmight-notes')).toBe(false);
    expect(isLeftoverTempName('other.set-aside')).toBe(false);
    expect(isLeftoverTempName('project.stalx-wal')).toBe(false);
  });
});
