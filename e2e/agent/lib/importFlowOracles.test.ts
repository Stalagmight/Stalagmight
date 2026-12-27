/**
 * The pure half of `import-dialog-fuzz`'s FLOW oracles.
 *
 * Every F-check is a decision over two sets of numbers, and the scenario that
 * feeds them needs a live app, a corpus and twenty minutes - so the branch
 * structure is pinned here instead: what each oracle fails on, and what it
 * deliberately lets past.
 *
 * The case worth naming is F3's. It compares the receipt against the project AS
 * IT WAS WHEN THE RECEIPT WAS MADE, not at the end of the flow, because the walk
 * keeps moving after a receipt appears - an `undo` interjection lands, a second
 * file is imported - and an accounting oracle measured across those is a test of
 * the walk rather than of the receipt. Measured, on the campaign's seed-8 cell:
 * a Walls import whose receipt correctly said "1 line - 7 shots" was reported
 * as a 0/0 delta because an undo interjection two moves later had taken it back.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

import type { ImportScreenDigest } from './importScreenDigest';
import {
  captureReceipt,
  emptyReceiptCapture,
  ImportOracleError,
  MAX_VISIBLE_WARNINGS,
  checkAccounting,
  checkIpcContract,
  checkPushed,
  checkReceipt,
  checkResidue,
  checkRoundtripState,
  checkTempFiles,
  s4WorkStarted,
  ipcArgRejections,
  leftoverTempNames,
  parseReceiptSummary,
  receiptClaimFrom,
  type FlowBounds,
  type ReceiptClaim,
} from './importFlowOracles';

const bounds = (over: Partial<FlowBounds> = {}): FlowBounds => ({
  snapshot: null,
  undoDepth: 0,
  lines: 0,
  shots: 0,
  projectDir: null,
  leftovers: [],
  ...over,
});

const claim = (over: Partial<ReceiptClaim> = {}): ReceiptClaim => ({
  summary: '1 line - 7 shots',
  lines: 1,
  shots: 7,
  shown: 0,
  more: 0,
  hasDetails: false,
  ...over,
});

const digest = (over: Partial<ImportScreenDigest> = {}): ImportScreenDigest => ({
  screen: 'idle',
  dialog: null,
  placement: false,
  appMode: 'survey',
  ctx: null,
  phase: null,
  hasProject: true,
  projectFile: '/tmp/project.stalx',
  importInProgress: false,
  live: {},
  opts: {},
  rows: 0,
  frozen: [],
  activeRow: null,
  selRows: [],
  toast: [],
  err: null,
  boundary: false,
  inv: [],
  undo: 0,
  lines: 0,
  shots: 0,
  receipt: null,
  dirty: false,
  savePath: null,
  why: '',
  ...over,
});

/** Every oracle reports through one error type, so `guarded` can catch them all. */
const throwsOracleError = (what: () => unknown, matching: RegExp): void => {
  expect(what).toThrow(ImportOracleError);
  expect(what).toThrow(matching);
};

// ---------------------------------------------------------------------------
// The receipt's own text
// ---------------------------------------------------------------------------

describe('parseReceiptSummary', () => {
  it('reads the counts positionally, not by label', () => {
    expect(parseReceiptSummary('1 line - 7 shots')).toEqual({ lines: 1, shots: 7 });
    expect(parseReceiptSummary('2 lines - 12 shots - 3 loops')).toEqual({ lines: 2, shots: 12 });
  });

  it('survives a grouped thousands separator', () => {
    expect(parseReceiptSummary('1 line - 1,234 shots')).toEqual({ lines: 1, shots: 1234 });
    expect(parseReceiptSummary("3 lines - 12'000 shots")).toEqual({ lines: 3, shots: 12000 });
  });

  it('returns nulls rather than a guess when the text is not that shape', () => {
    expect(parseReceiptSummary('imported')).toEqual({ lines: null, shots: null });
    expect(parseReceiptSummary('1 line')).toEqual({ lines: 1, shots: null });
  });
});

describe('receiptClaimFrom', () => {
  it('is null with no receipt on screen', () => {
    expect(receiptClaimFrom(digest())).toBeNull();
  });

  it('carries the rendering counts alongside the parsed summary', () => {
    const got = receiptClaimFrom(
      digest({
        receipt: { summary: '2 lines - 9 shots', shown: 3, more: 4, hasDetails: true, unitConversion: false },
      }),
    );
    expect(got).toEqual({
      summary: '2 lines - 9 shots',
      lines: 2,
      shots: 9,
      shown: 3,
      more: 4,
      hasDetails: true,
    });
  });
});

