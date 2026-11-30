import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import {
  buildShareUrl,
  copyShareLink,
  downloadCsv,
  printReport,
  toCsv,
  type CsvColumn,
} from '../lib/export';
import type { Window } from './WindowControls';

/**
 * A CSV download spec: the filename plus the columns + rows to serialise. Kept
 * generic (like {@link CsvColumn}) so each report section builds its own from the
 * same row shapes it already maps inline.
 */
export interface CsvSpec<T = unknown> {
  filename: string;
  columns: CsvColumn<T>[];
  rows: readonly T[];
}

/**
 * Type-erase a per-section {@link CsvSpec} so the (non-generic) {@link ReportActions}
 * `csv` prop can accept a spec built for any row shape without a lossy cast: each
 * column's accessor is rewrapped to take `unknown` and coerce internally.
 */
export function toErasedSpec<T>(spec: CsvSpec<T>): CsvSpec {
  return {
    filename: spec.filename,
    columns: spec.columns.map((c) => ({
      header: c.header,
      value: (row: unknown) => c.value(row as T),
    })),
    rows: spec.rows as readonly unknown[],
  };
}

/** How long the "Copy link" button shows its confirmation before reverting. */
const COPIED_RESET_MS = 2000;

export interface CsvButtonProps<T> {
  spec: CsvSpec<T>;
  /** Button label; defaults to "Download CSV". */
  label?: string;
  disabled?: boolean;
}

/**
 * A reusable per-section CSV download button. Dependency-free: builds the CSV
 * on click and hands it to {@link downloadCsv} (feature-detected). Kept generic
 * like `DataTable`/`Tabs`/`StatTiles`.
 */
export function CsvButton<T>({ spec, label = 'Download CSV', disabled }: CsvButtonProps<T>) {
  return (
    <button
      type="button"
      className="btn csv-button"
      disabled={disabled || spec.rows.length === 0}
      onClick={() => downloadCsv(spec.filename, toCsv(spec.columns, spec.rows))}
    >
      {label}
    </button>
  );
}

export interface ReportActionsProps {
  /** The resolved read window pinned into the share link. */
  window: Window;
  /** Optional conversion event carried in the share link. */
  event?: string;
  /** Optional primary CSV download shown in the bar (e.g. the summary). */
  csv?: CsvSpec;
}

/**
 * The report action bar for the shareable value report (E11): **Copy link**
 * (writes a window-pinned, absolute URL to the clipboard), an optional primary
 * **Download CSV**, and **Print / Save as PDF** (the browser's own print dialog
 * + the `@media print` report stylesheet — no PDF library).
 *
 * Every browser API it touches is feature-detected in `lib/export.ts`, so it
 * degrades to a no-op under jsdom rather than throwing.
 */
export function ReportActions({ window, event, csv }: ReportActionsProps) {
  const { pathname } = useLocation();
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const onCopy = useCallback(async () => {
    const url = buildShareUrl(window, { event }, pathname);
    const ok = await copyShareLink(url);
    setCopied(ok);
    if (ok) {
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), COPIED_RESET_MS);
    }
  }, [window, event, pathname]);

  return (
    <div className="report-actions" role="group" aria-label="Report actions">
      <button type="button" className="btn" onClick={onCopy}>
        {copied ? 'Link copied ✓' : 'Copy link'}
      </button>
      {csv ? <CsvButton spec={csv} /> : null}
      <button type="button" className="btn" onClick={() => printReport()}>
        Print / Save as PDF
      </button>
    </div>
  );
}
