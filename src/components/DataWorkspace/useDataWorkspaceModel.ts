/**
 * Build the Data workspace's model (rows, columns with their logic, the ctx
 * every cell reads) from the project / UI stores. Rebuilt only when its inputs
 * change: the rows on a data or header-toggle change (O(rows)), the ctx on any
 * of its lookups. Coordinates come from the active geometry (measured or
 * closure-adjusted); the shot arrays are shared by both, so edits stay on the
 * measured data.
 */
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useProjectStore } from '../../store/projectStore';
import { useUIStore } from '../../store/uiStore';
import { selectActiveSurveyData } from '../../store/geometrySelectors';
import { useEditingBlocked } from '../../hooks/useEditingBlocked';
import { useDecimalPrecision } from '../../hooks/useDecimalPrecision';
import { getNumberFormatLocale } from '../../i18n/format';
import type { ProjectWarning } from '../../types/commands';
import type { SurveyData } from '../../types/survey-data';
import { countsTowardLength } from '../../utils/shotKind';
import { lineDisplayName } from '../../utils/stationIdentity';
import { shotKindFromFlags } from '../../types/survey-data';
import { useDataWorkspaceStore } from './store';
import type { DataModel } from './DataModelContext';
import type { DataColumnDef, DataColumnKey, DataModelCtx, StoredRow } from './types';
import { buildColumnDefs } from './model/columns';
import { buildDataRows } from './model/rows';

/** Column logic is static: build it once. */
const COLUMN_DEFS: DataColumnDef[] = buildColumnDefs();
const COLUMN_BY_KEY = new Map<DataColumnKey, DataColumnDef>(COLUMN_DEFS.map((c) => [c.key, c]));

export interface LineStats {
  stations: number;
  shots: number;
  /** Surveyed length in metres (Reference shots excluded, as the stats do). */
  length: number;
}

/** Per-line station / shot counts and surveyed length, from the SoA. */
export function lineStatsOf(data: SurveyData): Map<number, LineStats> {
  const stations = new Map<number, number>();
  for (let g = 0; g < data.stationCount; g++) {
    const sid = data.stationLineIds[g]!;
    stations.set(sid, (stations.get(sid) ?? 0) + 1);
  }
  const out = new Map<number, LineStats>();
  for (const sec of data.lines) {
    let length = 0;
    for (let i = sec.shotOffset; i < sec.shotOffset + sec.shotCount; i++) {
      if (countsTowardLength(shotKindFromFlags(data.shotFlags[i] ?? 0))) length += data.shotLength[i]!;
    }
    out.set(sec.id, { stations: stations.get(sec.id) ?? 0, shots: sec.shotCount, length });
  }
  return out;
}

export interface DataWorkspaceModel extends DataModel {
  lineStats: Map<number, LineStats>;
}

export function useDataWorkspaceModel(): DataWorkspaceModel | null {
  const { t, i18n } = useTranslation();
  const geometryMode = useUIStore((s) => s.geometryMode);
  const project = useProjectStore((s) => s.project);
  const data = useProjectStore((s) => selectActiveSurveyData(s, geometryMode));
  // Not the mode alone: until the adjusted data is computed the measured one
  // shows, and without closures the two are one object (Plan leaves it behind).
  const adjusted = useProjectStore((s) => data !== s.surveyData);
  const warnings = useProjectStore((s) => s.warnings);
  const frozenShots = useProjectStore((s) => s.frozenShots);
  const showLineHeaders = useDataWorkspaceStore((s) => s.showLineHeaders);
  const editingBlocked = useEditingBlocked();
  const decimals = useDecimalPrecision();
  const language = i18n.language;

  const lineInfo = useMemo(() => {
    if (!data) return null;
    return {
      linesById: new Map(data.lines.map((s) => [s.id, s])),
      lineNames: new Map(data.lines.map((s) => [s.id, lineDisplayName(s.name)])),
      lineStats: lineStatsOf(data),
    };
  }, [data]);

  const rows = useMemo<StoredRow[]>(() => (data ? buildDataRows(data, { showLineHeaders }) : []), [data, showLineHeaders]);
  const rowByKey = useMemo(() => {
    const byKey = new Map<string, StoredRow>();
    for (const row of rows) byKey.set(row.key, row);
    return byKey;
  }, [rows]);

  const warningsByShot = useMemo(() => {
    const m = new Map<string, ProjectWarning[]>();
    for (const w of warnings) {
      const k = `${w.lineId}:${w.shotId}`;
      const list = m.get(k);
      if (list) list.push(w);
      else m.set(k, [w]);
    }
    return m;
  }, [warnings]);

  const frozen = useMemo(() => new Set(frozenShots.map((f) => `${f.line_id}:${f.shot_index}`)), [frozenShots]);

  return useMemo(() => {
    if (!project || !data || !lineInfo) return null;
    // The effective number locale (never the 'system' sentinel), so the grid
    // parses with the separators it displays. `language` keeps it fresh.
    const locale = language ? getNumberFormatLocale() : 'en-US';
    const ctx: DataModelCtx = {
      data,
      project,
      linesById: lineInfo.linesById,
      lineNames: lineInfo.lineNames,
      warningsByShot,
      frozenShots: frozen,
      precision: decimals.length,
      decimals,
      locale,
      editingBlocked,
      basis: JSON.stringify([adjusted, decimals, locale]),
      t,
    };
    return { rows, rowByKey, columns: COLUMN_DEFS, columnByKey: COLUMN_BY_KEY, ctx, lineStats: lineInfo.lineStats };
  }, [project, data, lineInfo, rows, rowByKey, warningsByShot, frozen, decimals, language, editingBlocked, adjusted, t]);
}
