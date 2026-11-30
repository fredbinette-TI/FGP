/**
 * Small, dependency-free formatters for the data pages. Locale-agnostic on
 * purpose (default `undefined` locale ⇒ the runtime's) so tests assert against
 * `Intl` output rather than a hardcoded string.
 */

const compact = new Intl.NumberFormat(undefined, {
  notation: 'compact',
  maximumFractionDigits: 1,
});

const plain = new Intl.NumberFormat(undefined);

/** Compact integer for KPI tiles / axes (e.g. `12.3K`). */
export function formatCompact(n: number): string {
  if (!Number.isFinite(n)) return '—';
  return compact.format(n);
}

/** Grouped integer for tables / tooltips (e.g. `12,345`). */
export function formatNumber(n: number): string {
  if (!Number.isFinite(n)) return '—';
  return plain.format(n);
}

/** A share (0..1) as a whole-number percent (e.g. `0.42` → `42%`). */
export function formatPercent(fraction: number): string {
  if (!Number.isFinite(fraction)) return '—';
  return `${Math.round(fraction * 100)}%`;
}

/**
 * A short `MMM D` day label for a chart axis / tooltip, parsed as a UTC calendar
 * day. `day` arrives as a BigQuery DATE/TIMESTAMP string (`YYYY-MM-DD` or ISO);
 * an unparseable value falls back to the raw string rather than `Invalid Date`.
 */
export function formatDay(day: string): string {
  const d = new Date(day);
  if (Number.isNaN(d.getTime())) return day;
  return d.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

/** An ISO timestamp → `YYYY-MM-DD` for compact display of a window bound. */
export function formatIsoDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().slice(0, 10);
}
