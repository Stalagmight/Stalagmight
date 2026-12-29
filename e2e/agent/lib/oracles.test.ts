/**
 * Unit tests for the leftover-temp oracle's filename match. The sweep only
 * reports what this predicate selects, so a staging pattern it cannot see is a
 * silently-passing `check_problems`.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import type { Browser } from 'webdriverio';
import { fullSweep, isLeftoverTempName, newOracleState, type OracleTarget } from './oracles';

describe('isLeftoverTempName', () => {
  it('matches legacy atomic-save and SpeleoDB staging suffixes', () => {
    expect(isLeftoverTempName('project.stalx.tmp')).toBe(true);
    // Legacy 0.6.0 SpeleoDB dump extract and SQLite vacuum snapshots.
    expect(isLeftoverTempName('project.stalx.download.tmp')).toBe(true);
    expect(isLeftoverTempName('snapshot.stalx.vacuum.tmp')).toBe(true);
  });

  it('matches stalx_v2::write_atomic_slices unique sibling temp files', () => {
    expect(isLeftoverTempName('project.stalx.12345.0.a1b2c3d4.tmp')).toBe(true);
    expect(isLeftoverTempName('churn.stalx.4242.9999999999.00000000.tmp')).toBe(true);
    expect(isLeftoverTempName('cave.stalx.4294967295.18446744073709551615.ffffffff.tmp')).toBe(true);
    // Long filenames get clamped to <= 255 UTF-8 bytes, truncating `.stalx` off the prefix.
    const suffix = '.12345.0.a1b2c3d4.tmp';
    const clampedPrefix = 'a'.repeat(255 - suffix.length);
    expect(isLeftoverTempName(`${clampedPrefix}${suffix}`)).toBe(true);
    // Multi-byte UTF-8 boundary clamping can leave 252-254 bytes.
    const utf8Prefix = '\u00e9'.repeat(Math.floor((255 - suffix.length) / 2));
    expect(isLeftoverTempName(`${utf8Prefix}${suffix}`)).toBe(true);
  });

  it('rejects malformed or out-of-range unique atomic temp lookalikes', () => {
    // Leading zeros fail atomic.rs's canonical `format!("{pid}.{seq}.{tag:08x}")` check.
    expect(isLeftoverTempName('project.stalx.01234.0.a1b2c3d4.tmp')).toBe(false);
    expect(isLeftoverTempName('project.stalx.1234.00.a1b2c3d4.tmp')).toBe(false);
    // Uppercase or wrong-length hex tag.
    expect(isLeftoverTempName('project.stalx.1234.0.A1B2C3D4.tmp')).toBe(false);
    expect(isLeftoverTempName('project.stalx.1234.0.a1b2c3d.tmp')).toBe(false);
    expect(isLeftoverTempName('project.stalx.1234.0.a1b2c3d4e.tmp')).toBe(false);
    // PID > u32::MAX or seq > u64::MAX.
    expect(isLeftoverTempName('project.stalx.4294967296.0.a1b2c3d4.tmp')).toBe(false);
    expect(isLeftoverTempName('project.stalx.1234.18446744073709551616.a1b2c3d4.tmp')).toBe(false);
    // Exceeds MAX_COMPONENT_BYTES (255 UTF-8 bytes).
    const suffix = '.12345.0.a1b2c3d4.tmp';
    expect(isLeftoverTempName(`${'a'.repeat(256 - suffix.length)}${suffix}`)).toBe(false);
    // Empty prefix.
    expect(isLeftoverTempName('.12345.0.a1b2c3d4.tmp')).toBe(false);
    // Config writer's 16-hex nonce is not an 8-hex stalx_v2 sibling.
    expect(isLeftoverTempName('config.toml.12345.0.0123456789abcdef.tmp')).toBe(false);
  });

  it('matches export atomic staging files', () => {
    const uuid32 = '0123456789abcdef0123456789abcdef';
    expect(isLeftoverTempName(`.cave.tmlu.${uuid32}.stalagmight-export.tmp`)).toBe(true);
    expect(isLeftoverTempName(`.map.svg.${uuid32}.stalagmight-export.tmp`)).toBe(true);
    // Dotfile export targets keep their leading dot after the staging prefix.
    expect(isLeftoverTempName(`..hidden.tmlu.${uuid32}.stalagmight-export.tmp`)).toBe(true);
    // POSIX filenames containing newlines still match.
    expect(isLeftoverTempName(`.cave\nname.tmlu.${uuid32}.stalagmight-export.tmp`)).toBe(true);
    expect(isLeftoverTempName('cave\nname.stalx.4242.0.a1b2c3d4.tmp')).toBe(true);
    // Must carry the leading dot, non-empty name, and 32 lowercase hex digits.
    expect(isLeftoverTempName(`cave.tmlu.${uuid32}.stalagmight-export.tmp`)).toBe(false);
    expect(isLeftoverTempName(`.${uuid32}.stalagmight-export.tmp`)).toBe(false);
    expect(isLeftoverTempName('.cave.tmlu.notauuid.stalagmight-export.tmp')).toBe(false);
  });

  it('matches SpeleoDB cache owner, push snapshot, backup-restore, and set-aside sidecar files', () => {
    expect(isLeftoverTempName('owner.json.tmp')).toBe(true);
    expect(isLeftoverTempName('notes.json.tmp')).toBe(false);
    expect(isLeftoverTempName('.speleodb-push-a1B2c3.stalx')).toBe(true);
    expect(isLeftoverTempName('.cave.stalx.restore-Ab12Cd.stalx')).toBe(true);
    expect(isLeftoverTempName('.cave.stalx.pre-restore.previous-Xy98Za')).toBe(true);
    expect(isLeftoverTempName('cave.stalx-journal.set-aside')).toBe(true);
    expect(isLeftoverTempName('cave.stalx-wal.set-aside')).toBe(true);
    expect(isLeftoverTempName('cave.stalx-shm.set-aside')).toBe(true);
    expect(isLeftoverTempName('cave.stalx.set-aside')).toBe(false);
  });

  it('ignores the project itself, legitimate backups, and unrelated neighbours', () => {
    expect(isLeftoverTempName('project.stalx')).toBe(false);
    expect(isLeftoverTempName('project.stalx.backup')).toBe(false);
    expect(isLeftoverTempName('project.stalx.pre-restore')).toBe(false);
    expect(isLeftoverTempName('project.tml')).toBe(false);
    expect(isLeftoverTempName('notes.txt')).toBe(false);
    // Unrelated `.tmp` files from other tools are not ours to report.
    expect(isLeftoverTempName('scratch.tmp')).toBe(false);
    expect(isLeftoverTempName('project.12345.tmp')).toBe(false);
    expect(isLeftoverTempName('project.12345.0.tmp')).toBe(false);
  });
});

describe('fullSweep leftover-temp probe', () => {
  it('reads project.file_path from projectStore and flags stranded staging siblings', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oracles-full-sweep-'));
    try {
      const projectFile = path.join(dir, 'cave.stalx');
      fs.writeFileSync(projectFile, '');
      fs.writeFileSync(path.join(dir, 'cave.stalx.4242.0.a1b2c3d4.tmp'), '');
      fs.writeFileSync(path.join(dir, '.cave.tmlu.0123456789abcdef0123456789abcdef.stalagmight-export.tmp'), '');
      fs.writeFileSync(path.join(dir, 'scratch.tmp'), '');

      const readPaths: Array<string | null> = [];
      const browser = {
        execute: vi.fn(async (_fn: unknown, _storeKey?: string, dotPath?: string | null) => {
          if (typeof dotPath === 'string' || dotPath === null) {
            readPaths.push(dotPath);
            return { value: dotPath === 'project.file_path' ? projectFile : undefined, truncated: false };
          }
          return { errorBoundary: false };
        }),
        executeAsync: vi.fn(async (_fn: unknown, ...args: unknown[]) => {
          const cmd = args[0];
          if (cmd === 'get_recent_logs_since') return { ok: true, value: { entries: [], latest_seq: 0, dropped: false } };
          if (cmd === 'get_memory_stats') return { ok: true, value: { total_rss_kb: 1024, webkit_processes: [], backend: { rss_kb: 512 } } };
          return { ok: true, value: { errorBoundary: false } };
        }),
      } as unknown as Browser;

      const target: OracleTarget = {
        browser,
        exclusive: (fn) => fn(),
        findCrashMarkers: () => [],
      };

      const findings = await fullSweep(target, newOracleState());
      expect(readPaths).toContain('project.file_path');
      const tempFindings = findings.filter((f) => f.kind === 'leftover-temp');
      expect(tempFindings).toHaveLength(1);
      const detail = tempFindings[0]?.detail as { dir: string; leftovers: string[] };
      expect(detail.dir).toBe(dir);
      expect([...detail.leftovers].sort()).toEqual([
        '.cave.tmlu.0123456789abcdef0123456789abcdef.stalagmight-export.tmp',
        'cave.stalx.4242.0.a1b2c3d4.tmp',
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
