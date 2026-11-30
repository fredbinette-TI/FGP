import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { Sites } from './Sites';

const WINDOW = { since: 's', until: 'u' };

const BREAKDOWN = {
  window: WINDOW,
  rows: [
    { site: 'shop', visitors: 200, events: 1800 },
    { site: 'blog', visitors: 30, events: 260 },
    { site: 'news', visitors: 5, events: 40 },
  ],
};
const CO_VISITATION = {
  window: WINDOW,
  rows: [{ siteA: 'shop', siteB: 'blog', sharedPersons: 42 }],
};

/** Route a mocked fetch by cross-site endpoint suffix; `overrides` per key. */
function installFetch(overrides: Record<string, { status?: number; body?: unknown }> = {}) {
  const base: Record<string, unknown> = {
    'site-breakdown': BREAKDOWN,
    'co-visitation': CO_VISITATION,
  };
  const fn = vi.fn(async (url: string) => {
    const u = new URL(url, 'http://localhost');
    const key = u.pathname.replace('/api/cross-site/', '');
    const ov = overrides[key];
    const status = ov?.status ?? 200;
    const body = ov?.body ?? base[key];
    return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

function renderPage() {
  return render(
    <MemoryRouter>
      <Sites />
    </MemoryRouter>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Domains page', () => {
  it('sets the document title', () => {
    installFetch();
    renderPage();
    expect(document.title).toBe('Domains · FGP');
  });

  it('renders Visitors-by-domain bars, tier rows, and the overlap heatmap', async () => {
    installFetch();
    renderPage();

    // Visitors-by-domain bar list.
    const bars = await screen.findByRole('list', { name: 'Domains by resolved visitors' });
    expect(within(bars).getByText('shop')).toBeInTheDocument();

    // Tier table: derived High/Mid/Low from share of total visitors.
    const table = await screen.findByRole('table', {
      name: 'Domains ranked by share of resolved visitors',
    });
    expect(within(table).getByText('High')).toBeInTheDocument(); // shop dominates
    expect(within(table).getByText('Low')).toBeInTheDocument(); // news is tiny

    // Overlap heatmap cell exposes the shared-person count.
    await screen.findByRole('img', { name: /Cross-domain overlap/ });
    expect(screen.getByText('shop × blog: 42 shared persons')).toBeInTheDocument();
  });

  it('never labels the reach tier as the fingerprint confidence tier', async () => {
    installFetch();
    renderPage();
    // Cross-links Methodology and frames it as a volume ranking, not confidence.
    expect(await screen.findByText(/volume ranking/)).toBeInTheDocument();
    expect(screen.queryByText(/\$\d/)).toBeNull();
  });

  it('degrades independently — a failed co-visitation does NOT blank the domain bars', async () => {
    installFetch({ 'co-visitation': { status: 502, body: { error: 'BigQuery unavailable' } } });
    renderPage();

    // The heatmap section surfaces the upstream error...
    const alerts = await screen.findAllByRole('alert');
    expect(alerts.some((a) => /Upstream unavailable/.test(a.textContent ?? ''))).toBe(true);

    // ...while the site-breakdown-backed bars still render.
    const bars = await screen.findByRole('list', { name: 'Domains by resolved visitors' });
    expect(within(bars).getByText('shop')).toBeInTheDocument();
  });

  it('renders an empty state when the breakdown returns no rows', async () => {
    installFetch({ 'site-breakdown': { body: { window: WINDOW, rows: [] } } });
    renderPage();
    expect(
      await screen.findAllByText('No per-domain visitors for this window.'),
    ).not.toHaveLength(0);
  });

  it('honours ?since/until from the URL in its fetches (E11 deep link)', async () => {
    const fn = installFetch();
    render(
      <MemoryRouter
        initialEntries={[
          '/sites?since=2026-06-01T00:00:00.000Z&until=2026-06-30T00:00:00.000Z',
        ]}
      >
        <Sites />
      </MemoryRouter>,
    );
    await screen.findByRole('list', { name: 'Domains by resolved visitors' });
    const urls = fn.mock.calls.map((c) => c[0] as string);
    expect(
      urls.some((u) => u.includes('since=2026-06-01') && u.includes('until=2026-06-30')),
    ).toBe(true);
  });
});
