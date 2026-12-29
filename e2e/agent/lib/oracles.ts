/**
 * Problem oracles. Two sweeps over the running app:
 *
 *  - cheapSweep: runs after every mutating tool call (goal < ~50 ms of extra
 *    WebDriver traffic). Crash markers (fs only), a React error-boundary probe,
 *    and new error/warn ring lines since an internal cursor.
 *  - fullSweep: cheapSweep plus leftover write-staging files, a memory-growth
 *    check against a session baseline, dialog residue, and a read-only
 *    responsiveness probe (command-lock deadlock detector).
 *
 * The project's own integrity is not probed: the app runs `Project::validate`
 * after every edit, import, load and file-decoded history step, and rolls back
 * with an error log (which the cheap sweep reports) whatever would break it.
 * The `check_project_integrity` command this sweep used to call could only
 * ever answer "sound", and is gone.
 *
 * Oracles take a structural OracleTarget (AppSession satisfies it) so this
 * module does not import session.ts (no cycle). Findings are deduplicated by
 * kind+message; the first time a fatal/error finding is seen, runSweep captures
 * a screenshot + finding.json + any crash markers into the recorder's findings
 * dir and emits a `finding` event to the action log.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { Browser } from 'webdriverio';
import { invokeInApp, evalInApp } from './page';
import { readStore } from './stores';
import { isErrorLine, isWarnLine } from './logs';

export type Severity = 'fatal' | 'error' | 'warning';

export interface Finding {
  severity: Severity;
  kind: string;
  message: string;
  detail?: unknown;
}

export interface OracleTarget {
  readonly browser: Browser;
  exclusive<T>(fn: () => Promise<T>): Promise<T>;
  findCrashMarkers(): string[];
}

export interface RecorderLike {
  readonly findingsDir: string;
  event(name: string, detail?: unknown): void;
}

export interface OracleState {
  reportedCrashMarkers: Set<string>;
  logCursor: number;
  memoryBaselineRssKb: number | null;
  reported: Set<string>;
  findingCount: number;
}

export function newOracleState(): OracleState {
  return {
    reportedCrashMarkers: new Set(),
    logCursor: 0,
    memoryBaselineRssKb: null,
    reported: new Set(),
    findingCount: 0,
  };
}

/**
 * Leftover write-staging filenames that a crashed or aborted write can strand
 * beside a project. Every producer that stages into the project directory
 * belongs here:
 *
 *  - `stalx_v2::write_atomic_slices` (`crates/persistence/src/persistence/stalx_v2/atomic.rs`):
 *    - current unique sibling: `<prefix>.<pid>.<seq>.<8-lowercase-hex>.tmp`
 *      clamped to `MAX_COMPONENT_BYTES = 255` UTF-8 bytes (for long filenames,
 *      `<prefix>` is truncated at a UTF-8 boundary before `.stalx`), matching
 *      the exact canonical decimal u32 PID, decimal u64 sequence, and 8
 *      lowercase hex digits that `sweep_stale_temps` validates;
 *    - legacy recovery name: `<name>.stalx.tmp`.
 *  - `export::atomic_write::write_atomic` (`crates/export/src/export/atomic_write.rs`):
 *    `.<name>.<32-lowercase-hex-uuid>.stalagmight-export.tmp`, staged beside
 *    the export target (which may be the project directory).
 *  - `speleodb_cached::write_owner_for` (`crates/core/src/core/state/speleodb_cached.rs`):
 *    `owner.json.tmp`, staged inside `<cache>/speleodb/<uuid>/` right beside
 *    `project.stalx`.
 *  - `speleodb_push::write_push_snapshot` (`crates/core/src/core/state/speleodb_push.rs`):
 *    `.speleodb-push-<6-alnum>.stalx`, staged in the project's cache directory.
 *  - `project_restore` (`crates/core/src/core/state/project_restore.rs`):
 *    `.<prefix>.restore-<6-alnum>.stalx` and `.<prefix>.previous-<6-alnum>`,
 *    staged beside the project during backup restoration (`stage_from`, `park`).
 *  - `SetAsideSidecars` (`crates/core/src/core/state/speleodb_sidecars.rs`):
 *    `<prefix>-(journal|wal|shm).set-aside`, parked SQLite sidecars during
 *    SpeleoDB cache install and backup restore.
 *  - Legacy 0.6.0 SpeleoDB suffixes (retained for regression detection):
 *    `*.download.tmp` (dump extract) and `*.vacuum.tmp` (SQLite `VACUUM INTO`).
 *
 * Unrelated `.tmp` files such as `scratch.tmp`, `backup.123.tmp`, or
 * `notes.json.tmp` are deliberately ignored so user files in the same folder
 * never trigger false positives.
 */