// ---------------------------------------------------------------------------
// F4 receipt rendering
// ---------------------------------------------------------------------------

describe('checkReceipt (F4)', () => {
  it('passes a full visible list with a toggle over the rest', () => {
    expect(() => checkReceipt(claim({ shown: MAX_VISIBLE_WARNINGS, more: 2, hasDetails: true }))).not.toThrow();
    expect(() => checkReceipt(claim({ shown: 1, more: 0, hasDetails: false }))).not.toThrow();
  });

  it('fails an over-full visible list', () => {
    throwsOracleError(() => checkReceipt(claim({ shown: MAX_VISIBLE_WARNINGS + 1 })), /cap is 3/);
  });

  it('fails hidden warnings with no toggle to reveal them', () => {
    throwsOracleError(() => checkReceipt(claim({ shown: 3, more: 1, hasDetails: false })), /no details toggle/);
  });

  it('fails a toggle offered over a list that is not even full', () => {
    throwsOracleError(() => checkReceipt(claim({ shown: 1, more: 0, hasDetails: true })), /not even full/);
  });
});

// ---------------------------------------------------------------------------
// F3 accounting
// ---------------------------------------------------------------------------

describe('checkAccounting (F3)', () => {
  it('passes when the delta is what the receipt claimed', () => {
    expect(() => checkAccounting(claim(), bounds({ lines: 2, shots: 10 }), { lines: 3, shots: 17 })).not.toThrow();
  });

  it('fails when it is not, and says both numbers', () => {
    throwsOracleError(
      () => checkAccounting(claim(), bounds({ lines: 2, shots: 10 }), { lines: 3, shots: 12 }),
      /receipt:\s+1 line\(s\), 7 shot\(s\)[\s\S]*project:\s+1 line\(s\), 2 shot\(s\)/,
    );
  });

  it('measures AT THE RECEIPT, so a later undo cannot make the receipt wrong', () => {
    // The seed-8 shape: the import landed 1/7 and the receipt said so; an
    // `undo` interjection two moves later took it back. The end of the flow
    // reads 0/0, and F3 must not care - that is the walk's doing, not the
    // receipt's. The caller passes the counts read from the receipt's own
    // digest, which is what makes this true.
    const atReceipt = { lines: 1, shots: 7 };
    expect(() => checkAccounting(claim(), bounds({ lines: 0, shots: 0 }), atReceipt)).not.toThrow();
  });

  it('still fails a receipt that disagreed with the project the moment it was made', () => {
    throwsOracleError(
      () => checkAccounting(claim(), bounds({ lines: 0, shots: 0 }), { lines: 0, shots: 0 }),
      /F3 ACCOUNTING/,
    );
  });

  it('checks nothing when the summary did not parse', () => {
    expect(() => checkAccounting(claim({ lines: null }), bounds(), { lines: 9, shots: 9 })).not.toThrow();
    expect(() => checkAccounting(claim({ shots: null }), bounds(), { lines: 9, shots: 9 })).not.toThrow();
  });

  it('treats the no-project sentinel as no measurement, and as zero before', () => {
    // -1 is "no project open", not a count. Measured with one, there is nothing
    // to compare; measured BEFORE, the flow created the project and it started
    // empty - subtracting the sentinel would make every count one too many.
    expect(() => checkAccounting(claim(), bounds(), { lines: -1, shots: -1 })).not.toThrow();
    expect(() => checkAccounting(claim(), bounds({ lines: -1, shots: -1 }), { lines: 1, shots: 7 })).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// F2 residue
// ---------------------------------------------------------------------------

describe('checkResidue (F2)', () => {
  it('passes a screen with nothing of the flow left on it', () => {
    expect(() => checkResidue(digest(), 'flow 1')).not.toThrow();
  });

  it('reports every kind of leftover it names', () => {
    throwsOracleError(() => checkResidue(digest({ dialog: 'walls-import' }), 'flow 1'), /activeDialog/);
    throwsOracleError(() => checkResidue(digest({ placement: true }), 'flow 1'), /placementMode/);
    throwsOracleError(() => checkResidue(digest({ importInProgress: true }), 'flow 1'), /isImportInProgress/);
    throwsOracleError(() => checkResidue(digest({ phase: 'suggesting' }), 'flow 1'), /dmpImportWizardPhase/);
  });

  it('does NOT report a retained importContext', () => {
    // Counted by the scenario, never asserted: the oracle's own header cites the
    // two source comments that make retention the contract on the cancel path.
    expect(() => checkResidue(digest({ ctx: 'new-project' }), 'flow 1')).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// F1 undo roundtrip
// ---------------------------------------------------------------------------

describe('checkPushed (F1)', () => {
  it('returns what the flow pushed', () => {
    expect(checkPushed('imported', bounds({ undoDepth: 2 }), bounds({ undoDepth: 5 }), 'flow 1')).toBe(3);
    expect(checkPushed('cancelled', bounds({ undoDepth: 2 }), bounds({ undoDepth: 2 }), 'flow 1')).toBe(0);
  });

  it('fails an import that landed with no undo entry behind it', () => {
    throwsOracleError(
      () => checkPushed('imported', bounds({ undoDepth: 4 }), bounds({ undoDepth: 4, lines: 1 }), 'flow 1'),
      /imported lines but pushed no undo entry/,
    );
  });

  it('fails a stack that SHRANK', () => {
    throwsOracleError(
      () => checkPushed('imported', bounds({ undoDepth: 4 }), bounds({ undoDepth: 1 }), 'flow 1'),
      /SHRANK the undo stack by 3/,
    );
  });

  it('fails a cancel that pushed, and a cancel that mutated silently', () => {
    throwsOracleError(
      () => checkPushed('cancelled', bounds({ undoDepth: 0 }), bounds({ undoDepth: 1 }), 'flow 1'),
      /cancelled but pushed 1 undo entr/,
    );
    throwsOracleError(
      () =>
        checkPushed(
          'cancelled',
          bounds({ snapshot: '{"a":1}' }),
          bounds({ snapshot: '{"a":2}' }),
          'flow 1',
        ),
      /cancelled but changed the project/,
    );
  });
});

describe('checkRoundtripState (F1)', () => {
  it('passes identical states, and any comparison with nothing to compare', () => {
    expect(() => checkRoundtripState('pre-flow', '{"a":1}', '{"a":1}', 'flow 1')).not.toThrow();
    expect(() => checkRoundtripState('pre-flow', null, '{"a":1}', 'flow 1')).not.toThrow();
    expect(() => checkRoundtripState('pre-flow', '{"a":1}', null, 'flow 1')).not.toThrow();
  });

  it('fails a walk that did not land back where it started', () => {
    throwsOracleError(
      () => checkRoundtripState('pre-flow', '{"a":1}', '{"a":2}', 'undoing flow 1'),
      /did not restore the pre-flow state/,
    );
  });
});

// ---------------------------------------------------------------------------
// F5 temp files, and S6
// ---------------------------------------------------------------------------

describe('checkTempFiles (F5)', () => {
  it('reports only files the flow itself left', () => {
    const before = bounds({ projectDir: '/p', leftovers: ['old.stalx.tmp'] });
    expect(() => checkTempFiles(before, { ...before }, 'flow 1')).not.toThrow();
    throwsOracleError(
      () => checkTempFiles(before, bounds({ projectDir: '/p', leftovers: ['old.stalx.tmp', 'new.stalx.tmp'] }), 'flow 1'),
      /left 1 staging file\(s\)[\s\S]*new\.stalx\.tmp/,
    );
  });

  it('checks nothing when the flow ended with no project on disk', () => {
    expect(() => checkTempFiles(bounds(), bounds({ leftovers: ['x.stalx.tmp'] }), 'flow 1')).not.toThrow();
  });
});

describe('leftoverTempNames', () => {
  it('lists the staging names beside a project, and nothing else', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'import-flow-oracles-'));
    try {
      fs.writeFileSync(path.join(dir, 'p.stalx'), '');
      fs.writeFileSync(path.join(dir, 'p.stalx.tmp'), '');
      fs.writeFileSync(path.join(dir, 'p.stalx.4242.0.a1b2c3d4.tmp'), '');
      fs.writeFileSync(path.join(dir, '.p.tmlu.0123456789abcdef0123456789abcdef.stalagmight-export.tmp'), '');
      fs.writeFileSync(path.join(dir, 'scratch.tmp'), '');
      fs.writeFileSync(path.join(dir, 'notes.txt'), '');
      const got = leftoverTempNames(path.join(dir, 'p.stalx'));
      expect(got.dir).toBe(dir);
      expect(got.names.sort()).toEqual([
        '.p.tmlu.0123456789abcdef0123456789abcdef.stalagmight-export.tmp',
        'p.stalx.4242.0.a1b2c3d4.tmp',
        'p.stalx.tmp',
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is empty for no project, and for a directory that is not there', () => {
    expect(leftoverTempNames(null)).toEqual({ dir: null, names: [] });
    expect(leftoverTempNames('/nope/does/not/exist/p.stalx').names).toEqual([]);
  });
});

describe('checkIpcContract (S6)', () => {
  const REJECTION =
    'ERROR invalid args `payload` for command `import_lines`: invalid type: null, expected a sequence';

  it('finds an argument-deserialization rejection in the log ring', () => {
    expect(ipcArgRejections(['INFO opened project', REJECTION])).toEqual([REJECTION]);
    throwsOracleError(() => checkIpcContract([REJECTION], 'walls import'), /S6 IPC CONTRACT/);
  });

  it('ignores a command that RAN and reported a problem properly', () => {
    const reported = ['WARN import_lines returned success=false: no valid lines found'];
    expect(ipcArgRejections(reported)).toEqual([]);
    expect(() => checkIpcContract(reported, 'walls import')).not.toThrow();
  });
});

describe('captureReceipt (F3 capture ordering)', () => {
  const digestWith = (
    summary: string | null,
    lines: number,
    shots: number,
    projectFile: string | null = '/tmp/a.stalx',
  ): ImportScreenDigest =>
    ({
      receipt: summary === null ? null : { summary, shown: 0, more: 0, hasDetails: false, unitConversion: false },
      lines,
      shots,
      projectFile,
    }) as unknown as ImportScreenDigest;

  it('takes the counts on the SAME step as the claim', () => {
    // The whole point. Reading them at the end of the flow compares the receipt
    // against a project that later moved - a second import, an undo
    // interjection - and F3 then reports a receipt that was telling the truth.
    const captured = captureReceipt(emptyReceiptCapture(), digestWith('2 lines - 9 shots', 12, 40), false);
    expect(captured.claim?.lines).toBe(2);
    expect(captured.atReceipt).toEqual({ lines: 12, shots: 40 });
  });

  it('FIRST wins: a second receipt in one flow does not overwrite the first', () => {
    const first = captureReceipt(emptyReceiptCapture(), digestWith('2 lines - 9 shots', 12, 40), false);
    const second = captureReceipt(first, digestWith('7 lines - 70 shots', 99, 500), true);
    expect(second).toBe(first);
    expect(second.claim?.lines).toBe(2);
    expect(second.atReceipt).toEqual({ lines: 12, shots: 40 });
    expect(second.historyTouchedBeforeReceipt).toBe(false);
  });

  it('records whether history had already been touched when the receipt appeared', () => {
    // If an undo or a save ran first, the counts are not the ones the import
    // produced, and F3 skips rather than guesses.
    const touched = captureReceipt(emptyReceiptCapture(), digestWith('1 line - 3 shots', 5, 8), true);
    expect(touched.historyTouchedBeforeReceipt).toBe(true);
    const clean = captureReceipt(emptyReceiptCapture(), digestWith('1 line - 3 shots', 5, 8), false);
    expect(clean.historyTouchedBeforeReceipt).toBe(false);
  });

  it('is inert on a step with no receipt on screen', () => {
    const start = emptyReceiptCapture();
    expect(captureReceipt(start, digestWith(null, 3, 3), true)).toBe(start);
  });

  it('takes the PROJECT on the same step too, so the swap skip can ask about it', () => {
    // F3's project-swap skip asked `before.projectFile !== after.projectFile` -
    // the END of the flow. A second file later in the same flow swapping
    // projects then suppressed an oracle whose claim and counts were both
    // already fixed on the original project. Same mistake `atReceipt` exists to
    // avoid, one field over, so it is captured at the same instant.
    const captured = captureReceipt(emptyReceiptCapture(), digestWith('1 line - 3 shots', 5, 8, '/tmp/first.stalx'), false);
    expect(captured.projectFileAtReceipt).toBe('/tmp/first.stalx');

    // The swap arrives afterwards: FIRST WINS keeps the receipt's own project,
    // so the skip compares `before` against `/tmp/first.stalx` and F3 runs.
    const afterSwap = captureReceipt(captured, digestWith('9 lines - 90 shots', 99, 99, '/tmp/second.stalx'), true);
    expect(afterSwap).toBe(captured);
    expect(afterSwap.projectFileAtReceipt).toBe('/tmp/first.stalx');
  });

  it('carries a null project file rather than inventing one', () => {
    // No project open, or one never saved. `before.projectFile !== null` is what
    // gates the skip, so a null here must not read as a swap.
    const captured = captureReceipt(emptyReceiptCapture(), digestWith('1 line - 3 shots', 5, 8, null), false);
    expect(captured.projectFileAtReceipt).toBeNull();
    expect(emptyReceiptCapture().projectFileAtReceipt).toBeNull();
  });
});

/**
 * S4's single question, which decides BOTH the same-step exemption and the
 * one-move grace window: did this move hand work to something that can fail?
 *
 * Every no-work case below is a move that is eligible by shape and was
 * performed, so every rule that looked at shape alone said yes to it - and each
 * handed no file to anything. As an exemption that means the step first showing
 * an unrelated error dialog is not blamed for it; as grace it means the NEXT
 * step is not blamed either. Both were false negatives, which is why the two
 * answers now come from one predicate: on shape these look like work, on
 * outcome they are not, and any rule that reads shape reintroduces the bug.
 */
describe('s4WorkStarted', () => {
  const started = { started: true, reason: null };

  it('is work when the entry point actually accepted the file', () => {
    expect(s4WorkStarted({ eligible: true, performed: true, cancel: false, handoff: 'accepted' })).toEqual(started);
  });

  it('is work for an ERROR_PRODUCING confirm, which dispatches a real command', () => {
    // Not a file entry point, so no handoff to read - the dispatch is the work.
    expect(s4WorkStarted({ eligible: true, performed: true, cancel: false, handoff: null })).toEqual(started);
  });

  it('is NOT work on a SWALLOWED picker: the chord dispatched and nothing opened', () => {
    // Ctrl+O with a dialog already up. `useKeyboardShortcuts` returns early for
    // every non-Escape key, so the picker is never armed and the answer is
    // never consumed - but the bridge still reports `performed: true`, because
    // the keydown really was dispatched.
    expect(s4WorkStarted({ eligible: true, performed: true, cancel: false, handoff: 'unconsumed' })).toEqual({
      started: false,
      reason: 'unconsumed',
    });
  });

  it('is NOT work on a GATE-REFUSED route', () => {
    // `routeOpenedFile` raises the import-gate toast and returns before parsing
    // whenever a dialog is up or placement is on. The harness sets
    // `performed = true` unconditionally on a route, so only the handoff can
    // tell this from an import that started.
    expect(s4WorkStarted({ eligible: true, performed: true, cancel: false, handoff: 'gate-refused' })).toEqual({
      started: false,
      reason: 'gate-refused',
    });
  });

  it('is NOT work on a picker cancel, whatever else is true of it', () => {
    expect(s4WorkStarted({ eligible: true, performed: true, cancel: true, handoff: null })).toEqual({
      started: false,
      reason: 'cancel',
    });
  });

  it('is NOT work when the move never happened', () => {
    // The exemption did not even check this one: a file move whose control was
    // absent was exempted for an error it could not have caused.
    expect(s4WorkStarted({ eligible: true, performed: false, cancel: false, handoff: 'accepted' })).toEqual({
      started: false,
      reason: 'not-performed',
    });
  });

  it('is NOT work for a move kind that could never start any', () => {
    expect(s4WorkStarted({ eligible: false, performed: true, cancel: false, handoff: 'accepted' })).toEqual({
      started: false,
      reason: 'not-eligible',
    });
  });

  it('THE REGRESSION: nothing short of an accepted handoff counts as work', () => {
    // The property rather than the examples. Both S4 answers read this one
    // boolean, so this is simultaneously "cannot be exempted" and "cannot grant
    // grace" for every combination that did not land a file.
    for (const handoff of ['unconsumed', 'gate-refused'] as const) {
      for (const cancel of [false, true]) {
        for (const performed of [false, true]) {
          expect(s4WorkStarted({ eligible: true, performed, cancel, handoff }).started).toBe(false);
        }
      }
    }
  });
});
