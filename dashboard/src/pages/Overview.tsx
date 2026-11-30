import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useDocumentTitle } from '../lib/useDocumentTitle';
import { useApi } from '../lib/useApi';
import { fetchIdentitySummary, fetchSummary } from '../lib/api';
import { WindowControls, type Window } from '../components/WindowControls';
import { AsyncSection } from '../components/AsyncSection';
import { StatTiles } from '../components/StatTiles';
import { TrendChart } from '../components/charts/TrendChart';
import { formatCompact, formatNumber } from '../lib/format';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Default window: the trailing 30 days. Computed once per mount. */
function defaultWindow(): Window {
  const until = new Date();
  const since = new Date(until.getTime() - 30 * DAY_MS);
  return { since: since.toISOString(), until: until.toISOString() };
}

/**
 * Overview page (E7) — the top-of-funnel KPIs across the whole graph.
 *
 * One shared window fans out to two FGP-25 endpoints, each in its own
 * `useApi`/`AsyncSection` so one failing never blanks the other:
 *   - identities/summary (the always-present identity_map VIEW) → resolved
 *     identities + edges. Degrades independently of the rollup.
 *   - cross-site/summary (the rollup TABLE; absent when enable_rollups=false ⇒
 *     502) → cross-site persons / distinct sites / events + the daily trend.
 *
 * "Events" is a COUNT-BASED value proxy — the warehouse has no monetary column
 * (see warehouse/ddl/cross_site_value.sql); labelled as such, never dollars.
 */
export function Overview() {
  useDocumentTitle('Overview');

  const [readWindow, setReadWindow] = useState<Window>(defaultWindow);
  const { since, until } = readWindow;

  const identities = useApi(
    (signal) => fetchIdentitySummary({ since, until, signal }),
    [since, until],
  );
  const summary = useApi(
    (signal) => fetchSummary({ since, until, signal }),
    [since, until],
  );

  const identityRows = identities.data?.rows ?? [];
  const latestIdentity = identityRows[identityRows.length - 1];

  const summaryRows = summary.data?.rows ?? [];
  const latestSummary = summaryRows[summaryRows.length - 1];

  const trendSeries = useMemo(
    () => [
      {
        key: 'distinctPersons',
        label: 'Distinct persons',
        color: 'var(--accent)',
        values: summaryRows.map((r) => r.distinctPersons),
      },
      {
        key: 'crossSitePersons',
        label: 'Cross-site persons',
        color: 'var(--success, #3fb950)',
        values: summaryRows.map((r) => r.crossSitePersons),
      },
    ],
    [summaryRows],
  );
  const trendLabels = useMemo(() => summaryRows.map((r) => r.day), [summaryRows]);

  return (
    <section className="page overview">
      <h1 className="page__title">Overview</h1>
      <p className="page__desc">
        Top-line identity and cross-site KPIs over a shared read window. Events
        are a <strong>count-based proxy</strong>, not revenue (see{' '}
        <Link to="/methodology">Methodology</Link>).
      </p>

      <WindowControls value={readWindow} onChange={setReadWindow} />

      {/* Identity KPIs — the always-present identity_map view. */}
      <div className="panel overview__panel">
        <h2>Identity resolution</h2>
        <AsyncSection
          loading={identities.loading}
          error={identities.error}
          isEmpty={!identities.loading && identityRows.length === 0}
          onRetry={identities.reload}
          emptyMessage="No identity activity for this window."
        >
          <StatTiles
            ariaLabel="Latest-day identity metrics"
            tiles={[
              {
                key: 'resolvedIdentities',
                label: 'Resolved identities',
                value: latestIdentity
                  ? formatCompact(latestIdentity.resolvedIdentities)
                  : '—',
                caption: 'distinct resolved ids (latest day)',
              },
              {
                key: 'identityEdges',
                label: 'Identity edges',
                value: latestIdentity
                  ? formatCompact(latestIdentity.identityEdges)
                  : '—',
              },
            ]}
          />
        </AsyncSection>
      </div>

      {/* Cross-site KPIs — the rollup table (degrades independently). */}
      <div className="panel overview__panel">
        <h2>Cross-site footprint</h2>
        <AsyncSection
          loading={summary.loading}
          error={summary.error}
          isEmpty={!summary.loading && summaryRows.length === 0}
          onRetry={summary.reload}
          emptyMessage="No cross-site summary for this window."
        >
          <StatTiles
            ariaLabel="Latest-day cross-site metrics"
            tiles={[
              {
                key: 'crossSitePersons',
                label: 'Cross-site persons',
                value: latestSummary
                  ? formatCompact(latestSummary.crossSitePersons)
                  : '—',
                caption: 'resolved across ≥2 sites',
              },
              {
                key: 'distinctSites',
                label: 'Distinct sites',
                value: latestSummary ? formatNumber(latestSummary.distinctSites) : '—',
              },
              {
                key: 'eventCount',
                label: 'Events (value proxy)',
                value: latestSummary ? formatCompact(latestSummary.eventCount) : '—',
                caption: 'count proxy — no monetary column',
              },
            ]}
          />
        </AsyncSection>
      </div>

      {/* Trend — the daily rollup series. */}
      <div className="panel overview__panel">
        <h2>Trend</h2>
        <AsyncSection
          loading={summary.loading}
          error={summary.error}
          isEmpty={!summary.loading && summaryRows.length === 0}
          onRetry={summary.reload}
          emptyMessage="No cross-site summary for this window."
        >
          <TrendChart
            labels={trendLabels}
            series={trendSeries}
            ariaLabel={`Daily distinct and cross-site persons over ${trendLabels.length} days`}
          />
        </AsyncSection>
      </div>
    </section>
  );
}
