import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useDocumentTitle } from '../lib/useDocumentTitle';
import { useApi } from '../lib/useApi';
import {
  fetchCoVisitation,
  fetchRealtimeFeed,
  fetchRealtimePulse,
  type RealtimeFeedRow,
} from '../lib/api';
import { AsyncSection } from '../components/AsyncSection';
import { StatTiles } from '../components/StatTiles';
import { DataTable, type DataTableColumn } from '../components/DataTable';
import { BarList } from '../components/charts/BarList';
import { formatCompact, formatNumber, formatIsoDate } from '../lib/format';

const MINUTE_MS = 60 * 1000;

/**
 * Poll cadence. A deliberately conservative fixed interval: this page re-runs a
 * LIVE view query, and every tick is a fresh BigQuery scan. Kept slow (and the
 * window kept to minutes) so the polled partition scan — and its byte cost —
 * stays tiny; the tab-hidden auto-pause and the Live/Paused toggle stop it
 * entirely. Do NOT poll faster than this (see README + the E10 cost note).
 */
const POLL_MS = 12_000;

/** Trailing-window presets (minutes). Minutes, not days — a "now" view. */
const PRESETS = [
  { label: '5m', minutes: 5 },
  { label: '15m', minutes: 15 },
  { label: '60m', minutes: 60 },
] as const;

/** Feed row cap (server clamps to its own ceiling). */
const FEED_LIMIT = 50;

/** A fresh `[now - minutes, now)` window, recomputed on every call so each poll
 *  advances "now" (the server default window is only a fallback). */
function windowFor(minutes: number): { since: string; until: string } {
  const until = new Date();
  const since = new Date(until.getTime() - minutes * MINUTE_MS);
  return { since: since.toISOString(), until: until.toISOString() };
}

/** An ISO timestamp → `HH:MM` UTC for the minute-bucketed feed / last-updated
 *  stamp. Falls back to the raw string rather than `Invalid Date`. */
function formatClock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().slice(11, 16);
}

/**
 * Realtime activity page (E10) — a "now" view of cross-site pixel activity.
 *
 * There is no streaming/SSE surface (the API is read-only, window-bounded, and
 * aggregate-only), so "realtime" here is POLLING a short trailing window on a
 * fixed interval: the same `fetch` → `useApi` → `AsyncSection` path as every
 * other page, re-run on a timer. Counters and the feed read the
 * `cross_site_value` view LIVE (never the day-grained rollup, which drops the
 * current partial day); cross-site "moments" reuse the co-visitation endpoint.
 *
 * Privacy contract (unchanged): every section is COUNTS + tenant labels
 * (+ timestamps) only. The "feed" is an AGGREGATE activity ticker
 * (minute-bucketed counts by pixel/event), never a per-person event stream.
 *
 * Polling pauses automatically when the tab is hidden and via the Live/Paused
 * toggle. Each section has its own `useApi`/`AsyncSection`, so one failing query
 * never blanks the others, and `keepPreviousData` keeps the last values on
 * screen across a background tick instead of flashing a spinner.
 */
