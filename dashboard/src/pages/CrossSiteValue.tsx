import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useDocumentTitle } from '../lib/useDocumentTitle';
import { useApi } from '../lib/useApi';
import { useWindowParams } from '../lib/useWindowParams';
import {
  fetchAssistedLeads,
  fetchCoVisitation,
  fetchSharedUsers,
  fetchSummary,
  type AssistedLeadsRow,
  type CoVisitationRow,
  type SharedUsersRow,
  type SummaryRow,
} from '../lib/api';
import { WindowControls } from '../components/WindowControls';
import { AsyncSection } from '../components/AsyncSection';
import { StatTiles } from '../components/StatTiles';
import { ReportActions, CsvButton, toErasedSpec } from '../components/ReportActions';
import { buildShareUrl, reportFilename, type CsvColumn } from '../lib/export';
import { TrendChart } from '../components/charts/TrendChart';
import { BarList } from '../components/charts/BarList';
import { formatCompact, formatIsoDate, formatNumber } from '../lib/format';

/**
 * Cross-site value page (E6) — the first data-wired page in the SPA, and (E11)
 * "the value report": a URL-deep-linkable read window plus shareable export.
 *
 * One shared window fans out to four FGP-25 endpoints, each in its own
 * `useApi`/`AsyncSection` so a slow or failed heavy view never blocks the
 * rollup-backed trend:
 *   - trend       → /api/cross-site/summary   (daily footprint + KPI tiles)
 *   - A/B         → /api/cross-site/co-visitation (site pairs sharing persons)
 *   - journeys    → /api/cross-site/assisted-leads (gated on a conversion event)
 *   - confidence  → /api/cross-site/shared-users (reach distribution + caveat)
 *
 * E11 layers on top:
 *   - the window + `event` are URL-addressable (`useWindowParams` ⇒
 *     `?since=&until=&event=`), so any view is a shareable/bookmarkable link;
 *   - a `ReportActions` bar (Copy link · Download CSV · Print / Save as PDF) and
 *     per-section `CsvButton`s make the page an exportable report;
 *   - contextual cross-links carry the current window to the sibling pages.
 *
 * "$" / value is a COUNT-BASED PROXY only — the warehouse has no monetary column
 * (see warehouse/ddl/cross_site_value.sql). We label event/reach counts as a
 * proxy with a caveat and never fabricate dollars; likewise "confidence" is a
 * qualitative framing (reach + methodology gates), not an invented percentage.
 */
