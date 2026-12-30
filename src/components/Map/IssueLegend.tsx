import { useId, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getMapThemeColors, getThemeColor } from '../../utils/themeColors';
import { useUIStore } from '../../store/uiStore';
import { useColorScaleStore } from '../../store/colorScaleStore';
import { useEffectivePalette, useHiddenIssues } from '../../store/colorScalePalette';
import type { SurveyData } from '../../types/survey-data';
import type { LoopClosure } from '../../types/project';
import { issueScoreColor } from './surveyLayer/issueColor';
import { LENGTH_DELTA_MIN_INCLINATION_DEG, SCORE_MAX, SCORE_WARNING } from './surveyLayer/shotQuality';
import { ISSUE_METRICS, positionToScore, scoreToPosition } from './surveyLayer/issueScale';
import { issuePaletteFor } from './colorScale/useIssueScale';
import { IconButton } from '../common/Button';
import { LegendCogPopover } from './colorScale/LegendCogPopover';
import { IssueScaleEditor } from './colorScale/IssueScaleEditor';

interface IssueLegendProps {
  /** Survey Issues paints the map: show the colour ramp. */
  showRamp: boolean;
  /** The Errors labels are on: offer the abbreviation key. */
  showKey: boolean;
  /** CSS selector of another bottom-left legend currently on screen (depth /
   *  distance / gas); the key then sits to its right instead of on top of it. */
  besideSelector?: string | null;
  /** The survey and its loop closures, for the cog's histograms. */
  surveyData?: SurveyData | null;
  closures?: readonly LoopClosure[] | undefined;
}

const BAR_HEIGHT = 90;
const RAMP_STOPS = 16;
const POPOVER_WIDTH = 340;
const NO_CLOSURES: readonly LoopClosure[] = [];

/** Vertical position (px from the top of the bar) of a score: the palette's
 *  end (3) at the top, its middle (the warn level) halfway. */
const yOf = (score: number) => BAR_HEIGHT * (1 - scoreToPosition(score));

/**
 * The Survey Issues legend, bottom-left like the depth / distance legends,
 * with the cog that opens the Survey Issues colour settings:
 *  - the ramp: the palette's start where a shot's readings agree, its middle at
 *    an error's warn level, its end at the max level or for an error;
 *  - the Errors labels key: what Δaz, Δinc, Δi/d, ΔL and the closure label mean
 *    (only the errors that are switched on).
 */
