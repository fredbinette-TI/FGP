import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  ApiError,
  fetchAssistedLeads,
  fetchCoVisitation,
  fetchIdTypeBreakdown,
  fetchIdentitySummary,
  fetchLeadsBySite,
  fetchLeadsSummary,
  fetchPixelHealth,
  fetchRealtimeFeed,
  fetchRealtimePulse,
  fetchSharedUsers,
  fetchSilentDomains,
  fetchSiteBreakdown,
  fetchSummary,
} from './api';

/** Install a fetch mock returning `body` with `status`; capture the URL. */
function mockFetch(body: unknown, status = 200) {
  const fn = vi.fn(async (_url: string) => {
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    } as Response;
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

function calledUrl(fn: ReturnType<typeof vi.fn>): URL {
  return new URL(fn.mock.calls[0][0] as string, 'http://localhost');
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('api client — URLs & querystrings', () => {
  const since = '2026-01-01T00:00:00.000Z';
  const until = '2026-01-31T00:00:00.000Z';

  it('summary hits /api/cross-site/summary with since/until', async () => {
    const fn = mockFetch({ window: { since, until }, rows: [] });
    await fetchSummary({ since, until });
    const url = calledUrl(fn);
    expect(url.pathname).toBe('/api/cross-site/summary');
    expect(url.searchParams.get('since')).toBe(since);
    expect(url.searchParams.get('until')).toBe(until);
  });

  it('identities/summary hits its path with since/until', async () => {
    const fn = mockFetch({ window: { since, until }, rows: [] });
    await fetchIdentitySummary({ since, until });
    const url = calledUrl(fn);
    expect(url.pathname).toBe('/api/identities/summary');
    expect(url.searchParams.get('since')).toBe(since);
    expect(url.searchParams.get('until')).toBe(until);
  });

  it('co-visitation passes limit when set and omits it otherwise', async () => {
    const fn = mockFetch({ window: { since, until }, rows: [] });
    await fetchCoVisitation({ since, until, limit: 25 });
    expect(calledUrl(fn).searchParams.get('limit')).toBe('25');

    vi.unstubAllGlobals();
    const fn2 = mockFetch({ window: { since, until }, rows: [] });
    await fetchCoVisitation({ since, until });
    expect(calledUrl(fn2).searchParams.has('limit')).toBe(false);
  });

  it('shared-users hits its path', async () => {
    const fn = mockFetch({ window: { since, until }, rows: [] });
    await fetchSharedUsers({ since, until });
    expect(calledUrl(fn).pathname).toBe('/api/cross-site/shared-users');
  });

  it('site-breakdown hits its path and passes limit when set', async () => {
    const fn = mockFetch({ window: { since, until }, rows: [] });
    await fetchSiteBreakdown({ since, until, limit: 15 });
    const url = calledUrl(fn);
    expect(url.pathname).toBe('/api/cross-site/site-breakdown');
    expect(url.searchParams.get('since')).toBe(since);
    expect(url.searchParams.get('limit')).toBe('15');

    vi.unstubAllGlobals();
    const fn2 = mockFetch({ window: { since, until }, rows: [] });
    await fetchSiteBreakdown({ since, until });
    expect(calledUrl(fn2).searchParams.has('limit')).toBe(false);
  });

  it('id-type-breakdown hits its path and passes limit when set, omits otherwise', async () => {
    const fn = mockFetch({ window: { since, until }, rows: [] });
    await fetchIdTypeBreakdown({ since, until, limit: 5 });
    const url = calledUrl(fn);
    expect(url.pathname).toBe('/api/identities/id-type-breakdown');
    expect(url.searchParams.get('since')).toBe(since);
    expect(url.searchParams.get('limit')).toBe('5');

    vi.unstubAllGlobals();
    const fn2 = mockFetch({ window: { since, until }, rows: [] });
    await fetchIdTypeBreakdown({ since, until });
    expect(calledUrl(fn2).searchParams.has('limit')).toBe(false);
  });

  it('assisted-leads includes the required event param', async () => {
    const fn = mockFetch({ window: { since, until }, rows: [] });
    await fetchAssistedLeads({ since, until, event: 'purchase' });
    const url = calledUrl(fn);
    expect(url.pathname).toBe('/api/cross-site/assisted-leads');
    expect(url.searchParams.get('event')).toBe('purchase');
  });

  it('leads/summary hits its path with the required event param', async () => {
    const fn = mockFetch({ window: { since, until }, rows: [] });
    await fetchLeadsSummary({ since, until, event: 'signup' });
    const url = calledUrl(fn);
    expect(url.pathname).toBe('/api/leads/summary');
    expect(url.searchParams.get('event')).toBe('signup');
    expect(url.searchParams.get('since')).toBe(since);
  });

  it('leads/by-site hits its path with event and passes limit when set', async () => {
    const fn = mockFetch({ window: { since, until }, rows: [] });
    await fetchLeadsBySite({ since, until, event: 'signup', limit: 20 });
    const url = calledUrl(fn);
    expect(url.pathname).toBe('/api/leads/by-site');
    expect(url.searchParams.get('event')).toBe('signup');
    expect(url.searchParams.get('limit')).toBe('20');
  });

  it('pixel-health/summary hits its path with since/until', async () => {
    const fn = mockFetch({ window: { since, until }, rows: [] });
    await fetchPixelHealth({ since, until });
    expect(calledUrl(fn).pathname).toBe('/api/pixel-health/summary');
  });

  it('silent-domains passes recentDays/minEvents when set and omits them otherwise', async () => {
    const fn = mockFetch({ window: { since, until }, rows: [] });
    await fetchSilentDomains({ since, until, recentDays: 2, minEvents: 10 });
    const url = calledUrl(fn);
    expect(url.pathname).toBe('/api/pixel-health/silent-domains');
    expect(url.searchParams.get('recentDays')).toBe('2');
    expect(url.searchParams.get('minEvents')).toBe('10');

    vi.unstubAllGlobals();
    const fn2 = mockFetch({ window: { since, until }, rows: [] });
    await fetchSilentDomains({ since, until });
    expect(calledUrl(fn2).searchParams.has('recentDays')).toBe(false);
    expect(calledUrl(fn2).searchParams.has('minEvents')).toBe(false);
  });

  it('realtime/pulse hits its path with since/until', async () => {
    const fn = mockFetch({ window: { since, until }, rows: [] });
    await fetchRealtimePulse({ since, until });
    const url = calledUrl(fn);
    expect(url.pathname).toBe('/api/realtime/pulse');
    expect(url.searchParams.get('since')).toBe(since);
    expect(url.searchParams.get('until')).toBe(until);
  });

  it('realtime/feed hits its path and passes limit when set, omits otherwise', async () => {
    const fn = mockFetch({ window: { since, until }, rows: [] });
    await fetchRealtimeFeed({ since, until, limit: 50 });
    const url = calledUrl(fn);
    expect(url.pathname).toBe('/api/realtime/feed');
    expect(url.searchParams.get('since')).toBe(since);
    expect(url.searchParams.get('limit')).toBe('50');

    vi.unstubAllGlobals();
    const fn2 = mockFetch({ window: { since, until }, rows: [] });
    await fetchRealtimeFeed({ since, until });
    expect(calledUrl(fn2).searchParams.has('limit')).toBe(false);
  });

  it('realtime/pulse maps a 502 to ApiError with the status preserved', async () => {
    mockFetch({ error: 'upstream query failed' }, 502);
    await expect(fetchRealtimePulse()).rejects.toMatchObject({ status: 502 });
    await expect(fetchRealtimePulse()).rejects.toBeInstanceOf(ApiError);
  });

  it('omits undefined params (empty querystring when unset)', async () => {
    const fn = mockFetch({ window: { since, until }, rows: [] });
    await fetchSummary();
    expect(calledUrl(fn).search).toBe('');
  });
});

describe('api client — row mapping', () => {
  it('returns typed rows and the window echo', async () => {
    const payload = {
      window: { since: 's', until: 'u' },
      rows: [
        {
          day: '2026-01-01',
          distinctPersons: 10,
          crossSitePersons: 4,
          distinctSites: 3,
          eventCount: 99,
        },
      ],
    };
    mockFetch(payload);
    const res = await fetchSummary({ since: 's', until: 'u' });
    expect(res.window).toEqual({ since: 's', until: 'u' });
    expect(res.rows[0].crossSitePersons).toBe(4);
  });
});

describe('api client — errors', () => {
  it('throws ApiError with status 400 and the server message', async () => {
    mockFetch({ error: 'since must be strictly before until' }, 400);
    await expect(fetchSummary({ since: 'a', until: 'b' })).rejects.toMatchObject({
      status: 400,
      message: 'since must be strictly before until',
    });
    await expect(fetchSummary()).rejects.toBeInstanceOf(ApiError);
  });

  it('throws ApiError with status 502 on upstream failure', async () => {
    mockFetch({ error: 'BigQuery unavailable' }, 502);
    await expect(fetchCoVisitation()).rejects.toMatchObject({ status: 502 });
  });

  it('id-type-breakdown maps a failure to ApiError with the status preserved', async () => {
    mockFetch({ error: 'upstream query failed' }, 502);
    await expect(fetchIdTypeBreakdown()).rejects.toMatchObject({ status: 502 });
    await expect(fetchIdTypeBreakdown()).rejects.toBeInstanceOf(ApiError);
  });

  it('throws ApiError with status 0 on a network failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );
    const err = await fetchSummary().catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(0);
  });

  it('re-throws an AbortError rather than wrapping it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError');
      }),
    );
    const err = await fetchSummary().catch((e) => e);
    expect(err).toBeInstanceOf(DOMException);
    expect(err.name).toBe('AbortError');
  });
});
