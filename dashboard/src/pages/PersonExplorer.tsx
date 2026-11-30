import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useDocumentTitle } from '../lib/useDocumentTitle';
import { useApi } from '../lib/useApi';
import { useWindowParams } from '../lib/useWindowParams';
import {
  fetchAssistedLeads,
  fetchCoVisitation,
  fetchIdTypeBreakdown,
  fetchIdentitySummary,
  fetchSharedUsers,
  fetchSummary,
} from '../lib/api';
import { WindowControls } from '../components/WindowControls';
import { AsyncSection } from '../components/AsyncSection';
import { StatTiles } from '../components/StatTiles';
import { Tabs } from '../components/Tabs';
import { TrendChart } from '../components/charts/TrendChart';
import { BarList } from '../components/charts/BarList';
import { buildShareUrl } from '../lib/export';
import { formatCompact, formatNumber } from '../lib/format';

/** Human labels for the identity_map id types (never the raw hash values). */
const ID_TYPE_LABELS: Record<string, string> = {
  email_sha256: 'Email (hashed)',
  phone_sha256: 'Phone (hashed)',
  ti_global: 'Global cookie id',
  ti_uid: 'First-party uid',
  device_fp: 'Device fingerprint',
};

function idTypeLabel(idType: string): string {
  return ID_TYPE_LABELS[idType] ?? idType;
}

/**
 * Person Explorer (E8) — explores the resolved-person GRAPH IN AGGREGATE, never
 * an individual's PII.
 *
 * PRIVACY FRAMING (load-bearing): every panel here answers "what does the
 * resolved population look like across the graph" via COUNTS / DISTRIBUTIONS.
 * There is deliberately NO keyed single-subject lookup, no endpoint that accepts
 * a person key, and nothing that returns a master_person_id hash or a raw
 * per-person event sequence — that would be a privacy regression under the
 * no-auth contract (see warehouse/README.md + CLAUDE.md). A true single-subject
 * explorer is deferred behind auth + a DSAR-style authorization gate.
 *
 * Three tabs share ONE read window; each data view has its own
 * `useApi`/`AsyncSection` (the E6/E7 pattern) so a slow/failed/absent view never
 * blanks the others:
 *   - Overview — person-population KPIs + trend (identity_map view + rollup).
 *   - Devices & multi-fingerprint — identifier composition as a distribution.
 *   - Navigation history — cross-site flow patterns in aggregate.
 */
