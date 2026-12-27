/**
 * The small badge that marks an imagery provider in Settings: a letter for a
 * known service, a globe for a custom endpoint.
 *
 * Deliberately not the services' logos. Mapbox allows its logo only at a
 * readable size and as its full wordmark, TomTom's needs its prior written
 * approval, and Esri's needs a licence, so a 16 px brand mark in a dropdown is
 * not ours to draw. A neutral badge in the app's own colours tells the entries
 * apart without borrowing anyone's trade dress.
 */

/** Which badge to draw: a known service's id, or `custom`. */
export type ProviderIconKind = 'mapbox' | 'tomtom' | 'esri' | 'custom';

const LETTERS: Record<Exclude<ProviderIconKind, 'custom'>, string> = {
  mapbox: 'M',
  tomtom: 'T',
  esri: 'E',
};

/** The badge for a provider whose service is `service` (`null`: a custom endpoint). */
export function providerIconKind(service: string | null | undefined): ProviderIconKind {
  return service === 'mapbox' || service === 'tomtom' || service === 'esri' ? service : 'custom';
}

export function ProviderIcon({
  kind,
  size = 16,
  className = '',
}: {
  kind: ProviderIconKind;
  size?: number;
  className?: string;
}) {
  const tone = kind === 'custom' ? 'bg-background-50 text-text-secondary' : 'bg-accent-10 text-accent';
  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center rounded border border-border ${tone} ${className}`}
      style={{ width: size, height: size }}
      aria-hidden="true"
      data-testid={`provider-icon-${kind}`}
    >
      {kind === 'custom' ? (
        <svg
          width={Math.round(size * 0.7)}
          height={Math.round(size * 0.7)}
          viewBox="0 0 20 20"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          focusable="false"
        >
          <circle cx="10" cy="10" r="7.5" />
          <ellipse cx="10" cy="10" rx="3.2" ry="7.5" />
          <path d="M2.5 10 H17.5 M4 6 H16 M4 14 H16" />
        </svg>
      ) : (
        <span className="font-semibold leading-none" style={{ fontSize: Math.round(size * 0.6) }}>
          {LETTERS[kind]}
        </span>
      )}
    </span>
  );
}

export default ProviderIcon;
