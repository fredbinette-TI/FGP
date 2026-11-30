import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useDocumentTitle } from '../lib/useDocumentTitle';
import { useApi } from '../lib/useApi';
import { useWindowParams } from '../lib/useWindowParams';
import {
  fetchAssistedLeads,
  fetchLeadsBySite,
  fetchLeadsSummary,
  type LeadsBySiteRow,
} from '../lib/api';
import { WindowControls } from '../components/WindowControls';
import { AsyncSection } from '../components/AsyncSection';
import { StatTiles } from '../components/StatTiles';
import { TrendChart } from '../components/charts/TrendChart';
import { BarList } from '../components/charts/BarList';
import { DataTable, type DataTableColumn } from '../components/DataTable';
import { buildShareUrl } from '../lib/export';
import { formatCompact, formatNumber } from '../lib/format';

/**
 * Leads page (E9) — the conversion/identity view.
 *
 * Every section here reads the consent+bot-gated `cross_site_value` view, so a
 * conversion event name is REQUIRED (event_name is a free STRING with no
 * canonical "lead" value). The whole page is gated behind an event input so we
 * never fire a guaranteed 400 (same pattern as CrossSiteValue's assisted
 * journeys); once an event is entered, one shared window fans out to three
 * endpoints, each in its own `useApi`/`AsyncSection`:
 *   - leads/summary        → daily leads trend + KPI tiles
 *   - leads/by-site        → leads per domain (BarList + a DataTable)
 *   - cross-site/assisted-leads → the cross-site assist (reused from E6)
 *
 * Resolved-only: leads over `cross_site_value` exclude anonymous (unanchored)
 * conversions (the inherited D1 single-hop limit) — cross-linked to Methodology.
 */
