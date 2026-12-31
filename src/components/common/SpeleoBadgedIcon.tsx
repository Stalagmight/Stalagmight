import type { ReactNode } from 'react';
import { SpeleoDbLogo } from './SpeleoDbLogo';

/**
 * The SpeleoDB mark with a small state/action badge composited onto its corner
 * (shared by every SpeleoDB mark: the Home screen's buttons, the project cards'
 * lock badge, the SpeleoDB tab and the menu rows, so they speak the same visual
 * language). The badge is a dark disc holding a
 * `currentColor` glyph, coloured by `badgeColor`.
 */
export function SpeleoBadgedIcon({
  badge,
  badgeColor,
  size = 20,
  tint,
  testIdPrefix,
}: {
  /**
   * Omit for the bare mark. "No badge" is a real state, not an absence: an
   * unlocked SpeleoDB project is the resting case, and a resting case should not
   * be decorated. Expressing it here keeps callers on one code path instead of
   * special-casing a bare `SpeleoDbLogo`.
   */
  badge?: ReactNode;
  badgeColor?: string | undefined;
  size?: number;
  /** Recolour the MARK itself (#270: yellow while there are un-pushed local edits). */
  tint?: string | undefined;
  /** Stable prefix that keeps the nested logo and badge IDs unique at every call site. */
  testIdPrefix: string;
}) {
  return (
    <span className="relative inline-flex">
      <SpeleoDbLogo
        size={size}
        tint={tint}
        testId={`${testIdPrefix}-logo`}
      />
      {/* The disc is the panel BACKGROUND colour (like the DisplayMenu badge-bg,
          fill: var(--cc-panel)) so it knocks the icon out around the badge - a
          cutout, not a coloured circle. */}
      {badge != null && (
        <span
          className={`absolute -bottom-1 -right-1 flex items-center justify-center rounded-full bg-panel p-[1px] ${badgeColor ?? ''}`}
          data-testid={`${testIdPrefix}-state-badge`}
        >
          {badge}
        </span>
      )}
    </span>
  );
}

export function PenGlyph({ size = 11 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      {/* barrel, running top-right to bottom-left */}
      <path d="M10.6 1.4l2.6 2.6-7.4 7.4-2.6-2.6z" />
      {/* nib, tapering to the writing tip */}
      <path d="M3.2 8.8l2.6 2.6-4 2z" />
      {/* ferrule band, knocked out in the panel colour */}
      <path d="M8.8 3.2l2.6 2.6-0.7 0.7-2.6-2.6z" style={{ fill: 'var(--cc-panel)' }} />
    </svg>
  );
}

/** Filled hourglass glyph (someone else is editing). */
export function HourglassGlyph({ size = 10 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M4 2h8v3L8 8 4 5V2zM4 14h8v-3L8 8l-4 3v3z" />
    </svg>
  );
}

/** Filled two-arrow circular glyph (refresh / sync with the server). */
export function RefreshGlyph({ size = 10 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 4V1L8 5l4 4V6c3.31 0 6 2.69 6 6 0 1.01-.25 1.97-.7 2.8l1.46 1.46C19.54 15.03 20 13.57 20 12c0-4.42-3.58-8-8-8zm0 14c-3.31 0-6-2.69-6-6 0-1.01.25-1.97.7-2.8L5.24 7.74C4.46 8.97 4 10.43 4 12c0 4.42 3.58 8 8 8v3l4-4-4-4v3z" />
    </svg>
  );
}

