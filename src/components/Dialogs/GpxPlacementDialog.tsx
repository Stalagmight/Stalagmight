import { useState, useMemo, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import { useProjectStore } from '../../store/projectStore';
import { useUIStore } from '../../store/uiStore';
import {
  completeImportToSingleView,
  finalizeDeferredSaveWarnings,
  surfaceImportFailure,
} from '../../utils/saveFeedback';
import { Button } from '../common/Button';
import { Select } from '../common/Select';
import { DialogWrapper } from './DialogWrapper';
import type { GpxFile, GpxLinePlacement } from '../../types/commands';
import { lineColorPalette } from '../../utils/colors';
import {
  formatMultiSegmentTrackName,
  hasForbiddenNameChars,
  lineNameProblemMessage,
  MAX_LINE_NAME_CHARS,
  sanitizeGpxSourceName,
} from '../../utils/nameValidation';
import { setSource } from '../../utils/telemetry';

/**
 * Step 2 dialog for GPX import.
 *
 * Shows track/route lines that need placement configuration.
 * Each line can be configured with a zero datum station.
 * Waypoints are always auto-placed as zero datums and don't appear here.
 */
export default function GpxPlacementDialog() {
  const { t } = useTranslation();
  const { executeGpxImport } = useProjectStore(useShallow((s) => ({ executeGpxImport: s.executeGpxImport })));
  const { closeDialog, openDialog, dialogData, setView, triggerFitToBounds, resolvedTheme, showToast } =
    useUIStore(
      useShallow((s) => ({
        closeDialog: s.closeDialog,
        openDialog: s.openDialog,
        dialogData: s.dialogData,
        setView: s.setView,
        triggerFitToBounds: s.triggerFitToBounds,
        resolvedTheme: s.resolvedTheme,
        showToast: s.showToast,
      })),
    );

  const gpxFile = dialogData.gpxFile as GpxFile;
  const filePath = dialogData.filePath as string;
  const fileHash = dialogData.fileHash as string | null;
  const importWaypoints = dialogData.importWaypoints as boolean;
  const importTracks = dialogData.importTracks as boolean;
  const importRoutes = dialogData.importRoutes as boolean;
  const depthInverted = (dialogData.depthInverted as boolean) ?? false;

  const [isImporting, setIsImporting] = useState(false);

  // Number of waypoint lines that come before track/route lines in the backend index
  const waypointLineOffset = importWaypoints ? gpxFile.waypoints.length : 0;

  // Build list of lines that need placement config, with GPS point data for building placements
  const lines = useMemo(() => {
    const result: Array<{
      type: 'track' | 'route';
      /** Source name matching backend default resolution, or null when core auto-names it */
      defaultName: string | null;
      /** Stable fallback label for accessibility when defaultName is null */
      ariaLabel: string;
      pointCount: number;
      /** Backend line index (accounts for waypoint lines) */
      backendIndex: number;
      /** GPS coordinates per point for building zero datum placements */
      points: Array<{ latitude: number; longitude: number }>;
    }> = [];

    let idx = waypointLineOffset;

    if (importTracks) {
      gpxFile.tracks.forEach((trk, ti) => {
        const sanitizedTrackName = sanitizeGpxSourceName(trk.name);
        trk.segments.forEach((seg, si) => {
          if (seg.points.length < 2) {
            idx++;
            return;
          }
          const defaultName =
            trk.segments.length === 1
              ? sanitizedTrackName
              : formatMultiSegmentTrackName(sanitizedTrackName, si);
          const ariaLabel = defaultName ?? t('dialogs.gpxSelection.trackFallbackName', { index: ti + 1 });
          result.push({
            type: 'track',
            defaultName,
            ariaLabel,
            pointCount: seg.points.length,
            backendIndex: idx,
            points: seg.points.map((p) => ({ latitude: p.latitude, longitude: p.longitude })),
          });
          idx++;
        });
      });
    }

    if (importRoutes) {
      gpxFile.routes.forEach((rte, ri) => {
        if (rte.points.length < 2) {
          idx++;
          return;
        }
        const defaultName = sanitizeGpxSourceName(rte.name);
        const ariaLabel = defaultName ?? t('dialogs.gpxSelection.routeFallbackName', { index: ri + 1 });
        result.push({
          type: 'route',
          defaultName,
          ariaLabel,
          pointCount: rte.points.length,
          backendIndex: idx,
          points: rte.points.map((p) => ({ latitude: p.latitude, longitude: p.longitude })),
        });
        idx++;
      });
    }

    return result;
  }, [gpxFile, importTracks, importRoutes, waypointLineOffset, t]);

  // Per-line zero datum station index (0 = first station)
  const [zeroDatumIndices, setZeroDatumIndices] = useState<Record<number, number>>(() => {
    const initial: Record<number, number> = {};
    lines.forEach((_, i) => {
      initial[i] = 0;
    });
    return initial;
  });

  // Per-line edited name text (undefined = untouched, falls back to defaultName or '')
  const [nameInputs, setNameInputs] = useState<Record<number, string>>({});

  const handleZeroDatumChange = useCallback((lineIdx: number, stationIdx: number) => {
    setZeroDatumIndices((prev) => ({ ...prev, [lineIdx]: stationIdx }));
  }, []);

  const handleNameChange = useCallback((lineIdx: number, value: string) => {
    setNameInputs((prev) => ({ ...prev, [lineIdx]: value }));
  }, []);

  const nameErrors = useMemo(
    () =>
      lines.map((sec, i) => {
        const val = nameInputs[i] ?? sec.defaultName ?? '';
        if (hasForbiddenNameChars(val)) {
          return lineNameProblemMessage('invalidChars', val);
        }
        if (Array.from(val.trim()).length > MAX_LINE_NAME_CHARS) {
          return t('dialogs.gpxPlacement.nameTooLong', { max: MAX_LINE_NAME_CHARS });
        }
        return null;
      }),
    [lines, nameInputs, t],
  );
  const hasInvalidName = nameErrors.some((err) => err !== null);

  const handleBack = () => {
    setSource('dialog');
    openDialog('gpx-selection', {
      gpxFile,
      filePath,
    });
  };

  const handleImport = async () => {
    if (hasInvalidName) return;
    setIsImporting(true);

    // Build GpxLinePlacement objects with proper ImportPlacement zero_datum
    const palette = lineColorPalette(resolvedTheme);
    const placements: GpxLinePlacement[] = lines.map((sec, i) => {
      const stationIdx = zeroDatumIndices[i] ?? 0;
      const point = sec.points[stationIdx] ?? sec.points[0];
      const coords = point
        ? { latitude: point.latitude, longitude: point.longitude, depth_reference: 0 }
        : { latitude: 0, longitude: 0, depth_reference: 0 };

      const edited = nameInputs[i];
      const trimmed = edited !== undefined ? edited.trim() : '';
      const nameOverride = trimmed.length > 0 && trimmed !== sec.defaultName ? trimmed : null;

      return {
        line_index: sec.backendIndex,
        placement: {
          type: 'zero_datum' as const,
          coordinates: coords,
          station_index: stationIdx,
        },
        name: nameOverride,
        color: palette[i % palette.length] ?? '#4A90D9',
      };
    });

    const importUi = { closeDialog, setView, triggerFitToBounds, openDialog, showToast };
    try {
      const result = await executeGpxImport(
        filePath,
        fileHash,
        importWaypoints,
        importTracks,
        importRoutes,
        placements,
        depthInverted
      );

      if (!result.success) {
        surfaceImportFailure('gpx-placement', importUi, { phase: 'command', error: result.error });
        return;
      }

      // A partial-success import (new-project deferred save failed) returns
      // success WITH a "SYSTEM" save-failure warning. Surface ONLY that instead
      // of the receipt, so "unsaved - save manually" isn't buried (#110).
      if (finalizeDeferredSaveWarnings(result.warnings, 'gpx-placement', importUi, result.import_receipt)) {
        return;
      }

      completeImportToSingleView('gpx-placement', importUi, result.import_receipt);
    } catch (e) {
      setIsImporting(false);
      surfaceImportFailure('gpx-placement', importUi, { phase: 'transport', error: e, format: 'GPX' });
    }
  };

  return (
    <DialogWrapper
      title={t('dialogs.gpxPlacement.title')}
      onClose={closeDialog}
      size="2xl"
      data-testid="gpx-placement-dialog"
    >
      <div className="space-y-4">
        <div className="text-sm text-text-secondary">
          {t('dialogs.gpxPlacement.description')}
        </div>

        {/* Line list */}
        <div className="max-h-80 overflow-y-auto border border-border rounded">
          <table className="w-full text-sm">
            <thead className="bg-surface-alt sticky top-0 z-10">
              <tr className="text-left text-text-secondary text-xs">
                <th className="px-3 py-1.5">{t('dialogs.gpxPlacement.table.lineName')}</th>
                <th className="px-3 py-1.5">{t('dialogs.gpxPlacement.table.type')}</th>
                <th className="px-3 py-1.5">{t('dialogs.gpxPlacement.table.points')}</th>
                <th className="px-3 py-1.5">{t('dialogs.gpxPlacement.table.zeroDatumStation')}</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((sec, i) => {
                const inputValue = nameInputs[i] ?? sec.defaultName ?? '';
                const nameError = nameErrors[i] ?? null;
                const labelName = inputValue.trim() || sec.ariaLabel;
                return (
                  <tr key={sec.backendIndex} className="border-t border-border">
                    <td className="px-3 py-1.5">
                      <input
                        type="text"
                        value={inputValue}
                        maxLength={MAX_LINE_NAME_CHARS}
                        onChange={(e) => handleNameChange(i, e.target.value)}
                        placeholder={sec.defaultName ?? t('dialogs.gpxPlacement.autoNamePlaceholder')}
                        disabled={isImporting}
                        aria-invalid={nameError !== null}
                        data-testid={`gpx-placement-name-${i}`}
                        aria-label={t('dialogs.gpxPlacement.lineNameAria', { name: sec.ariaLabel })}
                        className={`w-full min-w-[10rem] px-2 py-1 text-sm bg-background border rounded text-text-primary placeholder:text-text-secondary focus:outline-none focus:ring-1 focus:ring-accent disabled:opacity-50 ${
                          nameError ? 'border-error' : 'border-border'
                        }`}
                      />
                      {nameError && (
                        <p className="mt-1 text-xs text-error" data-testid={`gpx-placement-name-error-${i}`}>
                          {nameError}
                        </p>
                      )}
                    </td>
                    <td className="px-3 py-1.5 text-text-secondary whitespace-nowrap">
                      {sec.type === 'track'
                        ? t('dialogs.gpxPlacement.types.track')
                        : t('dialogs.gpxPlacement.types.route')}
                    </td>
                    <td className="px-3 py-1.5 whitespace-nowrap">{sec.pointCount}</td>
                    <td className="px-3 py-1.5">
                      <Select
                        value={String(zeroDatumIndices[i] ?? 0)}
                        data-testid={`gpx-placement-zero-datum-${i}`}
                        onChange={(v) => handleZeroDatumChange(i, parseInt(v, 10))}
                        disabled={isImporting}
                        // A GPX import names no station, so each is seeded with
                        // its index as text (SPEC 4.2): `Station 3` is its name.
                        options={Array.from({ length: sec.pointCount }, (_, si) => {
                          const station = t('dialogs.dmpNewImport.manualPlacing.stationNamed', { name: String(si) });
                          return {
                            value: String(si),
                            label:
                              si === 0
                                ? t('dialogs.gpxSelection.stationFirst', { station })
                                : si === sec.pointCount - 1
                                  ? t('dialogs.gpxSelection.stationLast', { station })
                                  : station,
                          };
                        })}
                        size="sm"
                        aria-label={t('dialogs.gpxPlacement.zeroDatumAria', { name: labelName })}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {lines.length === 0 && (
          <div className="text-sm text-text-secondary text-center py-4">
            {t('dialogs.gpxPlacement.empty')}
          </div>
        )}

        {/* Footer */}
        <div className="flex justify-between pt-4 border-t border-border">
          <Button onClick={handleBack} disabled={isImporting} data-testid="gpx-placement-back">
            {t('dialogs.gpxPlacement.back')}
          </Button>
          <div className="flex gap-2">
            <Button onClick={closeDialog} disabled={isImporting} data-testid="gpx-placement-cancel">
              {t('dialogs.gpxPlacement.cancel')}
            </Button>
            <Button
              variant="primary"
              data-testid="gpx-import-confirm"
              onClick={handleImport}
              disabled={isImporting || hasInvalidName}
            >
              {isImporting ? t('dialogs.gpxPlacement.importing') : t('dialogs.gpxPlacement.import')}
            </Button>
          </div>
        </div>
      </div>
    </DialogWrapper>
  );
}
