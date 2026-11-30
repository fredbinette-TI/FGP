import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { PixelHealth } from './PixelHealth';

const WINDOW = { since: 's', until: '2026-02-01T00:00:00.000Z' };

const HEALTH = {
  window: WINDOW,
  rows: [
    {
      pixelId: 'px-1',
      events: 900,
      activeDays: 20,
      firstSeen: '2026-01-02T00:00:00.000Z',
      lastSeen: '2026-01-31T12:00:00.000Z',
    },
    {
      pixelId: 'px-2',
      events: 50,
      activeDays: 3,
      firstSeen: '2026-01-02T00:00:00.000Z',
      lastSeen: '2026-01-10T00:00:00.000Z',
    },
  ],
};
const SILENT = {
  window: WINDOW,
  rows: [{ pixelId: 'px-2', baselineEvents: 400, lastSeen: '2026-01-10T00:00:00.000Z' }],
};

/** Route a mocked fetch by pixel-health path; `overrides` per key. */
function installFetch(overrides: Record<string, { status?: number; body?: unknown }> = {}) {
  const base: Record<string, unknown> = {
    '/api/pixel-health/summary': HEALTH,
    '/api/pixel-health/silent-domains': SILENT,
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
      <PixelHealth />
    </MemoryRouter>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('PixelHealth page', () => {
  it('sets the document title', () => {
    installFetch();
    renderPage();
    expect(document.title).toBe('Pixel health · FGP');
  });

  it('renders the per-pixel delivery table with a staleness tag', async () => {
    installFetch();
    renderPage();

    expect(await screen.findByText('px-1')).toBeInTheDocument();
    // px-1 last-seen ~ window end ⇒ Active; px-2 well before ⇒ Stale.
    expect(await screen.findByText('Active')).toBeInTheDocument();
    expect(await screen.findByText('Stale')).toBeInTheDocument();
  });

  it('shows the silent-domain alert only for a non-empty list', async () => {
    installFetch();
    renderPage();

    // Banner appears with the count and the affected pixel.
    expect(await screen.findByText(/1 pixel went silent/)).toBeInTheDocument();
    const alerts = await screen.findAllByRole('alert');
    expect(alerts.some((a) => /went silent/.test(a.textContent ?? ''))).toBe(true);
  });

  it('shows a reassuring empty state when no domains are silent', async () => {
    installFetch({ '/api/pixel-health/silent-domains': { body: { window: WINDOW, rows: [] } } });
    renderPage();

    expect(
      await screen.findByText('All domains active — no pixel went silent in this window.'),
    ).toBeInTheDocument();
    // No alert banner in the healthy case. (The empty-state copy itself says
    // "no pixel went silent", so assert on the alert role, not the text.)
    await waitFor(() =>
      expect(
        screen
          .queryAllByRole('alert')
          .some((a) => /went silent/.test(a.textContent ?? '')),
      ).toBe(false),
    );
  });

  it('renders an error with a working Retry for the health table', async () => {
    let status = 502;
    const fn = vi.fn(async (url: string) => {
      const u = new URL(url, 'http://localhost');
      if (u.pathname === '/api/pixel-health/summary') {
        const s = status;
        return {
          ok: s < 300,
          status: s,
          json: async () => (s < 300 ? HEALTH : { error: 'BigQuery unavailable' }),
        } as Response;
      }
      return { ok: true, status: 200, json: async () => SILENT } as Response;
    });
    vi.stubGlobal('fetch', fn);

    const user = userEvent.setup();
    renderPage();

    const alerts = await screen.findAllByRole('alert');
    expect(alerts.some((a) => /Upstream unavailable/.test(a.textContent ?? ''))).toBe(true);

    status = 200;
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('px-1')).toBeInTheDocument();
  });
});
