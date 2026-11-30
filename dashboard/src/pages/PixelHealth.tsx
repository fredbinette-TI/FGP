import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useDocumentTitle } from '../lib/useDocumentTitle';
import { useApi } from '../lib/useApi';
import {
  fetchPixelHealth,
  fetchSilentDomains,
  type PixelHealthRow,
} from '../lib/api';
import { WindowControls, type Window } from '../components/WindowControls';
import { AsyncSection } from '../components/AsyncSection';
import { DataTable, type DataTableColumn } from '../components/DataTable';
import { formatNumber, formatIsoDate } from '../lib/format';

const DAY_MS = 24 * 60 * 60 * 1000;

/** A pixel is tagged "Stale" if its last event predates the window end by more
 *  than this many days (a light client-side hint; the silent-domain detector
 *  below is the authoritative operational signal). */
const STALE_DAYS = 1;

/** Default window: the trailing 30 days. Computed once per mount. */
function defaultWindow(): Window {
  const until = new Date();
  const since = new Date(until.getTime() - 30 * DAY_MS);
  return { since: since.toISOString(), until: until.toISOString() };
}

/** Whole days between an ISO `last_seen` and the window end (NaN-safe). */
function daysStale(lastSeen: string, until: string): number {
  const last = new Date(lastSeen).getTime();
  const end = new Date(until).getTime();
  if (Number.isNaN(last) || Number.isNaN(end)) return 0;
  return Math.max(0, (end - last) / DAY_MS);
}

/**
 * Pixel Health page (E9) — the delivery/operational view.
 *
 * Unlike every other analytics page, this reads the base `raw_pixel_events`
 * table AGGREGATE-ONLY (counts + timestamps + the tenant pixel_id label, never
 * an identity/PII column), because "is this pixel still POSTing events?" is a
 * delivery signal, not an identity one — a denied/bot hit still means the pixel
 * is firing, so it is deliberately not consent/bot-gated (see Methodology and
 * `warehouse/README.md`). Two independent sections, each in its own
 * `useApi`/`AsyncSection`:
 *   - pixel-health/summary        → per-pixel delivery DataTable + staleness tag
 *   - pixel-health/silent-domains → the silent-domain alert (banner + table)
 */
export function PixelHealth() {
  useDocumentTitle('Pixel health');

  const [readWindow, setReadWindow] = useState<Window>(defaultWindow);
  const { since, until } = readWindow;

  const health = useApi(
    (signal) => fetchPixelHealth({ since, until, signal }),
    [since, until],
  );
  const silent = useApi(
    (signal) => fetchSilentDomains({ since, until, signal }),
    [since, until],
  );

  const healthRows = health.data?.rows ?? [];
  // Measure staleness against the window the SERVER actually answered for (its
  // `window` echo), falling back to the requested one. The server may default or
  // clamp `until`, so the request value is not always the true window end.
  const staleRef = health.data?.window?.until ?? until;
  const silentRows = silent.data?.rows ?? [];
  const hasSilent = silentRows.length > 0;

  const healthColumns = useMemo<DataTableColumn<PixelHealthRow>[]>(
    () => [
      { key: 'pixelId', header: 'Pixel', render: (r) => r.pixelId },
      {
        key: 'events',
        header: 'Events',
        align: 'right',
        render: (r) => formatNumber(r.events),
      },
      {
        key: 'activeDays',
        header: 'Active days',
        align: 'right',
        render: (r) => formatNumber(r.activeDays),
      },
      {
        key: 'lastSeen',
        header: 'Last seen',
        align: 'right',
        render: (r) => formatIsoDate(r.lastSeen),
      },
      {
        key: 'status',
        header: 'Status',
        render: (r) => {
          const stale = daysStale(r.lastSeen, staleRef) > STALE_DAYS;
          return (
            <span className={`tag${stale ? '' : ' tag--advanced'}`}>
              {stale ? 'Stale' : 'Active'}
            </span>
          );
        },
      },
    ],
    [staleRef],
  );

  return (
    <section className="page pixel-health">
      <h1 className="page__title">Pixel health</h1>
      <p className="page__desc">
        Per-pixel delivery health and a silent-domain alert — over a shared read
        window. This is a <strong>delivery signal</strong> read from raw events
        (counts + timestamps only, never identity/PII), deliberately{' '}
        <strong>not</strong> consent/bot-gated: a denied or bot hit still proves
        the pixel is firing (see <Link to="/methodology">Methodology</Link>).
      </p>

      <WindowControls value={readWindow} onChange={setReadWindow} />

      {/* Silent-domain alert — renders as an alert banner only when non-empty. */}
      <div className="panel pixel-health__panel">
        <h2>Silent-domain alert</h2>
        <p className="panel__sub">
          Pixels that were active earlier in the window but have gone silent in
          the trailing period. An operational heads-up, not authoritative — a
          very-low-traffic pixel can look silent on a short recent window.
        </p>
        <AsyncSection
          loading={silent.loading}
          error={silent.error}
          onRetry={silent.reload}
        >
          {hasSilent ? (
            <>
              <div className="alert" role="alert">
                <strong>
                  {silentRows.length} pixel{silentRows.length === 1 ? '' : 's'} went
                  silent
                </strong>{' '}
                — active earlier in the window but no events in the trailing
                period. Check pixel deployment on the affected domains.
              </div>
              <DataTable
                caption="Silent domains: active in baseline, silent recently"
                captionHidden
                columns={[
                  { key: 'pixelId', header: 'Pixel', render: (r) => r.pixelId },
                  {
                    key: 'baselineEvents',
                    header: 'Baseline events',
                    align: 'right',
                    render: (r) => formatNumber(r.baselineEvents),
                  },
                  {
                    key: 'lastSeen',
                    header: 'Last seen',
                    align: 'right',
                    render: (r) => formatIsoDate(r.lastSeen),
                  },
                ]}
                rows={silentRows}
                rowKey={(r) => r.pixelId}
              />
            </>
          ) : (
            <div className="async async--empty">
              <p className="async__message">
                All domains active — no pixel went silent in this window.
              </p>
            </div>
          )}
        </AsyncSection>
      </div>

      {/* Per-pixel delivery table. */}
      <div className="panel pixel-health__panel">
        <h2>Per-pixel delivery</h2>
        <p className="panel__sub">
          Event volume, active days, and last-seen per pixel in the window.
        </p>
        <AsyncSection
          loading={health.loading}
          error={health.error}
          isEmpty={!health.loading && healthRows.length === 0}
          onRetry={health.reload}
          emptyMessage="No pixel events for this window."
        >
          <DataTable
            caption="Pixels ranked by event volume"
            captionHidden
            columns={healthColumns}
            rows={healthRows}
            rowKey={(r) => r.pixelId}
          />
        </AsyncSection>
      </div>
    </section>
  );
}
