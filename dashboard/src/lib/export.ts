/**
 * Dependency-free export helpers for the shareable value report (E11).
 *
 * The `dashboard/` subpackage is deliberately dependency-free (only `react`,
 * `react-dom`, `react-router-dom` — see CLAUDE.md), so there are NO CSV/PDF npm
 * libraries here:
 *  - CSV is built as an RFC-4180 string and downloaded via a `Blob` object URL;
 *  - "PDF" is the browser's own print-to-PDF, driven by `window.print()` plus a
 *    `@media print` report stylesheet (labeled "Print / Save as PDF" — no lib).
 *
 * Every browser-only API touched here (`URL.createObjectURL`, `navigator.clipboard`,
 * `window.print`) is FEATURE-DETECTED so the helpers no-op safely under jsdom /
 * older browsers rather than throwing.
 */

import { formatIsoDate } from './format';
import type { Window } from '../components/WindowControls';

/** One CSV column: a header plus a per-row cell accessor. */
export interface CsvColumn<T> {
  header: string;
  value: (row: T) => string | number;
}

/**
 * Serialise one CSV cell:
 *  - numbers pass through (a non-finite number becomes empty);
 *  - a formula-injection guard prefixes a `'` to any string starting with
 *    `= + - @` (or a leading tab/CR) so a crafted domain/event name can't run as
 *    a formula when the file is opened in Excel/Sheets;
 *  - RFC-4180 quoting wraps a cell containing a comma, quote, CR or LF and
 *    doubles any embedded quote.
 */
function csvCell(value: string | number): string {
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  let s = value ?? '';
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

/** Build an RFC-4180 CSV (CRLF line breaks) from typed columns + rows. */
export function toCsv<T>(columns: CsvColumn<T>[], rows: readonly T[]): string {
  const lines = [
    columns.map((c) => csvCell(c.header)).join(','),
    ...rows.map((row) => columns.map((c) => csvCell(c.value(row))).join(',')),
  ];
  return lines.join('\r\n');
}

/**
 * Trigger a client-side CSV download (`Blob` → object URL → anchor click).
 * Feature-detected: returns `false` (a safe no-op) when `URL.createObjectURL`
 * is unavailable (e.g. jsdom, where tests stub it), `true` when the click fired.
 */
export function downloadCsv(filename: string, csv: string): boolean {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return false;
  }
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
  return true;
}

/** A section + window → a stable CSV filename (`section_since_until.csv`). */
export function reportFilename(section: string, window: Window): string {
  return `${section}_${formatIsoDate(window.since)}_${formatIsoDate(window.until)}.csv`;
}

/**
 * Build a shareable URL (path + querystring) that PINS the current window (and,
 * when given, the conversion `event`) as absolute `since`/`until` — so a
 * recipient sees exactly the same data, not their own now-anchored default.
 * Returns a relative `path?query` string (a valid react-router `to`), or an
 * absolute URL when {@link copyShareLink} resolves it against `location`.
 */
export function buildShareUrl(
  window: Window,
  extra: Record<string, string | undefined> = {},
  path = '',
): string {
  const params = new URLSearchParams();
  params.set('since', window.since);
  params.set('until', window.until);
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined && value !== '') params.set(key, value);
  }
  return `${path}?${params.toString()}`;
}

/** Resolve a relative URL to an absolute one against the current location. */
function toAbsolute(url: string): string {
  const loc = (globalThis as { location?: { href?: string } }).location;
  if (loc?.href) {
    try {
      return new URL(url, loc.href).toString();
    } catch {
      return url;
    }
  }
  return url;
}

/**
 * Copy a share link (resolved to an absolute URL) to the clipboard. Resolves to
 * `true` on success, `false` when the Clipboard API is unavailable or denied
 * (jsdom, insecure context) — the caller degrades gracefully rather than throwing.
 */
export function copyShareLink(url: string): Promise<boolean> {
  const clipboard = (navigator as Navigator | undefined)?.clipboard;
  if (!clipboard || typeof clipboard.writeText !== 'function') {
    return Promise.resolve(false);
  }
  return clipboard.writeText(toAbsolute(url)).then(
    () => true,
    () => false,
  );
}

/**
 * Open the browser print dialog (Print / Save as PDF). Feature-detected: no-ops
 * and returns `false` where `window.print` is unavailable, `true` once called.
 */
export function printReport(): boolean {
  const g = globalThis as { print?: () => void };
  if (typeof g.print === 'function') {
    g.print();
    return true;
  }
  return false;
}
