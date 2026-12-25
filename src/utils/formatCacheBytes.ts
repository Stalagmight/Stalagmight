import { formatFixed } from '../i18n/format';

/** A byte count for the tile cache readouts, e.g. "12.5 MB". */
export function formatCacheBytes(bytes: number | bigint): string {
  const value = typeof bytes === 'bigint' ? Number(bytes) : bytes;
  if (value === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(value) / Math.log(k));
  const scaled = value / Math.pow(k, i);
  return `${formatFixed(scaled, undefined, 1)} ${sizes[i]}`;
}