const LEFTOVER_TEMP_SUFFIXES = ['.stalx.tmp', '.download.tmp', '.vacuum.tmp'] as const;

const MAX_ATOMIC_COMPONENT_BYTES = 255;
const MAX_U32 = 0xffff_ffff;
const MAX_U64 = 0xffff_ffff_ffff_ffffn;

/**
 * Matches `stalx_v2::atomic::unique_temp_path`:
 * `<non-empty-prefix>.<pid>.<seq>.<rand_tag:08x>.tmp` with canonical decimal
 * u32 PID, canonical decimal u64 seq, and 8 lowercase hex digits.
 * Uses `/s` (`dotAll`) so POSIX filenames containing newlines cannot bypass it.
 */
const UNIQUE_ATOMIC_TEMP_RE = /^.+\.(0|[1-9][0-9]{0,9})\.(0|[1-9][0-9]{0,19})\.([0-9a-f]{8})\.tmp$/s;

/** Matches `export::atomic_write::temp_path_for`: `.<name>.<uuid32>.stalagmight-export.tmp`. */
const EXPORT_ATOMIC_TEMP_RE = /^\..+\.[0-9a-f]{32}\.stalagmight-export\.tmp$/s;

/** Matches `speleodb_push::write_push_snapshot`: `.speleodb-push-XXXXXX.stalx`. */
const SPELEODB_PUSH_TEMP_RE = /^\.speleodb-push-[A-Za-z0-9]{6}\.stalx$/;

/** Matches `project_restore::{stage_from, park}` staging siblings. */
const RESTORE_STAGE_TEMP_RE = /^\..+\.restore-[A-Za-z0-9]{6}\.stalx$/s;
const RESTORE_PARKED_TEMP_RE = /^\..+\.previous-[A-Za-z0-9]{6}$/s;

/** Matches `SetAsideSidecars::take` (`speleodb_sidecars.rs`) parked sidecars. */
const SET_ASIDE_SIDECAR_TEMP_RE = /^.+-(?:journal|wal|shm)\.set-aside$/s;

function isUniqueAtomicSaveTemp(name: string): boolean {
  if (Buffer.byteLength(name, 'utf8') > MAX_ATOMIC_COMPONENT_BYTES) return false;
  const match = UNIQUE_ATOMIC_TEMP_RE.exec(name);
  if (!match) return false;
  const pid = Number(match[1]);
  if (!Number.isInteger(pid) || pid < 0 || pid > MAX_U32) return false;
  const seq = BigInt(match[2] ?? '0');
  return seq >= 0n && seq <= MAX_U64;
}

/** Whether a directory entry is a leftover write-staging file. */
export function isLeftoverTempName(name: string): boolean {
  if (LEFTOVER_TEMP_SUFFIXES.some((suffix) => name.endsWith(suffix))) return true;
  if (name === 'owner.json.tmp') return true;
  if (isUniqueAtomicSaveTemp(name)) return true;
  if (EXPORT_ATOMIC_TEMP_RE.test(name)) return true;
  if (SPELEODB_PUSH_TEMP_RE.test(name)) return true;
  if (RESTORE_STAGE_TEMP_RE.test(name)) return true;
  if (RESTORE_PARKED_TEMP_RE.test(name)) return true;
  if (SET_ASIDE_SIDECAR_TEMP_RE.test(name)) return true;
  return false;
}

/** Warn lines that are known-benign dev noise; kept tiny and explicit. */
const WARN_ALLOWLIST: string[] = [
  'source map',
  'Download the React DevTools',
];
function isAllowedWarn(line: string): boolean {
  return WARN_ALLOWLIST.some((s) => line.includes(s));
}

interface LogsSince {
  entries: { seq: number; ts_ms: number; line: string }[];
  latest_seq: number;
  dropped: boolean;
}