export function Leads() {
  useDocumentTitle('Leads');

  const { window: readWindow, setWindow, event, setEvent } = useWindowParams();
  const [eventDraft, setEventDraft] = useState(event);

  const { since, until } = readWindow;
  const enabled = event.trim() !== '';

  const summary = useApi(
    (signal) => fetchLeadsSummary({ since, until, event, signal }),
    [since, until, event],
    { enabled },
  );
  const bySite = useApi(
    (signal) => fetchLeadsBySite({ since, until, event, signal }),
    [since, until, event],
    { enabled },
  );
  const assisted = useApi(
    (signal) => fetchAssistedLeads({ since, until, event, signal }),
    [since, until, event],
    { enabled },
  );

  const summaryRows = summary.data?.rows ?? [];
  const totalLeads = summaryRows.reduce((sum, r) => sum + r.leads, 0);
  const totalLeadPersons = summaryRows.reduce((sum, r) => sum + r.leadPersons, 0);
  const peakDay = summaryRows.reduce(
    (best, r) => (r.leads > (best?.leads ?? -1) ? r : best),
    undefined as (typeof summaryRows)[number] | undefined,
  );

  const trendSeries = useMemo(
    () => [
      {
        key: 'leads',
        label: 'Leads',
        color: 'var(--accent)',
        values: summaryRows.map((r) => r.leads),
      },
      {
        key: 'leadPersons',
        label: 'Lead persons',
        color: 'var(--success, #3fb950)',
        values: summaryRows.map((r) => r.leadPersons),
      },
    ],
    [summaryRows],
  );
  const trendLabels = useMemo(() => summaryRows.map((r) => r.day), [summaryRows]);

  const bySiteRows = bySite.data?.rows ?? [];
  const bySiteColumns: DataTableColumn<LeadsBySiteRow>[] = [
    { key: 'site', header: 'Domain', render: (r) => r.site },
    {
      key: 'leads',
      header: 'Leads',
      align: 'right',
      render: (r) => formatNumber(r.leads),
    },
    {
      key: 'leadPersons',
      header: 'Lead persons',
      align: 'right',
      render: (r) => formatNumber(r.leadPersons),
    },
  ];

  return (
    <section className="page leads">
      <h1 className="page__title">Leads</h1>
      <p className="page__desc">
        Conversion volume for a chosen event — daily trend, per-domain breakdown,
        and the cross-site assist — over a shared read window. Counts only{' '}
        <strong>resolved</strong> conversions (anonymous, unanchored traffic is
        excluded; see <Link to="/methodology">Methodology</Link>).
      </p>

      <WindowControls value={readWindow} onChange={setWindow} />

      <p className="page__note">
        <Link to={buildShareUrl(readWindow, { event }, '/cross-site')}>
          Open the shareable value report for this window →
        </Link>
      </p>

      {/* Conversion-event input — gates every section on this page. */}
      <div className="panel leads__panel">
        <h2>Conversion event</h2>
        <p className="panel__sub">
          There is no canonical conversion event, so it is required. Enter one to
          load the leads views.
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
              placeholder="e.g. signup"
              aria-label="Conversion event name"
              onChange={(e) => setEventDraft(e.target.value)}
            />
          </label>
          <button type="submit" className="btn">
            Run
          </button>
        </form>
      </div>

      {!enabled ? (
        <div className="panel leads__panel">
          <div className="async async--empty">
            <p className="async__message">
              Enter a conversion event name above to load leads.
            </p>
          </div>
        </div>
      ) : (
        <>
          {/* KPI tiles — window totals + peak day. */}
          <div className="panel leads__panel">
            <h2>Totals</h2>
            <AsyncSection
              loading={summary.loading}
              error={summary.error}
              isEmpty={!summary.loading && summaryRows.length === 0}
              onRetry={summary.reload}
              emptyMessage={`No leads for “${event}” in this window.`}
            >
              <StatTiles
                ariaLabel="Lead totals for the window"
                tiles={[
                  {
                    key: 'leads',
                    label: 'Leads',
                    value: formatCompact(totalLeads),
                    caption: `for “${event}”`,
                  },
                  {
                    key: 'leadPersons',
                    label: 'Lead persons',
                    value: formatCompact(totalLeadPersons),
                    caption: 'distinct resolved persons',
                  },
                  {
                    key: 'peak',
                    label: 'Peak day',
                    value: peakDay ? formatNumber(peakDay.leads) : '—',
                    caption: peakDay ? peakDay.day : undefined,
                  },
                ]}
              />
            </AsyncSection>
          </div>

          {/* Trend — daily leads series. */}
          <div className="panel leads__panel">
            <h2>Daily leads</h2>
            <AsyncSection
              loading={summary.loading}
              error={summary.error}
              isEmpty={!summary.loading && summaryRows.length === 0}
              onRetry={summary.reload}
              emptyMessage={`No daily leads to chart for “${event}” in this window.`}
            >
              <TrendChart
                labels={trendLabels}
                series={trendSeries}
                ariaLabel={`Daily leads and lead persons over ${trendLabels.length} days`}
              />
            </AsyncSection>
          </div>

          {/* Leads by site — bar list + a data table from the same data. */}
          <div className="panel leads__panel">
            <h2>Leads by domain</h2>
            <p className="panel__sub">
              Resolved conversions of “{event}” per domain in the window.
            </p>
            <AsyncSection
              loading={bySite.loading}
              error={bySite.error}
              isEmpty={!bySite.loading && bySiteRows.length === 0}
              onRetry={bySite.reload}
              emptyMessage={`No per-domain leads for “${event}” in this window.`}
            >
              <BarList
                ariaLabel="Domains by resolved leads"
                valueLabel="leads"
                items={bySiteRows.map((r) => ({
                  key: r.site,
                  label: r.site,
                  value: r.leads,
                }))}
              />
              <DataTable
                caption="Domains ranked by resolved leads"
                captionHidden
                columns={bySiteColumns}
                rows={bySiteRows}
                rowKey={(r) => r.site}
              />
            </AsyncSection>
          </div>

          {/* Cross-site assist — reuses the E6 assisted-leads endpoint. */}
          <div className="panel leads__panel">
            <h2>Cross-site assist</h2>
            <p className="panel__sub">
              A touch on one domain preceding a “{event}” conversion on another —
              the cross-site contribution to these leads.
            </p>
            <AsyncSection
              loading={assisted.loading}
              error={assisted.error}
              isEmpty={!assisted.loading && (assisted.data?.rows.length ?? 0) === 0}
              onRetry={assisted.reload}
              emptyMessage={`No assisted conversions for “${event}” in this window.`}
            >
              <BarList
                ariaLabel="Assisting domains by assisted conversions"
                valueLabel="assisted conversions"
                color="var(--success, #3fb950)"
                items={(assisted.data?.rows ?? []).map((r, i) => ({
                  key: `${r.convertingSite}-${r.assistingSite}-${i}`,
                  label: `${r.assistingSite} → ${r.convertingSite}`,
                  sublabel: 'assist → conversion',
                  value: r.assistedConversions,
                }))}
              />
            </AsyncSection>
          </div>
        </>
      )}
    </section>
  );
}
