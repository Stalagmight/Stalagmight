import { formatNumber } from '../i18n/format';

const DAY = 86_400;
const HOUR = 3_600;
const MINUTE = 60;

/**
 * How long a provider lets a tile stay, in its largest whole unit: "90 days",
 * "1 day", "6 hours". Rounded down, so it never claims a tile stays longer
 * than it does (36 hours reads "1 day").
 */
export function formatTileLifetime(seconds: number): string {
  const unit = (value: number, name: 'day' | 'hour' | 'minute') =>
    formatNumber(value, undefined, { style: 'unit', unit: name, unitDisplay: 'long', maximumFractionDigits: 0 });
  if (seconds >= DAY) return unit(Math.floor(seconds / DAY), 'day');
  if (seconds >= HOUR) return unit(Math.floor(seconds / HOUR), 'hour');
  return unit(Math.max(1, Math.floor(seconds / MINUTE)), 'minute');
}