/**
 * Cheap post-action sweep. Never throws: a probe failure is itself surfaced as
 * a warning (an unresponsive webview is a finding, not a crash of the harness).
 */
export async function cheapSweep(target: OracleTarget, state: OracleState): Promise<Finding[]> {
  const findings: Finding[] = [];

  // 1. Backend crash markers (filesystem only; fatal even if the process survived).
  for (const marker of target.findCrashMarkers()) {
    if (state.reportedCrashMarkers.has(marker)) continue;
    state.reportedCrashMarkers.add(marker);
    let detail: unknown = { file: marker };
    try {
      detail = JSON.parse(fs.readFileSync(marker, 'utf8'));
    } catch {
      // Marker unreadable; keep the path.
    }
    findings.push({
      severity: 'fatal',
      kind: 'crash-marker',
      message: `backend panic marker: ${path.basename(marker)}`,
      detail,
    });
  }

  // 2 + 3. One exclusive block: DOM error-boundary probe, then new ring lines.
  try {
    const probe = await target.exclusive(async () => {
      const dom = await evalInApp<{ errorBoundary: boolean; text?: string }>(
        target.browser,
        `
        const el = document.querySelector('[data-testid="error-boundary-fallback"]');
        return { errorBoundary: !!el, text: el ? (el.textContent || '').slice(0, 300) : undefined };
      `,
      );
      const logs = await invokeInApp<LogsSince>(target.browser, 'get_recent_logs_since', {
        afterSeq: state.logCursor,
      });
      return { dom, logs };
    });

    if (probe.dom.errorBoundary) {
      findings.push({
        severity: 'error',
        kind: 'error-boundary',
        message: 'React error boundary is showing its fallback UI',
        detail: probe.dom.text,
      });
    }
    if (probe.logs.dropped) {
      findings.push({
        severity: 'warning',
        kind: 'ring-overflow',
        message: 'log ring rotated past the oracle cursor; some lines were lost',
      });
    }
    for (const e of probe.logs.entries) {
      if (isErrorLine(e.line)) {
        findings.push({ severity: 'error', kind: 'log-error', message: e.line.slice(0, 400) });
      } else if (isWarnLine(e.line) && !isAllowedWarn(e.line)) {
        findings.push({ severity: 'warning', kind: 'log-warn', message: e.line.slice(0, 400) });
      }
    }
    state.logCursor = Math.max(state.logCursor, probe.logs.latest_seq);
  } catch (err) {
    findings.push({
      severity: 'warning',
      kind: 'sweep-probe-failed',
      message: `oracle probe failed (webview may be unresponsive): ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  return findings;
}

/** Full sweep: cheap sweep plus the expensive, less-frequent checks. */
export async function fullSweep(target: OracleTarget, state: OracleState): Promise<Finding[]> {
  const findings = await cheapSweep(target, state);

  // 4. (Project integrity: the app's own, see the module docs.)

  // 5. Leftover write-staging temp files next to the project (atomic save,
  //     exports, SpeleoDB staging, backup restore - see isLeftoverTempName).
  try {
    const projectPath = await target.exclusive(async () => {
      const v = (await readStore(target.browser, 'project', 'project.file_path')) as { value?: unknown };
      return typeof v.value === 'string' && v.value.length > 0 ? v.value : null;
    });
    if (projectPath) {
      const dir = path.dirname(projectPath);
      let leftovers: string[] = [];
      try {
        leftovers = fs.readdirSync(dir).filter(isLeftoverTempName);
      } catch {
        // Directory gone / unreadable.
      }
      if (leftovers.length > 0) {
        findings.push({
          severity: 'error',
          kind: 'leftover-temp',
          message: `leftover write-staging temp file(s) beside the project: ${leftovers.join(', ')}`,
          detail: { dir, leftovers },
        });
      }
    }
  } catch (err) {
    findings.push({ severity: 'warning', kind: 'temp-probe-failed', message: String(err) });
  }

  // 6. Memory growth vs the session baseline (first full sweep sets the baseline).
  try {
    const mem = await target.exclusive(() =>
      invokeInApp<{ total_rss_kb: number; webkit_processes: { role: string; rss_kb: number }[]; backend: { rss_kb: number } }>(
        target.browser,
        'get_memory_stats',
      ),
    );
    if (state.memoryBaselineRssKb === null) {
      state.memoryBaselineRssKb = mem.total_rss_kb;
    } else {
      const threshold = state.memoryBaselineRssKb * 1.5 + 300 * 1024;
      if (mem.total_rss_kb > threshold) {
        findings.push({
          severity: 'warning',
          kind: 'memory-growth',
          message: `total RSS ${mb(mem.total_rss_kb)} exceeds baseline ${mb(state.memoryBaselineRssKb)} * 1.5 + 300MB`,
          detail: {
            baselineMb: Math.round(state.memoryBaselineRssKb / 1024),
            currentMb: Math.round(mem.total_rss_kb / 1024),
            backendMb: Math.round(mem.backend.rss_kb / 1024),
            webkit: mem.webkit_processes.map((p) => ({ role: p.role, mb: Math.round(p.rss_kb / 1024) })),
          },
        });
      }
    }
  } catch (err) {
    findings.push({ severity: 'warning', kind: 'memory-probe-failed', message: String(err) });
  }

  // 7. Responsiveness probe: a read-only IPC under a hard timeout. A hang here
  // points at a command-lock deadlock. Read-only so it never mutates the repro.
  try {
    const responsive = await target.exclusive(() =>
      raceTimeout(invokeInApp(target.browser, 'get_recent_logs_since', { afterSeq: 0 }), 5000),
    );
    if (responsive === TIMEOUT) {
      findings.push({
        severity: 'fatal',
        kind: 'unresponsive',
        message: 'IPC did not return within 5s; possible command-lock deadlock',
      });
    }
  } catch (err) {
    findings.push({ severity: 'warning', kind: 'responsiveness-probe-failed', message: String(err) });
  }

  return findings;
}

const TIMEOUT = Symbol('timeout');
async function raceTimeout<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMEOUT> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<typeof TIMEOUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMEOUT), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function mb(kb: number): string {
  return `${Math.round(kb / 1024)}MB`;
}

export interface SweepResult {
  findings: Finding[];
  newFindings: Finding[];
  worst: Severity | null;
}

const SEVERITY_RANK: Record<Severity, number> = { warning: 1, error: 2, fatal: 3 };

/**
 * Run a sweep, deduplicate against already-reported findings, and for each new
 * fatal/error finding capture a screenshot + finding.json + crash markers into
 * the recorder's findings dir. Emits a `finding` event per new finding.
 */
export async function runSweep(
  target: OracleTarget,
  state: OracleState,
  opts: { full?: boolean; recorder?: RecorderLike } = {},
): Promise<SweepResult> {
  const findings = opts.full ? await fullSweep(target, state) : await cheapSweep(target, state);
  const newFindings: Finding[] = [];
  for (const f of findings) {
    const key = `${f.kind}:${f.message}`;
    if (state.reported.has(key)) continue;
    state.reported.add(key);
    newFindings.push(f);
    opts.recorder?.event('finding', { severity: f.severity, kind: f.kind, message: f.message });
    if (opts.recorder && (f.severity === 'fatal' || f.severity === 'error')) {
      await captureFinding(target, opts.recorder, ++state.findingCount, f).catch(() => undefined);
    }
  }
  let worst: Severity | null = null;
  for (const f of findings) {
    if (!worst || SEVERITY_RANK[f.severity] > SEVERITY_RANK[worst]) worst = f.severity;
  }
  return { findings, newFindings, worst };
}

async function captureFinding(
  target: OracleTarget,
  recorder: RecorderLike,
  index: number,
  finding: Finding,
): Promise<void> {
  const dir = path.join(recorder.findingsDir, String(index).padStart(3, '0'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'finding.json'), JSON.stringify(finding, null, 2));
  // Screenshot (best-effort).
  try {
    const b64 = await target.exclusive(() => target.browser.takeScreenshot());
    fs.writeFileSync(path.join(dir, 'screenshot.png'), Buffer.from(b64, 'base64'));
  } catch {
    // Webview may be dead; the finding is still recorded.
  }
  // Copy any crash markers.
  for (const marker of target.findCrashMarkers()) {
    try {
      fs.copyFileSync(marker, path.join(dir, path.basename(marker)));
    } catch {
      // Best-effort.
    }
  }
}
