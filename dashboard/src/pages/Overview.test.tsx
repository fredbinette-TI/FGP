import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { Overview } from './Overview';

const WINDOW = { since: 's', until: 'u' };

const IDENTITIES = {
  window: WINDOW,
  rows: [
    { day: '2026-01-01', resolvedIdentities: 80, identityEdges: 200 },
    { day: '2026-01-02', resolvedIdentities: 95, identityEdges: 240 },
  ],
};
const SUMMARY = {
  window: WINDOW,
  rows: [
    { day: '2026-01-01', distinctPersons: 100, crossSitePersons: 20, distinctSites: 5, eventCount: 900 },
    { day: '2026-01-02', distinctPersons: 120, crossSitePersons: 30, distinctSites: 6, eventCount: 1000 },
  ],
};

/** Route a mocked fetch by pathname; `overrides` can force a status per key. */
function installFetch(overrides: Record<string, { status?: number; body?: unknown }> = {}) {
  const base: Record<string, unknown> = {
    'identities/summary': IDENTITIES,
    'cross-site/summary': SUMMARY,
  };
  const keyFor = (path: string) => path.replace('/api/', '');
  const fn = vi.fn(async (url: string) => {
    const u = new URL(url, 'http://localhost');
    const key = keyFor(u.pathname);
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
      <Overview />
    </MemoryRouter>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Overview page', () => {
  it('sets the document title', () => {
    installFetch();
    renderPage();
    expect(document.title).toBe('Overview · FGP');
  });

  it('renders identity + cross-site KPI tiles and the trend from mocked data', async () => {
    installFetch();
    renderPage();

    const idKpis = await screen.findByRole('group', { name: 'Latest-day identity metrics' });
    expect(within(idKpis).getByText('Resolved identities')).toBeInTheDocument();

    const csKpis = await screen.findByRole('group', { name: 'Latest-day cross-site metrics' });
    expect(within(csKpis).getByText('Cross-site persons')).toBeInTheDocument();

    // Trend chart appears once the summary resolves.
    await screen.findByRole('img', { name: /Daily distinct and cross-site persons/ });
  });

  it('labels events as a count-based value proxy (never dollars)', async () => {
    installFetch();
    renderPage();
    expect(await screen.findByText(/count proxy — no monetary column/)).toBeInTheDocument();
    expect(screen.queryByText(/\$\d/)).toBeNull();
  });

  it('degrades independently — a failed rollup does NOT blank the identity KPIs', async () => {
    installFetch({ 'cross-site/summary': { status: 502, body: { error: 'BigQuery unavailable' } } });
    renderPage();

    // The cross-site section surfaces the upstream error...
    const alerts = await screen.findAllByRole('alert');
    expect(alerts.some((a) => /Upstream unavailable/.test(a.textContent ?? ''))).toBe(true);

    // ...while the identity KPIs (a different endpoint) still render.
    await screen.findByRole('group', { name: 'Latest-day identity metrics' });
  });

  it('renders an empty state when a section returns no rows', async () => {
    installFetch({ 'identities/summary': { body: { window: WINDOW, rows: [] } } });
    renderPage();
    expect(await screen.findByText('No identity activity for this window.')).toBeInTheDocument();
  });
});
