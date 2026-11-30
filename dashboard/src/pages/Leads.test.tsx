import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { Leads } from './Leads';

const WINDOW = { since: 's', until: 'u' };

const SUMMARY = {
  window: WINDOW,
  rows: [
    { day: '2026-01-01', leads: 10, leadPersons: 8 },
    { day: '2026-01-02', leads: 14, leadPersons: 11 },
  ],
};
const BY_SITE = {
  window: WINDOW,
  rows: [
    { site: 'shop', leads: 18, leadPersons: 14 },
    { site: 'blog', leads: 6, leadPersons: 5 },
  ],
};
const ASSISTED = {
  window: WINDOW,
  rows: [{ convertingSite: 'shop', assistingSite: 'blog', assistedConversions: 4 }],
};

/** Route a mocked fetch by leads/assisted-leads path; `overrides` per key. */
function installFetch(overrides: Record<string, { status?: number; body?: unknown }> = {}) {
  const base: Record<string, unknown> = {
    '/api/leads/summary': SUMMARY,
    '/api/leads/by-site': BY_SITE,
    '/api/cross-site/assisted-leads': ASSISTED,
  };
  const fn = vi.fn(async (url: string) => {
    const u = new URL(url, 'http://localhost');
    const ov = overrides[u.pathname];
    const status = ov?.status ?? 200;
    const body = ov?.body ?? base[u.pathname];
    return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

function renderPage() {
  return render(
    <MemoryRouter>
      <Leads />
    </MemoryRouter>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Leads page', () => {
  it('sets the document title', () => {
    installFetch();
    renderPage();
    expect(document.title).toBe('Leads · FGP');
  });

  it('does NOT request any leads endpoint until an event is entered, then does', async () => {
    const fn = installFetch();
    const user = userEvent.setup();
    renderPage();

    // Gated empty prompt is shown; no request fires yet.
    expect(
      await screen.findByText('Enter a conversion event name above to load leads.'),
    ).toBeInTheDocument();
    const calledPaths = () =>
      fn.mock.calls.map((c) => new URL(c[0] as string, 'http://localhost').pathname);
    expect(calledPaths()).not.toContain('/api/leads/summary');

    // Enter a conversion event and run.
    await user.type(screen.getByLabelText('Conversion event name'), 'signup');
    await user.click(screen.getByRole('button', { name: 'Run' }));

    await waitFor(() => expect(calledPaths()).toContain('/api/leads/summary'));
    // Every leads section fired, plus the reused cross-site assist.
    expect(calledPaths()).toContain('/api/leads/by-site');
    expect(calledPaths()).toContain('/api/cross-site/assisted-leads');
  });

  it('renders totals, trend, per-domain, and assist from mocked data', async () => {
    installFetch();
    const user = userEvent.setup();
    renderPage();

    await user.type(screen.getByLabelText('Conversion event name'), 'signup');
    await user.click(screen.getByRole('button', { name: 'Run' }));

    const kpis = await screen.findByRole('group', { name: 'Lead totals for the window' });
    expect(within(kpis).getByText('Lead persons')).toBeInTheDocument();

    await screen.findByRole('img', { name: /Daily leads and lead persons/ });

    // Per-domain bar + the assist row.
    expect(await screen.findByText('blog → shop')).toBeInTheDocument();
  });

  it('shows an empty state when a section returns no rows', async () => {
    installFetch({ '/api/leads/summary': { body: { window: WINDOW, rows: [] } } });
    const user = userEvent.setup();
    renderPage();

    await user.type(screen.getByLabelText('Conversion event name'), 'signup');
    await user.click(screen.getByRole('button', { name: 'Run' }));

    expect(
      await screen.findByText('No leads for “signup” in this window.'),
    ).toBeInTheDocument();
  });

  it('honours ?since/until/event from the URL and fires gated fetches on mount (E11 deep link)', async () => {
    const fn = installFetch();
    render(
      <MemoryRouter
        initialEntries={[
          '/leads?since=2026-06-01T00:00:00.000Z&until=2026-06-30T00:00:00.000Z&event=signup',
        ]}
      >
        <Leads />
      </MemoryRouter>,
    );
    // A deep link carrying an event pre-runs the gated views on mount.
    await waitFor(() => {
      const urls = fn.mock.calls.map((c) => c[0] as string);
      expect(
        urls.some(
          (u) =>
            u.includes('/api/leads/summary') &&
            u.includes('since=2026-06-01') &&
            u.includes('event=signup'),
        ),
      ).toBe(true);
    });
  });

  it('renders an error with a working Retry for a failed section', async () => {
    let status = 502;
    const fn = vi.fn(async (url: string) => {
      const u = new URL(url, 'http://localhost');
      if (u.pathname === '/api/leads/summary') {
        const s = status;
        return {
          ok: s < 300,
          status: s,
          json: async () => (s < 300 ? SUMMARY : { error: 'BigQuery unavailable' }),
        } as Response;
      }
      const bodies: Record<string, unknown> = {
        '/api/leads/by-site': BY_SITE,
        '/api/cross-site/assisted-leads': ASSISTED,
      };
      return { ok: true, status: 200, json: async () => bodies[u.pathname] } as Response;
    });
    vi.stubGlobal('fetch', fn);

    const user = userEvent.setup();
    renderPage();
    await user.type(screen.getByLabelText('Conversion event name'), 'signup');
    await user.click(screen.getByRole('button', { name: 'Run' }));

    const alerts = await screen.findAllByRole('alert');
    expect(alerts.some((a) => /Upstream unavailable/.test(a.textContent ?? ''))).toBe(true);

    status = 200;
    await user.click(screen.getAllByRole('button', { name: 'Retry' })[0]);
    await screen.findByRole('group', { name: 'Lead totals for the window' });
  });
});
