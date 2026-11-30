import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { useDocumentTitle } from '../lib/useDocumentTitle';
import { useApi } from '../lib/useApi';
import { useWindowParams } from '../lib/useWindowParams';
import { fetchCoVisitation, fetchSiteBreakdown, type SiteBreakdownRow } from '../lib/api';
import { WindowControls } from '../components/WindowControls';
import { AsyncSection } from '../components/AsyncSection';
import { BarList } from '../components/charts/BarList';
import { Heatmap, type HeatmapCell } from '../components/charts/Heatmap';
import { DataTable, type DataTableColumn } from '../components/DataTable';
import { buildShareUrl } from '../lib/export';
import { formatNumber, formatPercent } from '../lib/format';

/** Cap on the overlap-heatmap axis so the matrix stays small + legible. */
const HEATMAP_MAX_DOMAINS = 8;

/**
 * A volume/reach tier derived CLIENT-SIDE from a domain's share of total
 * resolved visitors. This is a reach ranking, NOT the fingerprint
 * coarse/advanced confidence tier on the Methodology page — do not conflate the
 * two (the page labels it and cross-links Methodology).
 */
type VolumeTier = 'High' | 'Mid' | 'Low';
function volumeTier(share: number): VolumeTier {
  if (share >= 0.2) return 'High';
  if (share >= 0.05) return 'Mid';
  return 'Low';
}

interface TierRow extends SiteBreakdownRow {
  share: number;
  tier: VolumeTier;
}

/**
 * Domains page (E7) — the per-tenant/domain view.
 *
 * One shared window fans out to two endpoints, each in its own
 * `useApi`/`AsyncSection` so one failing never blanks the other:
 *   - cross-site/site-breakdown → Visitors-by-domain (BarList) + a client-derived
 *     volume-tier table (DataTable). ONE endpoint powers both.
 *   - cross-site/co-visitation  → the domain × domain overlap heatmap, capped to
 *     the top-{HEATMAP_MAX_DOMAINS} domains so the matrix stays small.
 *
 * Counts only ANCHORED/resolved persons (the D1 single-hop limit; anonymous
 * UUID-only traffic is excluded) and value is a COUNT-BASED proxy, never
 * revenue — both cross-linked to Methodology.
 */
