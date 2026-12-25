/** Whose write lock it is, one rule for every writer of the link state (#840 S3). */
import { describe, expect, it } from 'vitest';
import { NO_LOCK_HOLDER, refusingHolder, reportedHolder, withHolderFor } from '../speleoLockHolder';
import type { SpeleoLinkState } from '../../store/speleoStore';

const ME = 'me@example.com';
const OTHER = 'other@example.com';

describe('a holder SpeleoDB reported', () => {
  it.each([
    ['our own address', ME, ME, { lockHolder: ME, lockedByOther: false }],
    ['our own address in another case', 'ME@Example.COM', ME, { lockHolder: 'ME@Example.COM', lockedByOther: false }],
    ['our own address with blanks around it', ` ${ME} `, ME, { lockHolder: ` ${ME} `, lockedByOther: false }],
    ['another account', OTHER, ME, { lockHolder: OTHER, lockedByOther: true }],
    ['a holder while our address is not known', ME, null, { lockHolder: ME, lockedByOther: true }],
    ['a holder while our address is blank', OTHER, ' ', { lockHolder: OTHER, lockedByOther: true }],
    ['nobody', null, ME, NO_LOCK_HOLDER],
    ['a blank holder', ' ', ME, NO_LOCK_HOLDER],
    ['nobody, to nobody', null, null, NO_LOCK_HOLDER],
  ] as const)('%s', (_name, holder, me, fields) => {
    expect(reportedHolder(holder, me)).toEqual(fields);
  });
});

describe('a holder that refused us the lock', () => {
  it.each([
    ['names us: not another editor', 'ME@example.com', OTHER, ME, { lockHolder: 'ME@example.com', lockedByOther: false }],
    ['names another', OTHER, null, ME, { lockHolder: OTHER, lockedByOther: true }],
    ['names nobody: another until verified', null, null, ME, { lockHolder: null, lockedByOther: true }],
    ['names nobody, another was last known: kept', null, OTHER, ME, { lockHolder: OTHER, lockedByOther: true }],
    ['names nobody, we were last known: never shown as the editor', null, ME, ME, { lockHolder: null, lockedByOther: true }],
    ['is blank: the same as nobody', '  ', ME, ME, { lockHolder: null, lockedByOther: true }],
  ] as const)('%s', (_name, holder, lastKnown, me, fields) => {
    expect(refusingHolder(holder, lastKnown, me)).toEqual(fields);
  });
});

describe('our address learned after the holder was stored', () => {
  const link = (fields: Partial<SpeleoLinkState>) => ({ editState: 'read-only', ...NO_LOCK_HOLDER, ...fields }) as SpeleoLinkState;

  it('turns our own lock back into ours, and another account\'s into another\'s', () => {
    expect(withHolderFor(link({ lockHolder: ME, lockedByOther: true }), ME).lockedByOther).toBe(false);
    expect(withHolderFor(link({ lockHolder: OTHER, lockedByOther: false }), ME).lockedByOther).toBe(true);
  });

  it.each([
    ['the answer is the same', link({ lockHolder: OTHER, lockedByOther: true })],
    ['a refusal named nobody', link({ lockHolder: null, lockedByOther: true })],
    ['this session is editing', link({ editState: 'editing', lockHolder: OTHER })],
  ])('keeps the very same link when %s', (_name, before) => {
    expect(withHolderFor(before, ME)).toBe(before);
  });
});
