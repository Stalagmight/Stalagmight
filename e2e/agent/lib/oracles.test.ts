/**
 * Unit tests for the leftover-temp oracle's filename match. The sweep only
 * reports what this predicate selects, so a staging pattern it cannot see is a
 * silently-passing `check_problems` (issues #270, #890).
 */
import { describe, expect, it } from 'vitest';
import { isLeftoverTempName } from './oracles';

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

  it('matches export atomic staging files (#570)', () => {
    const uuid32 = '0123456789abcdef0123456789abcdef';
    expect(isLeftoverTempName(`.cave.tmlu.${uuid32}.stalagmight-export.tmp`)).toBe(true);
    expect(isLeftoverTempName(`.map.svg.${uuid32}.stalagmight-export.tmp`)).toBe(true);
    // Dotfile export targets keep their leading dot after the staging prefix.
    expect(isLeftoverTempName(`..hidden.tmlu.${uuid32}.stalagmight-export.tmp`)).toBe(true);
    // Must carry the leading dot, non-empty name, and 32 lowercase hex digits.
    expect(isLeftoverTempName(`cave.tmlu.${uuid32}.stalagmight-export.tmp`)).toBe(false);
    expect(isLeftoverTempName(`.${uuid32}.stalagmight-export.tmp`)).toBe(false);
    expect(isLeftoverTempName('.cave.tmlu.notauuid.stalagmight-export.tmp')).toBe(false);
  });

  it('matches SpeleoDB cache owner, push snapshot, and backup-restore staging files', () => {
    expect(isLeftoverTempName('owner.json.tmp')).toBe(true);
    expect(isLeftoverTempName('notes.json.tmp')).toBe(false);
    expect(isLeftoverTempName('.speleodb-push-a1B2c3.stalx')).toBe(true);
    expect(isLeftoverTempName('.cave.stalx.restore-Ab12Cd.stalx')).toBe(true);
    expect(isLeftoverTempName('.cave.stalx.pre-restore.previous-Xy98Za')).toBe(true);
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
