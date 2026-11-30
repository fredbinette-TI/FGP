import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { CrossSiteValue } from './CrossSiteValue';

const WINDOW = { since: 's', until: 'u' };

const SUMMARY = {
  window: WINDOW,
  rows: [
    { day: '2026-01-01', distinctPersons: 100, crossSitePersons: 20, distinctSites: 5, eventCount: 900 },
    { day: '2026-01-02', distinctPersons: 120, crossSitePersons: 30, distinctSites: 6, eventCount: 1000 },
  ],
};
const CO_VISITATION = {
  window: WINDOW,
  rows: [{ siteA: 'shop', siteB: 'blog', sharedPersons: 42 }],
};
const SHARED_USERS = {
  window: WINDOW,
  rows: [{ siteCount: 2, persons: 30 }],
};
const ASSISTED = {
  window: WINDOW,
  rows: [{ convertingSite: 'shop', assistingSite: 'blog', assistedConversions: 7 }],
};

/** Route a mocked fetch by cross-site endpoint suffix; `overrides` can force a
 *  status/body per endpoint (e.g. a 502 for summary). */
function installFetch(overrides: Record<string, { status?: number; body?: unknown }> = {}) {
  const base: Record<string, unknown> = {
    summary: SUMMARY,
    'co-visitation': CO_VISITATION,
    'shared-users': SHARED_USERS,
    'assisted-leads': ASSISTED,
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
      <CrossSiteValue />
    </MemoryRouter>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('CrossSiteValue page', () => {
  it('sets the document title', () => {
    installFetch();
    renderPage();
    expect(document.title).toBe('Cross-site value · FGP');
  });

  it('renders KPI tiles and all sections from mocked data', async () => {
    installFetch();
    renderPage();

    // KPI tiles use the LATEST day (crossSitePersons 30).
    const kpis = await screen.findByRole('group', { name: 'Latest-day cross-site metrics' });
    expect(within(kpis).getByText('Cross-site persons')).toBeInTheDocument();

    // Trend chart appears once summary resolves.
    await screen.findByRole('img', { name: /Daily distinct and cross-site persons/ });

    // Co-visitation + reach bar lists populate.
    expect(await screen.findByText('shop × blog')).toBeInTheDocument();
    expect(await screen.findByText('2 sites')).toBeInTheDocument();
  });

  it('labels events as a count-based value proxy (never dollars)', async () => {
    installFetch();
    renderPage();
    expect(await screen.findByText(/count proxy — no monetary column/)).toBeInTheDocument();
    // Sanity: no fabricated currency anywhere on the page.
    expect(screen.queryByText(/\$\d/)).toBeNull();
  });

  it('does NOT request assisted-leads until an event is entered, then does', async () => {
    const fn = installFetch();
    const user = userEvent.setup();
    renderPage();

    // Wait for the initial three sections to settle.
    await screen.findByText('shop × blog');
    const calledPaths = () =>
      fn.mock.calls.map((c) => new URL(c[0] as string, 'http://localhost').pathname);
    expect(calledPaths()).not.toContain('/api/cross-site/assisted-leads');

    // Enter a conversion event and run.
    await user.type(screen.getByLabelText('Conversion event name'), 'purchase');
    await user.click(screen.getByRole('button', { name: 'Run' }));

    await waitFor(() =>
      expect(calledPaths()).toContain('/api/cross-site/assisted-leads'),
    );
    expect(await screen.findByText('blog → shop')).toBeInTheDocument();
  });

  it('renders an error with a working Retry for a failed section', async () => {
    // Summary 502s first; retry then succeeds.
    let summaryStatus = 502;
    const fn = vi.fn(async (url: string) => {
      const u = new URL(url, 'http://localhost');
      const key = u.pathname.replace('/api/cross-site/', '');
      if (key === 'summary') {
        const status = summaryStatus;
        return {
          ok: status < 300,
          status,
          json: async () => (status < 300 ? SUMMARY : { error: 'BigQuery unavailable' }),
        } as Response;
      }
      const bodies: Record<string, unknown> = {
        'co-visitation': CO_VISITATION,
        'shared-users': SHARED_USERS,
      };
      return { ok: true, status: 200, json: async () => bodies[key] } as Response;
    });
    vi.stubGlobal('fetch', fn);

    const user = userEvent.setup();
    renderPage();

    // Both summary-backed sections (KPI + trend) surface the upstream error.
    const alerts = await screen.findAllByRole('alert');
    expect(alerts.some((a) => /Upstream unavailable/.test(a.textContent ?? ''))).toBe(true);

    // Fix upstream and retry.
    summaryStatus = 200;
    await user.click(screen.getAllByRole('button', { name: 'Retry' })[0]);

    await screen.findByRole('group', { name: 'Latest-day cross-site metrics' });
  });

  it('renders an empty state when a section returns no rows', async () => {
    installFetch({ 'co-visitation': { body: { window: WINDOW, rows: [] } } });
    renderPage();
    expect(await screen.findByText('No shared-person pairs for this window.')).toBeInTheDocument();
  });

  // ---- E11: cross-linking + shareable value report -------------------------

  const PINNED = [
    '/cross-site?since=2026-06-16T00:00:00.000Z&until=2026-07-16T00:00:00.000Z',
  ];

  function renderPinned() {
    return render(
      <MemoryRouter initialEntries={PINNED}>
        <CrossSiteValue />
      </MemoryRouter>,
    );
  }

  it('shows a print-only report header with the window and count-proxy caveat', async () => {
    installFetch();
    renderPinned();
    expect(await screen.findByText('Cross-site value report')).toBeInTheDocument();
    // Window echoed from the pinned ?since/until (not a now-anchored default).
    expect(screen.getByText(/Window/).textContent).toContain('2026-06-16');
    expect(screen.getByText(/Window/).textContent).toContain('2026-07-16');
    // The caveat travels with the report.
    expect(screen.getByText(/count-based proxy, not revenue/)).toBeInTheDocument();
  });

  it('cross-links carry the pinned read window', async () => {
    installFetch();
    renderPinned();
    const personLink = await screen.findByRole('link', {
      name: /Explore the resolved-person graph/,
    });
    expect(personLink.getAttribute('href')).toContain('/people?since=2026-06-16');
    expect(personLink.getAttribute('href')).toContain('until=2026-07-16');

    const domainsLink = await screen.findByRole('link', {
      name: /View the domain overlap matrix/,
    });
    expect(domainsLink.getAttribute('href')).toContain('/sites?since=2026-06-16');
  });

  it('renders a per-section CSV download once rows load', async () => {
    installFetch();
    renderPage();
    expect(
      await screen.findByRole('button', { name: 'Download co-visitation CSV' }),
    ).toBeInTheDocument();
  });

  it('exposes the report action bar (Copy link · Print / Save as PDF)', () => {
    installFetch();
    renderPage();
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Print / Save as PDF' })).toBeInTheDocument();
  });
});
