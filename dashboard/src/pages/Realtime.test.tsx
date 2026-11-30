import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, waitFor, act, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { Realtime } from './Realtime';

const WINDOW = {
  since: '2026-07-15T23:55:00.000Z',
  until: '2026-07-16T00:00:00.000Z',
};

const PULSE = {
  window: WINDOW,
  rows: [{ events: 120, activeSites: 4, persons: 30, crossSitePersons: 6 }],
};
const FEED = {
  window: WINDOW,
  rows: [
    {
      bucket: '2026-07-15T23:59:00.000Z',
      pixelId: 'px-1',
      eventName: 'page_view',
      events: 12,
    },
  ],
};
const MOMENTS = {
  window: WINDOW,
  rows: [{ siteA: 'shop', siteB: 'blog', sharedPersons: 5 }],
};

/** Route a mocked fetch by path; `overrides` swap status/body per pathname. */
function installFetch(
  overrides: Record<string, { status?: number; body?: unknown }> = {},
) {
  const base: Record<string, unknown> = {
    '/api/realtime/pulse': PULSE,
    '/api/realtime/feed': FEED,
    '/api/cross-site/co-visitation': MOMENTS,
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

/** Count fetches to a given pathname (polling assertions). */
function callsTo(fn: ReturnType<typeof vi.fn>, pathname: string): number {
  return fn.mock.calls.filter(
    ([url]) => new URL(url as string, 'http://localhost').pathname === pathname,
  ).length;
}

function renderPage() {
  return render(
    <MemoryRouter>
      <Realtime />
    </MemoryRouter>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Realtime page', () => {
  it('sets the document title', () => {
    installFetch();
    renderPage();
    expect(document.title).toBe('Realtime activity · FGP');
  });

  it('renders counters, the aggregate feed, and cross-site moments', async () => {
    const fn = installFetch();
    renderPage();

    // Counters (pulse).
    expect(await screen.findByText('Events')).toBeInTheDocument();
    expect(await screen.findByText('Cross-site persons')).toBeInTheDocument();
    // Feed (aggregate ticker).
    expect(await screen.findByText('px-1')).toBeInTheDocument();
    expect(await screen.findByText('page_view')).toBeInTheDocument();
    // Cross-site moments sourced from the co-visitation endpoint.
    expect(await screen.findByText('shop × blog')).toBeInTheDocument();
    expect(callsTo(fn, '/api/cross-site/co-visitation')).toBeGreaterThan(0);
  });

  it('shows the feed empty state without blanking the counters', async () => {
    installFetch({ '/api/realtime/feed': { body: { window: WINDOW, rows: [] } } });
    renderPage();

    expect(
      await screen.findByText('No events in this window yet.'),
    ).toBeInTheDocument();
    // Counters still render — independent sections.
    expect(await screen.findByText('Events')).toBeInTheDocument();
  });

  it('renders an error for a failed section but keeps the others', async () => {
    installFetch({ '/api/realtime/pulse': { status: 502, body: { error: 'BigQuery unavailable' } } });
    renderPage();

    const alerts = await screen.findAllByRole('alert');
    expect(alerts.some((a) => /Upstream unavailable/.test(a.textContent ?? ''))).toBe(true);
    // The feed still loads despite the pulse failure.
    expect(await screen.findByText('px-1')).toBeInTheDocument();
  });

  it('pauses polling via the Live/Paused toggle', async () => {
    vi.useFakeTimers();
    try {
      const fn = installFetch();
      renderPage();

      // Initial load.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(callsTo(fn, '/api/realtime/pulse')).toBe(1);

      // One poll cadence → another pulse fetch.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_000);
      });
      expect(callsTo(fn, '/api/realtime/pulse')).toBe(2);

      // Pause → no further polls even after several intervals.
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Live' }));
      });
      const afterPause = callsTo(fn, '/api/realtime/pulse');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(callsTo(fn, '/api/realtime/pulse')).toBe(afterPause);
      expect(screen.getByRole('button', { name: 'Paused' })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('switches the trailing window preset', async () => {
    const fn = installFetch();
    renderPage();

    await screen.findByText('Events');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '60m' }));
    });
    // The preset button reflects the selection.
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '60m' })).toHaveAttribute(
        'aria-pressed',
        'true',
      ),
    );
    expect(callsTo(fn, '/api/realtime/pulse')).toBeGreaterThan(1);
  });
});