export function PersonExplorer() {
  useDocumentTitle('Person Explorer');

  const { window: readWindow, setWindow, event, setEvent } = useWindowParams();
  const [eventDraft, setEventDraft] = useState(event);

  const { since, until } = readWindow;

  // ---- Overview tab data ---------------------------------------------------
  const identities = useApi(
    (signal) => fetchIdentitySummary({ since, until, signal }),
    [since, until],
  );
  const summary = useApi(
    (signal) => fetchSummary({ since, until, signal }),
    [since, until],
  );

  // ---- Devices & multi-fingerprint tab data --------------------------------
  const idTypes = useApi(
    (signal) => fetchIdTypeBreakdown({ since, until, signal }),
    [since, until],
  );
  const sharedUsers = useApi(
    (signal) => fetchSharedUsers({ since, until, signal }),
    [since, until],
  );

  // ---- Navigation history tab data -----------------------------------------
  const coVisitation = useApi(
    (signal) => fetchCoVisitation({ since, until, signal }),
    [since, until],
  );
  const assistedLeads = useApi(
    (signal) => fetchAssistedLeads({ since, until, event, signal }),
    [since, until, event],
    { enabled: event.trim() !== '' },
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

  const idTypeRows = idTypes.data?.rows ?? [];

  const overviewPanel = (
    <>
      {/* Person-population KPIs — the always-present identity_map view. */}
      <div className="panel person__panel">
        <h2>Resolved persons</h2>
        <p className="panel__sub">
          Distinct resolved identities and identity-graph edges over the window,
          off the consent + bot-gated identity graph.
        </p>
        <AsyncSection
          loading={identities.loading}
          error={identities.error}
          isEmpty={!identities.loading && identityRows.length === 0}
          onRetry={identities.reload}
          emptyMessage="No identity activity for this window."
        >
          <StatTiles
            ariaLabel="Latest-day person-population metrics"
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
                caption: 'co-occurrence pairs',
              },
            ]}
          />
        </AsyncSection>
      </div>

      {/* Cross-site KPIs — the rollup table (degrades independently). */}
      <div className="panel person__panel">
        <h2>Cross-site population</h2>
        <AsyncSection
          loading={summary.loading}
          error={summary.error}
          isEmpty={!summary.loading && summaryRows.length === 0}
          onRetry={summary.reload}
          emptyMessage="No cross-site summary for this window."
        >
          <StatTiles
            ariaLabel="Latest-day cross-site population metrics"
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
            ]}
          />
        </AsyncSection>
      </div>

      {/* Trend — the daily rollup series. */}
      <div className="panel person__panel">
        <h2>Population trend</h2>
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
    </>
  );

  const devicesPanel = (
    <>
      {/* Identifier composition — a DISTRIBUTION, not one person's devices. */}
      <div className="panel person__panel">
        <h2>Identifier composition</h2>
        <p className="panel__sub">
          Distinct resolved ids by identifier type across the whole population — a{' '}
          <strong>distribution</strong>, not one person&rsquo;s devices. The count
          is a display grain (a per-window <code>COUNT(DISTINCT)</code> is
          non-additive across windows).
        </p>
        <AsyncSection
          loading={idTypes.loading}
          error={idTypes.error}
          isEmpty={!idTypes.loading && idTypeRows.length === 0}
          onRetry={idTypes.reload}
          emptyMessage="No resolved identifiers for this window."
        >
          <BarList
            ariaLabel="Resolved ids by identifier type"
            valueLabel="resolved ids"
            items={idTypeRows.map((r) => ({
              key: r.idType,
              label: idTypeLabel(r.idType),
              sublabel:
                r.idType === 'device_fp'
                  ? 'weak, gated fallback — not a strong key'
                  : undefined,
              value: r.resolvedIds,
            }))}
          />
        </AsyncSection>
      </div>

      {/* device_fp caveat — never imply it is a strong/primary identifier. */}
      <div className="panel person__panel">
        <h2>Multi-fingerprint reach</h2>
        <p className="panel__sub">
          <code>device_fp</code> is a <strong>weak, cookie-blocked-browser
          fallback</strong>, not a strong or primary identifier: it only stitches
          identities when its confidence clears the re-link threshold and the
          Apple/Safari anti-fingerprinting guard did not fire (FGP-15). A
          low-confidence or Apple-guarded print never merges two people (see{' '}
          <Link to="/methodology#fingerprint-catalog">Methodology</Link>).
        </p>
        <p className="panel__sub">
          Multi-identifier reach — how many resolved persons span ≥2 sites — is a
          count distribution, never a per-person device list.
        </p>
        <AsyncSection
          loading={sharedUsers.loading}
          error={sharedUsers.error}
          isEmpty={!sharedUsers.loading && (sharedUsers.data?.rows.length ?? 0) === 0}
          onRetry={sharedUsers.reload}
          emptyMessage="No cross-site reach for this window."
        >
          <BarList
            ariaLabel="Cross-site reach: persons by number of sites touched"
            valueLabel="persons"
            items={(sharedUsers.data?.rows ?? []).map((r) => ({
              key: `sites-${r.siteCount}`,
              label: `${r.siteCount} sites`,
              value: r.persons,
            }))}
          />
        </AsyncSection>
      </div>
    </>
  );

  const navigationPanel = (
    <>
      {/* Co-visitation — site-pair adjacency, an aggregate path pattern. */}
      <div className="panel person__panel">
        <h2>Co-visitation (site adjacency)</h2>
        <p className="panel__sub">
          Resolved persons shared between a pair of sites — aggregate adjacency,
          never a per-person sequence.
        </p>
        <AsyncSection
          loading={coVisitation.loading}
          error={coVisitation.error}
          isEmpty={!coVisitation.loading && (coVisitation.data?.rows.length ?? 0) === 0}
          onRetry={coVisitation.reload}
          emptyMessage="No shared-person pairs for this window."
        >
          <BarList
            ariaLabel="Site pairs by shared persons"
            valueLabel="shared persons"
            items={(coVisitation.data?.rows ?? []).map((r, i) => ({
              key: `${r.siteA}-${r.siteB}-${i}`,
              label: `${r.siteA} × ${r.siteB}`,
              value: r.sharedPersons,
            }))}
          />
        </AsyncSection>
      </div>

      {/* Assisted flows — assist→conversion, gated on a conversion event name. */}
      <div className="panel person__panel">
        <h2>Assist → conversion flows</h2>
        <p className="panel__sub">
          A touch on one site preceding a conversion on another, aggregated across
          the population. Enter the conversion event to run this view — there is no
          canonical conversion event, so it is required.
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
              Enter a conversion event name above to load assist→conversion flows.
            </p>
          </div>
        ) : (
          <AsyncSection
            loading={assistedLeads.loading}
            error={assistedLeads.error}
            isEmpty={!assistedLeads.loading && (assistedLeads.data?.rows.length ?? 0) === 0}
            onRetry={assistedLeads.reload}
            emptyMessage={`No assisted conversions for “${event}” in this window.`}
          >
            <BarList
              ariaLabel="Assisting sites by assisted conversions"
              valueLabel="assisted conversions"
              color="var(--success, #3fb950)"
              items={(assistedLeads.data?.rows ?? []).map((r, i) => ({
                key: `${r.convertingSite}-${r.assistingSite}-${i}`,
                label: `${r.assistingSite} → ${r.convertingSite}`,
                sublabel: 'assist → conversion',
                value: r.assistedConversions,
              }))}
            />
          </AsyncSection>
        )}
      </div>
    </>
  );

  return (
    <section className="page person">
      <h1 className="page__title">Person Explorer</h1>
      <p className="page__desc">
        Explores the resolved-person graph <strong>in aggregate</strong> — counts
        and distributions only, never an individual&rsquo;s data. There is no
        keyed single-subject lookup and no personal identifier ever leaves the
        warehouse (see <Link to="/methodology">Methodology</Link>).
      </p>

      <WindowControls value={readWindow} onChange={setWindow} />

      <p className="page__note">
        <Link to={buildShareUrl(readWindow, {}, '/cross-site')}>
          Open the shareable value report for this window →
        </Link>
      </p>

      <Tabs
        ariaLabel="Person Explorer sections"
        defaultTabId="overview"
        tabs={[
          { id: 'overview', label: 'Overview', panel: overviewPanel },
          { id: 'devices', label: 'Devices & multi-fingerprint', panel: devicesPanel },
          { id: 'navigation', label: 'Navigation history', panel: navigationPanel },
        ]}
      />
    </section>
  );
}