export function Realtime() {
  useDocumentTitle('Realtime activity');

  const [minutes, setMinutes] = useState<number>(PRESETS[0].minutes);
  const [live, setLive] = useState(true);
  // Auto-pause when the tab is hidden (no point scanning for a view no one sees).
  const [tabVisible, setTabVisible] = useState(
    typeof document === 'undefined' || document.visibilityState !== 'hidden',
  );

  useEffect(() => {
    const onVisibility = () =>
      setTabVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const polling = live && tabVisible;
  const refreshMs = polling ? POLL_MS : undefined;
  // Shared options: always do an initial load; poll only while live+visible; and
  // keep the last data on screen across a background tick (no per-tick blanking).
  const pollOpts = { refreshMs, keepPreviousData: true };

  const pulse = useApi(
    (signal) => fetchRealtimePulse({ ...windowFor(minutes), signal }),
    [minutes],
    pollOpts,
  );
  const feed = useApi(
    (signal) =>
      fetchRealtimeFeed({ ...windowFor(minutes), limit: FEED_LIMIT, signal }),
    [minutes],
    pollOpts,
  );
  const moments = useApi(
    (signal) => fetchCoVisitation({ ...windowFor(minutes), signal }),
    [minutes],
    pollOpts,
  );

  const pulseRow = pulse.data?.rows[0];
  const feedRows = feed.data?.rows ?? [];
  const momentRows = moments.data?.rows ?? [];
  // "Data through" = the newest window end any section echoed back.
  const lastUpdated = pulse.data?.window.until ?? feed.data?.window.until ?? null;

  const feedColumns = useMemo<DataTableColumn<RealtimeFeedRow>[]>(
    () => [
      { key: 'bucket', header: 'Time', render: (r) => formatClock(r.bucket) },
      { key: 'pixelId', header: 'Pixel', render: (r) => r.pixelId },
      { key: 'eventName', header: 'Event', render: (r) => r.eventName },
      {
        key: 'events',
        header: 'Count',
        align: 'right',
        render: (r) => formatNumber(r.events),
      },
    ],
    [],
  );

  return (
    <section className="page realtime">
      <h1 className="page__title">Realtime activity</h1>
      <p className="page__desc">
        A near-live view of cross-site pixel activity — counters, an aggregate
        ticker, and cross-site moments, polled over a short trailing window.
        There is no event stream: this <strong>polls</strong> the live view on a
        fixed interval and every figure is a <strong>count</strong> (a value
        proxy, not revenue), never per-person data (see{' '}
        <Link to="/methodology">Methodology</Link>).
      </p>

      {/* Control row — window presets, Live/Paused, and the last-updated stamp. */}
      <section className="window-controls realtime__controls" aria-label="Realtime controls">
        <div
          className="window-controls__presets"
          role="group"
          aria-label="Trailing window"
        >
          {PRESETS.map((preset) => (
            <button
              key={preset.label}
              type="button"
              className={`btn${minutes === preset.minutes ? ' btn--active' : ''}`}
              aria-pressed={minutes === preset.minutes}
              onClick={() => setMinutes(preset.minutes)}
            >
              {preset.label}
            </button>
          ))}
        </div>
        <div className="realtime__status">
          <button
            type="button"
            className={`btn${live ? ' btn--active' : ''}`}
            aria-pressed={live}
            onClick={() => setLive((v) => !v)}
          >
            {live ? 'Live' : 'Paused'}
          </button>
          <span className="realtime__stamp" aria-live="polite">
            {lastUpdated
              ? `Data through ${formatIsoDate(lastUpdated)} ${formatClock(lastUpdated)} UTC`
              : 'Awaiting first update…'}
            {live && !tabVisible ? ' · paused (tab hidden)' : ''}
          </span>
        </div>
      </section>

      {/* Counters — the "now" pulse. */}
      <div className="panel realtime__panel">
        <h2>Counters</h2>
        <p className="panel__sub">
          Distinct activity in the trailing {minutes}-minute window. Events are a{' '}
          <strong>count-based value proxy</strong>, not revenue.
        </p>
        <AsyncSection
          loading={pulse.loading}
          error={pulse.error}
          isEmpty={!pulse.loading && !pulseRow}
          onRetry={pulse.reload}
          emptyMessage="No activity in this window yet."
        >
          <StatTiles
            ariaLabel="Realtime counters"
            tiles={[
              {
                key: 'events',
                label: 'Events',
                value: pulseRow ? formatCompact(pulseRow.events) : '—',
                caption: 'count proxy — no monetary column',
              },
              {
                key: 'activeSites',
                label: 'Active sites',
                value: pulseRow ? formatNumber(pulseRow.activeSites) : '—',
              },
              {
                key: 'persons',
                label: 'Persons',
                value: pulseRow ? formatCompact(pulseRow.persons) : '—',
                caption: 'distinct resolved persons',
              },
              {
                key: 'crossSitePersons',
                label: 'Cross-site persons',
                value: pulseRow ? formatCompact(pulseRow.crossSitePersons) : '—',
                caption: 'resolved across ≥2 sites',
              },
            ]}
          />
        </AsyncSection>
      </div>

      {/* Live feed — the aggregate activity ticker. */}
      <div className="panel realtime__panel">
        <h2>Live feed</h2>
        <p className="panel__sub">
          Minute-bucketed activity, newest first. This is an{' '}
          <strong>aggregate ticker</strong> (counts by pixel + event), not a
          per-person event stream.
        </p>
        <AsyncSection
          loading={feed.loading}
          error={feed.error}
          isEmpty={!feed.loading && feedRows.length === 0}
          onRetry={feed.reload}
          emptyMessage="No events in this window yet."
        >
          <DataTable
            caption="Recent activity by minute, pixel, and event"
            captionHidden
            columns={feedColumns}
            rows={feedRows}
            rowKey={(r) => `${r.bucket}-${r.pixelId}-${r.eventName}`}
          />
        </AsyncSection>
      </div>

      {/* Cross-site moments — co-visitation over the same short window. */}
      <div className="panel realtime__panel">
        <h2>Cross-site moments</h2>
        <p className="panel__sub">
          Site pairs sharing a resolved person in this window — the cross-site
          signal "right now". Aggregate counts + tenant labels only.
        </p>
        <AsyncSection
          loading={moments.loading}
          error={moments.error}
          isEmpty={!moments.loading && momentRows.length === 0}
          onRetry={moments.reload}
          emptyMessage="No cross-site moments in this window yet."
        >
          <BarList
            ariaLabel="Site pairs by shared persons"
            valueLabel="shared persons"
            items={momentRows.map((r, i) => ({
              key: `${r.siteA}-${r.siteB}-${i}`,
              label: `${r.siteA} × ${r.siteB}`,
              value: r.sharedPersons,
            }))}
          />
        </AsyncSection>
      </div>
    </section>
  );
}
