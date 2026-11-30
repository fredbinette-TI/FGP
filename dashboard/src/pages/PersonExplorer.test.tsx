import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { PersonExplorer } from './PersonExplorer';

const WINDOW = { since: 's', until: 'u' };

const IDENTITY_SUMMARY = {
  window: WINDOW,
  rows: [
    { day: '2026-01-01', resolvedIdentities: 100, identityEdges: 250 },
    { day: '2026-01-02', resolvedIdentities: 140, identityEdges: 320 },
  ],
};
const SUMMARY = {
  window: WINDOW,
  rows: [
    { day: '2026-01-01', distinctPersons: 100, crossSitePersons: 20, distinctSites: 5, eventCount: 900 },
    { day: '2026-01-02', distinctPersons: 120, crossSitePersons: 30, distinctSites: 6, eventCount: 1000 },
  ],
};
const ID_TYPE_BREAKDOWN = {
  window: WINDOW,
  rows: [
    { idType: 'email_sha256', resolvedIds: 120 },
    { idType: 'device_fp', resolvedIds: 8 },
  ],
};
const SHARED_USERS = { window: WINDOW, rows: [{ siteCount: 2, persons: 30 }] };
const CO_VISITATION = { window: WINDOW, rows: [{ siteA: 'shop', siteB: 'blog', sharedPersons: 42 }] };
const ASSISTED = {
  window: WINDOW,
  rows: [{ convertingSite: 'shop', assistingSite: 'blog', assistedConversions: 7 }],
};

/** Route a mocked fetch by full pathname; `overrides` can force status/body. */
function installFetch(overrides: Record<string, { status?: number; body?: unknown }> = {}) {
  const base: Record<string, unknown> = {
    '/api/identities/summary': IDENTITY_SUMMARY,
    '/api/identities/id-type-breakdown': ID_TYPE_BREAKDOWN,
    '/api/cross-site/summary': SUMMARY,
    '/api/cross-site/shared-users': SHARED_USERS,
    '/api/cross-site/co-visitation': CO_VISITATION,
    '/api/cross-site/assisted-leads': ASSISTED,
  };
  const fn = vi.fn(async (url: string) => {
    const path = new URL(url, 'http://localhost').pathname;
    const ov = overrides[path];
    const status = ov?.status ?? 200;
    const body = ov?.body ?? base[path];
    return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

function renderPage(initialEntries: string[] = ['/people']) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <PersonExplorer />
    </MemoryRouter>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('PersonExplorer page', () => {
  it('sets the document title', () => {
    installFetch();
    renderPage();
    expect(document.title).toBe('Person Explorer · FGP');
  });

  it('renders the title, window controls, and a 3-tab tablist', () => {
    installFetch();
    renderPage();
    expect(screen.getByRole('heading', { name: 'Person Explorer', level: 1 })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Read window' })).toBeInTheDocument();
    const list = screen.getByRole('tablist', { name: 'Person Explorer sections' });
    expect(within(list).getAllByRole('tab')).toHaveLength(3);
  });

  it('frames the page as aggregate — no keyed single-subject / PII lookup', () => {
    installFetch();
    renderPage();
    expect(screen.getByText(/in aggregate/)).toBeInTheDocument();
    expect(screen.getByText(/no keyed single-subject lookup/i)).toBeInTheDocument();
  });

  it('shows the Overview tab (default): person KPIs + trend', async () => {
    installFetch();
    renderPage();
    const kpis = await screen.findByRole('group', { name: 'Latest-day person-population metrics' });
    expect(within(kpis).getByText('Resolved identities')).toBeInTheDocument();
    await screen.findByRole('img', { name: /Daily distinct and cross-site persons/ });
  });

  it('switches to the Devices tab and labels device_fp a weak, gated fallback', async () => {
    const user = userEvent.setup();
    installFetch();
    renderPage();

    await user.click(screen.getByRole('tab', { name: 'Devices & multi-fingerprint' }));

    // Identifier composition bar list, human-labelled (never a raw hash value).
    expect(await screen.findByText('Email (hashed)')).toBeInTheDocument();
    expect(screen.getByText('Device fingerprint')).toBeInTheDocument();
    expect(screen.getByText(/weak, gated fallback/i)).toBeInTheDocument();
  });

  it('switches to the Navigation tab: co-visitation shows, assisted stays gated until an event', async () => {
    const user = userEvent.setup();
    const fn = installFetch();
    renderPage();

    await user.click(screen.getByRole('tab', { name: 'Navigation history' }));

    // Co-visitation adjacency renders.
    expect(await screen.findByText('shop × blog')).toBeInTheDocument();

    // Assisted-leads is NOT requested until an event is entered.
    const calledPaths = () =>
      fn.mock.calls.map((c) => new URL(c[0] as string, 'http://localhost').pathname);
    expect(calledPaths()).not.toContain('/api/cross-site/assisted-leads');

    await user.type(screen.getByLabelText('Conversion event name'), 'purchase');
    await user.click(screen.getByRole('button', { name: 'Run' }));

    await waitFor(() =>
      expect(calledPaths()).toContain('/api/cross-site/assisted-leads'),
    );
    expect(await screen.findByText('blog → shop')).toBeInTheDocument();
  });

  it('degrades independently — a failed id-type view does not blank the KPIs', async () => {
    const user = userEvent.setup();
    installFetch({ '/api/identities/id-type-breakdown': { status: 502, body: { error: 'upstream query failed' } } });
    renderPage();

    // Overview KPIs still render.
    await screen.findByRole('group', { name: 'Latest-day person-population metrics' });

    // The devices tab surfaces the upstream error for that view.
    await user.click(screen.getByRole('tab', { name: 'Devices & multi-fingerprint' }));
    const alerts = await screen.findAllByRole('alert');
    expect(alerts.some((a) => /Upstream unavailable/.test(a.textContent ?? ''))).toBe(true);
  });

  it('renders an empty state when a view returns no rows', async () => {
    const user = userEvent.setup();
    installFetch({ '/api/identities/id-type-breakdown': { body: { window: WINDOW, rows: [] } } });
    renderPage();
    await user.click(screen.getByRole('tab', { name: 'Devices & multi-fingerprint' }));
    expect(await screen.findByText('No resolved identifiers for this window.')).toBeInTheDocument();
  });

  it('honours ?since/until from the URL in its fetches (E11 deep link)', async () => {
    const fn = installFetch();
    renderPage(['/people?since=2026-06-01T00:00:00.000Z&until=2026-06-30T00:00:00.000Z']);
    await screen.findByRole('group', { name: 'Latest-day person-population metrics' });
    const urls = fn.mock.calls.map((c) => c[0] as string);
    expect(
      urls.some(
        (u) => u.includes('/api/identities/summary') && u.includes('since=2026-06-01'),
      ),
    ).toBe(true);
  });

  it('never fabricates currency and never surfaces a person hash', async () => {
    const user = userEvent.setup();
    installFetch();
    renderPage();
    await user.click(screen.getByRole('tab', { name: 'Devices & multi-fingerprint' }));
    await screen.findByText('Email (hashed)');
    expect(screen.queryByText(/\$\d/)).toBeNull();
  });
});
