/**
 * A row's display name from its key, for chrome that lives outside the
 * workspace's providers (the map pane header, the Back-to-Data chip): the row
 * ID the gutter shows with the line's label for context, "1:3 (Main)"; a
 * header row is its line's label. The line labels are cached per
 * SurveyData lines array + language.
 */
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useProjectStore } from '../../store/projectStore';
import type { SurveyData } from '../../types/survey-data';
import { buildLineLabels } from './model/lineLabels';
import { parseRowKey } from './model/rows';
import { shotIdLabel, stationIdLabel } from './model/rowIds';

const labelCache = new WeakMap<SurveyData['lines'], { lang: string; labels: Map<number, string> }>();

export function rowDisplayName(
  data: SurveyData,
  rowKey: string,
  defaultName: (id: number) => string,
  lang: string,
): string | null {
  const parsed = parseRowKey(rowKey);
  if (!parsed) return null;
  let entry = labelCache.get(data.lines);
  if (!entry || entry.lang !== lang) {
    entry = { lang, labels: buildLineLabels(data.lines, defaultName) };
    labelCache.set(data.lines, entry);
  }
  const label = entry.labels.get(parsed.lineId);
  if (label === undefined) return null;
  if (parsed.kind === 'station') return `${stationIdLabel(parsed.lineId, parsed.stationIndex)} (${label})`;
  if (parsed.kind === 'line') return label;
  const sec = data.lines.find((s) => s.id === parsed.lineId);
  if (!sec) return null;
  for (let i = 0; i < sec.shotCount; i++) {
    if (data.shotIds[sec.shotOffset + i] === parsed.shotId) return `${shotIdLabel(parsed.lineId, i + 1)} (${label})`;
  }
  return null;
}

export function useRowDisplayName(rowKey: string | null): string | null {
  const { t, i18n } = useTranslation();
  const data = useProjectStore((s) => s.surveyData);
  return useMemo(
    () => (rowKey && data ? rowDisplayName(data, rowKey, (id) => t('lines.defaultName', { id }), i18n.language) : null),
    [rowKey, data, t, i18n.language],
  );
}