export function IssueLegend({
  showRamp,
  showKey,
  besideSelector = null,
  surveyData = null,
  closures = NO_CLOSURES,
}: IssueLegendProps) {
  const gradientId = useId();
  const keyId = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  const [keyOpen, setKeyOpen] = useState(false);
  useLayoutEffect(() => {
    if (!showKey) setKeyOpen(false);
  }, [showKey]);
  const { t } = useTranslation();
  // Re-render on theme change so text colours stay correct.
  useUIStore((s) => s.resolvedTheme);
  const choice = useEffectivePalette('issues');
  const hidden = useHiddenIssues();
  const setPalettePreview = useColorScaleStore((s) => s.setPalettePreview);
  const setIssueLevels = useColorScaleStore((s) => s.setIssueLevels);
  const textColor = getThemeColor('--cc-depth-text');
  const textHaloAlt = getThemeColor('--cc-text-halo-alt');
  const left = useBesideOffset(besideSelector);

  if (!showRamp && !showKey) return null;
  const theme = getMapThemeColors();
  const palette = issuePaletteFor(choice);
  const toggleLabel = t(keyOpen ? 'map.issueLegend.hideKey' : 'map.issueLegend.showKey');
  const metrics = ISSUE_METRICS.filter((id) => !hidden.includes(id));
  const stops = Array.from({ length: RAMP_STOPS + 1 }, (_, k) => k / RAMP_STOPS);

  // End a preview the popover started (a hovered palette, a dragged handle).
  const endPreview = () => {
    if (useColorScaleStore.getState().palettePreview?.kind === 'issues') setPalettePreview(null);
    const drag = useColorScaleStore.getState().issuePreview;
    if (drag) setIssueLevels(drag.id, useColorScaleStore.getState().issueLevels[drag.id] ?? null, false);
  };

  return (
    <div
      data-testid="issue-legend-slot"
      data-legend-slot
      className="flex flex-col"
      style={{ position: 'absolute', bottom: 50, left: 10 + left, zIndex: 1, maxHeight: 'calc(100% - 100px)' }}
    >
      <div
        ref={cardRef}
        data-testid="issue-legend"
        className="flex min-h-0 flex-col gap-1 rounded border border-border"
        style={{ background: textHaloAlt, color: textColor, padding: showRamp ? 8 : 4, width: showRamp ? 180 : undefined }}
        onPointerDown={(e) => e.stopPropagation()}
        onPointerUp={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
        onWheel={(e) => e.stopPropagation()}
      >
        {/* Grow up from the bottom anchor. Keep both controls at the same
            screen coordinates, even when the key is wider than its buttons. */}
        {showKey && (
          <div id={keyId} hidden={!keyOpen} className="overflow-y-auto">
            {keyOpen && (
              <div
                data-testid="issue-legend-key"
                className="flex flex-col gap-0.5 border-b border-border pb-1 text-[10px]"
                style={{ width: showRamp ? undefined : 180 }}
              >
                <span className="text-[11px] font-semibold">{t('map.issueLegend.keyTitle')}</span>
                {metrics.length === 0 && <span data-testid="issue-legend-key-none">{t('map.issueLegend.allOff')}</span>}
                {metrics.map((id) => (
                  <span key={id} data-testid={`issue-legend-key-${id}`} className="flex gap-1">
                    <span className="w-7 shrink-0 font-semibold">{t(`map.errorLabels.abbrev.${id}`)}</span>
                    <span>{t(`map.issueLegend.key.${id}`, { degrees: LENGTH_DELTA_MIN_INCLINATION_DEG })}</span>
                  </span>
                ))}
              </div>
            )}
          </div>
        )}
        <div className="flex items-center gap-1">
          {showRamp && <span className="mr-auto text-[11px] font-semibold">{t('map.issueLegend.title')}</span>}
          <LegendCogPopover id="issues" title={t('map.issueScale.title')} width={POPOVER_WIDTH} cardRef={cardRef} onClose={endPreview}>
            {(popRef) => <IssueScaleEditor surveyData={surveyData} closures={closures} pickerPortalInto={popRef} />}
          </LegendCogPopover>
          {showKey && (
            <IconButton
              type="button"
              size="sm"
              icon={<span aria-hidden className="text-sm font-bold">?</span>}
              variant={keyOpen ? 'primary' : 'ghost'}
              tooltip={toggleLabel}
              aria-label={toggleLabel}
              aria-expanded={keyOpen}
              aria-controls={keyId}
              data-testid="issue-legend-key-toggle"
              onClick={(e) => {
                // WebKit does not focus buttons on pointer clicks by default.
                e.currentTarget.focus({ preventScroll: true });
                setKeyOpen((open) => !open);
              }}
              onKeyDown={(e) => {
                if (e.key !== 'Escape' || !keyOpen) return;
                e.preventDefault();
                e.stopPropagation();
                setKeyOpen(false);
              }}
            />
          )}
        </div>
        {showRamp && (
          <div data-testid="issue-legend-ramp" className="flex gap-1.5">
            <svg width="16" height={BAR_HEIGHT} role="img" aria-label={t('map.issueLegend.aria')}>
              <defs>
                <linearGradient id={gradientId} x1="0%" y1="0%" x2="0%" y2="100%">
                  {stops.map((p) => (
                    <stop
                      key={p}
                      offset={`${(p * 100).toFixed(2)}%`}
                      stopColor={issueScoreColor(theme, positionToScore(1 - p), palette)}
                    />
                  ))}
                </linearGradient>
              </defs>
              <rect width="16" height={BAR_HEIGHT} fill={`url(#${gradientId})`} rx="2" />
            </svg>
            <div style={{ position: 'relative', height: BAR_HEIGHT, minWidth: 112, fontSize: 10 }}>
              {[
                [SCORE_MAX, t('map.issueLegend.error'), 'issue-legend-error'],
                [SCORE_WARNING, t('map.issueLegend.warning'), 'issue-legend-warning'],
                [0, t('map.issueLegend.clear'), 'issue-legend-clear'],
              ].map(([score, label, testId]) => (
                <span
                  key={testId as string}
                  data-testid={testId as string}
                  style={{
                    position: 'absolute',
                    left: 0,
                    top: Math.min(Math.max(yOf(score as number) - 7, 0), BAR_HEIGHT - 14),
                    whiteSpace: 'nowrap',
                    textShadow: `0 1px 2px ${textHaloAlt}`,
                  }}
                >
                  {label}
                </span>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * The selector of the other bottom-left legend on screen, if any, for
 * `besideSelector`. Each state names its exact element (the loading cue and the
 * finished legend are different nodes), so a swap between them changes the
 * selector and the offset is measured again.
 */
export function otherLegendSelector(on: {
  depth: boolean;
  distance: boolean;
  distanceReady: boolean;
  gas: boolean;
  gasReady: boolean;
}): string | null {
  if (on.gas) return on.gasReady ? '[data-testid="gas-legend"]' : '[data-testid="gas-legend-loading"]';
  if (on.distance) return on.distanceReady ? '[data-testid="distance-legend"]' : '[data-testid="distance-legend-loading"]';
  if (on.depth) return '[data-testid="depth-legend"]';
  return null;
}

/** Width (+ gap) of the legend matched by `selector`, kept current while it is
 *  on screen; 0 when there is none. */
function useBesideOffset(selector: string | null): number {
  const [offset, setOffset] = useState(0);
  const observer = useRef<ResizeObserver | null>(null);
  useLayoutEffect(() => {
    const found = selector ? document.querySelector<HTMLElement>(selector) : null;
    // The legend's whole slot when it has one, so its cog is cleared too.
    const el = found?.closest<HTMLElement>('[data-legend-slot]') ?? found;
    const measure = () => setOffset(el ? el.offsetWidth + 8 : 0);
    measure();
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    observer.current = new ResizeObserver(measure);
    observer.current.observe(el);
    return () => observer.current?.disconnect();
  }, [selector]);
  return offset;
}