export function CrossSiteValue() {
  useDocumentTitle('Cross-site value');

  const { window: readWindow, setWindow, event, setEvent } = useWindowParams();
  const [eventDraft, setEventDraft] = useState(event);

  const { since, until } = readWindow;

  const summary = useApi(
    (signal) => fetchSummary({ since, until, signal }),
    [since, until],
  );
  const coVisitation = useApi(
    (signal) => fetchCoVisitation({ since, until, signal }),
    [since, until],
  );
  const sharedUsers = useApi(
    (signal) => fetchSharedUsers({ since, until, signal }),
    [since, until],
  );
  const assistedLeads = useApi(
    (signal) => fetchAssistedLeads({ since, until, event, signal }),
    [since, until, event],
    { enabled: event.trim() !== '' },
  );

  // KPI tiles + trend series derive from the summary rows (ordered by day).
  const summaryRows = summary.data?.rows ?? [];
  const latest = summaryRows[summaryRows.length - 1];
  const coVisitationRows = coVisitation.data?.rows ?? [];
  const sharedUsersRows = sharedUsers.data?.rows ?? [];
  const assistedRows = assistedLeads.data?.rows ?? [];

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

  // ---- CSV column specs (reuse the same shapes mapped into the charts) ------
  const summaryCsv: CsvColumn<SummaryRow>[] = [
    { header: 'Day', value: (r) => r.day },
    { header: 'Distinct persons', value: (r) => r.distinctPersons },
    { header: 'Cross-site persons', value: (r) => r.crossSitePersons },
    { header: 'Distinct sites', value: (r) => r.distinctSites },
    { header: 'Events (count proxy)', value: (r) => r.eventCount },
  ];
  const coVisitationCsv: CsvColumn<CoVisitationRow>[] = [
    { header: 'Site A', value: (r) => r.siteA },
    { header: 'Site B', value: (r) => r.siteB },
    { header: 'Shared persons', value: (r) => r.sharedPersons },
  ];
  const reachCsv: CsvColumn<SharedUsersRow>[] = [
    { header: 'Sites touched', value: (r) => r.siteCount },
    { header: 'Persons', value: (r) => r.persons },
  ];
  const assistedCsv: CsvColumn<AssistedLeadsRow>[] = [
    { header: 'Assisting site', value: (r) => r.assistingSite },
    { header: 'Converting site', value: (r) => r.convertingSite },
    { header: 'Assisted conversions', value: (r) => r.assistedConversions },
  ];

  return (
    <section className="page cross-site">
      <h1 className="page__title">Cross-site value</h1>
      <p className="page__desc">
        Cross-site footprint, co-visitation, assisted journeys, and reach — over a
        shared read window. Value is a{' '}
        <strong>count-based proxy</strong>, not revenue (see{' '}
        <Link to="/methodology">Methodology</Link>).
      </p>

      {/* Print-only report header: makes the printed PDF self-describing. Hidden
          on screen via `.report-print-header { display: none }`. */}
      <div className="report-print-header">
        <h2>Cross-site value report</h2>
        <p>
          Window {formatIsoDate(since)} → {formatIsoDate(until)}
          {event.trim() !== '' ? ` · conversion event “${event}”` : ''}.
        </p>
        <p>
          Value is a <strong>count-based proxy, not revenue</strong> — the
          warehouse has no monetary column.
        </p>
      </div>

      <WindowControls value={readWindow} onChange={setWindow} />

      <ReportActions
        window={readWindow}
        event={event}
        csv={toErasedSpec({
          filename: reportFilename('cross-site-summary', readWindow),
          columns: summaryCsv,
          rows: summaryRows,
        })}
      />

      {/* KPI tiles — latest day of the summary window. */}
      <div className="panel cross-site__panel">
        <h2>Latest day</h2>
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
                key: 'distinctPersons',
                label: 'Distinct persons',
                value: latest ? formatCompact(latest.distinctPersons) : '—',
              },
              {
                key: 'crossSitePersons',
                label: 'Cross-site persons',
                value: latest ? formatCompact(latest.crossSitePersons) : '—',
                caption: 'resolved across ≥2 sites',
              },
              {
                key: 'distinctSites',
                label: 'Distinct sites',
                value: latest ? formatNumber(latest.distinctSites) : '—',
              },
              {
                key: 'eventCount',
                label: 'Events (value proxy)',
                value: latest ? formatCompact(latest.eventCount) : '—',
                caption: 'count proxy — no monetary column',
              },
            ]}
          />
          <p className="cross-site__crosslink">
            <Link to={buildShareUrl(readWindow, {}, '/people')}>
              Explore the resolved-person graph for this window →
            </Link>
          </p>
        </AsyncSection>
      </div>

      {/* Trend — the daily rollup series. */}
      <div className="panel cross-site__panel">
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
          {summaryRows.length > 0 ? (
            <div className="cross-site__section-actions">
              <CsvButton
                label="Download trend CSV"
                spec={{
                  filename: reportFilename('cross-site-summary', readWindow),
                  columns: summaryCsv,
                  rows: summaryRows,
                }}
              />
            </div>
          ) : null}
        </AsyncSection>
      </div>

      {/* A/B — co-visitation site pairs. */}
      <div className="panel cross-site__panel">
        <h2>Co-visitation (site pairs)</h2>
        <p className="panel__sub">Resolved persons shared between a pair of sites.</p>
        <AsyncSection
          loading={coVisitation.loading}
          error={coVisitation.error}
          isEmpty={!coVisitation.loading && coVisitationRows.length === 0}
          onRetry={coVisitation.reload}
          emptyMessage="No shared-person pairs for this window."
        >
          <BarList
            ariaLabel="Site pairs by shared persons"
            valueLabel="shared persons"
            items={coVisitationRows.map((r, i) => ({
              key: `${r.siteA}-${r.siteB}-${i}`,
              label: `${r.siteA} × ${r.siteB}`,
              value: r.sharedPersons,
            }))}
          />
          {coVisitationRows.length > 0 ? (
            <div className="cross-site__section-actions">
              <CsvButton
                label="Download co-visitation CSV"
                spec={{
                  filename: reportFilename('cross-site-covisitation', readWindow),
                  columns: coVisitationCsv,
                  rows: coVisitationRows,
                }}
              />
              <Link to={buildShareUrl(readWindow, {}, '/sites')}>
                View the domain overlap matrix →
              </Link>
            </div>
          ) : null}
        </AsyncSection>
      </div>

      {/* Journeys — assisted leads, gated on a conversion event name. */}
      <div className="panel cross-site__panel">
        <h2>Assisted journeys</h2>
        <p className="panel__sub">
          A touch on one site preceding a conversion on another. Enter the
          conversion event to run this view — there is no canonical conversion
          event, so it is required.
        </p>
        <form
          className="cross-site__event-form"
          onSubmit={(e) => {
            e.preventDefault();
            setEvent(eventDraft.trim());
          }}
        >
          <label className="window-controls__field">
            <span>Conversion event</span>
            <input
              type="text"
              value={eventDraft}
              placeholder="e.g. purchase"
              aria-label="Conversion event name"
              onChange={(e) => setEventDraft(e.target.value)}
            />
          </label>
          <button type="submit" className="btn">
            Run
          </button>
        </form>
        {event.trim() === '' ? (
          <div className="async async--empty">
            <p className="async__message">
              Enter a conversion event name above to load assisted journeys.
            </p>
          </div>
        ) : (
          <AsyncSection
            loading={assistedLeads.loading}
            error={assistedLeads.error}
            isEmpty={!assistedLeads.loading && assistedRows.length === 0}
            onRetry={assistedLeads.reload}
            emptyMessage={`No assisted conversions for “${event}” in this window.`}
          >
            <BarList
              ariaLabel="Assisting sites by assisted conversions"
              valueLabel="assisted conversions"
              color="var(--success, #3fb950)"
              items={assistedRows.map((r, i) => ({
                key: `${r.convertingSite}-${r.assistingSite}-${i}`,
                label: `${r.assistingSite} → ${r.convertingSite}`,
                sublabel: 'assist → conversion',
                value: r.assistedConversions,
              }))}
            />
            {assistedRows.length > 0 ? (
              <div className="cross-site__section-actions">
                <CsvButton
                  label="Download assisted-journeys CSV"
                  spec={{
                    filename: reportFilename('cross-site-assisted', readWindow),
                    columns: assistedCsv,
                    rows: assistedRows,
                  }}
                />
                <Link to={buildShareUrl(readWindow, { event }, '/leads')}>
                  Open the Leads report for “{event}” →
                </Link>
              </div>
            ) : null}
          </AsyncSection>
        )}
      </div>

      {/* Confidence — cross-site reach distribution + methodology caveat. */}
      <div className="panel cross-site__panel">
        <h2>Reach &amp; confidence</h2>
        <p className="panel__sub">
          How many resolved persons touched N sites. Framed as a qualitative
          confidence signal, not a numeric score: reach depends on the{' '}
          <code>device_fp</code> re-link gate and the single-hop (D1) resolution
          limit (see <Link to="/methodology">Methodology</Link>).
        </p>
        <AsyncSection
          loading={sharedUsers.loading}
          error={sharedUsers.error}
          isEmpty={!sharedUsers.loading && sharedUsersRows.length === 0}
          onRetry={sharedUsers.reload}
          emptyMessage="No cross-site reach for this window."
        >
          <BarList
            ariaLabel="Cross-site reach: persons by number of sites touched"
            valueLabel="persons"
            items={sharedUsersRows.map((r) => ({
              key: `sites-${r.siteCount}`,
              label: `${r.siteCount} sites`,
              value: r.persons,
            }))}
          />
          {sharedUsersRows.length > 0 ? (
            <div className="cross-site__section-actions">
              <CsvButton
                label="Download reach CSV"
                spec={{
                  filename: reportFilename('cross-site-reach', readWindow),
                  columns: reachCsv,
                  rows: sharedUsersRows,
                }}
              />
            </div>
          ) : null}
        </AsyncSection>
      </div>
    </section>
  );
}