export function Sites() {
  useDocumentTitle('Domains');

  const { window: readWindow, setWindow } = useWindowParams();
  const { since, until } = readWindow;

  const breakdown = useApi(
    (signal) => fetchSiteBreakdown({ since, until, signal }),
    [since, until],
  );
  const coVisitation = useApi(
    (signal) => fetchCoVisitation({ since, until, signal }),
    [since, until],
  );

  const breakdownRows = breakdown.data?.rows ?? [];

  // Volume tiers: share of total resolved visitors across the returned domains.
  const tierRows = useMemo<TierRow[]>(() => {
    const total = breakdownRows.reduce((sum, r) => sum + r.visitors, 0);
    return breakdownRows.map((r) => {
      const share = total > 0 ? r.visitors / total : 0;
      return { ...r, share, tier: volumeTier(share) };
    });
  }, [breakdownRows]);

  const tierColumns: DataTableColumn<TierRow>[] = [
    { key: 'site', header: 'Domain', render: (r) => r.site },
    {
      key: 'visitors',
      header: 'Visitors',
      align: 'right',
      render: (r) => formatNumber(r.visitors),
    },
    {
      key: 'events',
      header: 'Events',
      align: 'right',
      render: (r) => formatNumber(r.events),
    },
    {
      key: 'share',
      header: 'Share',
      align: 'right',
      render: (r) => formatPercent(r.share),
    },
    {
      key: 'tier',
      header: 'Reach tier',
      render: (r) => (
        <span className={`tag${r.tier === 'High' ? ' tag--advanced' : ''}`}>
          {r.tier}
        </span>
      ),
    },
  ];

  // Overlap heatmap: derive the axis from the top co-visitation pairs (already
  // ordered by sharedPersons desc), collecting distinct domains until the cap.
  const coRows = coVisitation.data?.rows ?? [];
  const { heatmapLabels, heatmapCells, truncated } = useMemo(() => {
    const labels: string[] = [];
    const seen = new Set<string>();
    const add = (site: string) => {
      if (!seen.has(site) && labels.length < HEATMAP_MAX_DOMAINS) {
        seen.add(site);
        labels.push(site);
      }
    };
    for (const r of coRows) {
      add(r.siteA);
      add(r.siteB);
    }
    const cells: HeatmapCell[] = coRows
      .filter((r) => seen.has(r.siteA) && seen.has(r.siteB))
      .map((r) => ({ row: r.siteA, col: r.siteB, value: r.sharedPersons }));
    // Any pair whose sites fell outside the capped axis is not shown.
    const allSites = new Set<string>();
    for (const r of coRows) {
      allSites.add(r.siteA);
      allSites.add(r.siteB);
    }
    return {
      heatmapLabels: labels,
      heatmapCells: cells,
      truncated: allSites.size > labels.length,
    };
  }, [coRows]);

  return (
    <section className="page domains">
      <h1 className="page__title">Domains</h1>
      <p className="page__desc">
        Per-domain resolved visitors, a reach-volume tier, and the cross-domain
        overlap matrix — over a shared read window. Counts only resolved persons
        (anonymous traffic is excluded) and value is a{' '}
        <strong>count-based proxy</strong>, not revenue (see{' '}
        <Link to="/methodology">Methodology</Link>).
      </p>

      <WindowControls value={readWindow} onChange={setWindow} />

      <p className="page__note">
        <Link to={buildShareUrl(readWindow, {}, '/cross-site')}>
          Open the shareable value report for this window →
        </Link>
      </p>

      {/* Visitors-by-domain — the site-breakdown bar list. */}
      <div className="panel domains__panel">
        <h2>Visitors by domain</h2>
        <p className="panel__sub">
          Distinct resolved persons seen on each domain in the window.
        </p>
        <AsyncSection
          loading={breakdown.loading}
          error={breakdown.error}
          isEmpty={!breakdown.loading && breakdownRows.length === 0}
          onRetry={breakdown.reload}
          emptyMessage="No per-domain visitors for this window."
        >
          <BarList
            ariaLabel="Domains by resolved visitors"
            valueLabel="visitors"
            items={breakdownRows.map((r) => ({
              key: r.site,
              label: r.site,
              value: r.visitors,
            }))}
          />
        </AsyncSection>
      </div>

      {/* Volume-tier table — derived from the SAME site-breakdown data. */}
      <div className="panel domains__panel">
        <h2>Reach-volume tiers</h2>
        <p className="panel__sub">
          A domain&rsquo;s share of total resolved visitors, bucketed into a reach
          tier. This is a <strong>volume ranking</strong>, not the fingerprint
          confidence tier (see <Link to="/methodology">Methodology</Link>).
        </p>
        <AsyncSection
          loading={breakdown.loading}
          error={breakdown.error}
          isEmpty={!breakdown.loading && tierRows.length === 0}
          onRetry={breakdown.reload}
          emptyMessage="No per-domain visitors for this window."
        >
          <DataTable
            caption="Domains ranked by share of resolved visitors"
            captionHidden
            columns={tierColumns}
            rows={tierRows}
            rowKey={(r) => r.site}
          />
        </AsyncSection>
      </div>

      {/* Overlap heatmap — top-K domains co-visitation matrix. */}
      <div className="panel domains__panel">
        <h2>Cross-domain overlap</h2>
        <p className="panel__sub">
          Resolved persons shared between a pair of domains, for the top{' '}
          {HEATMAP_MAX_DOMAINS} domains by shared reach.
          {truncated
            ? ' More domains matched than are shown; the matrix is capped for legibility.'
            : ''}
        </p>
        <AsyncSection
          loading={coVisitation.loading}
          error={coVisitation.error}
          isEmpty={!coVisitation.loading && heatmapLabels.length === 0}
          onRetry={coVisitation.reload}
          emptyMessage="No shared-person pairs for this window."
        >
          <Heatmap
            ariaLabel="Cross-domain overlap: shared resolved persons by domain pair"
            valueLabel="shared persons"
            labels={heatmapLabels}
            cells={heatmapCells}
          />
        </AsyncSection>
      </div>
    </section>
  );
}
