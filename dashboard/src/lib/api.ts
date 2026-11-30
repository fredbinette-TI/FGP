/**
 * Typed, dependency-free client for the Dashboard API (FGP-25 cross-site
 * endpoints). This is the first data wiring in the SPA (E6): every function
 * mirrors one route in `dashboard-api/src/routes/dashboard.ts` exactly — the
 * same querystring params (`since`/`until`/`limit`/`event`) and the same row
 * shapes — and returns the parsed rows plus the server's `window` echo.
 *
 * Design:
 *  - Same-origin by default: `API_BASE` is `import.meta.env.VITE_API_BASE_URL`
 *    (unset ⇒ `''`), so requests hit `/api/...` on the serving origin. A Vite
 *    dev proxy (`vite.config.ts`) forwards `/api` to the local API to avoid the
 *    API's default cross-origin denial; production stays same-origin.
 *  - User values only ever ride as querystring params (built via
 *    `URLSearchParams`); the server binds them as parameters. The client does no
 *    SQL and holds no secrets.
 *  - Every non-2xx or transport failure throws a typed {@link ApiError} carrying
 *    the HTTP `status` (0 for a network error) so the UI can tell a 400 (bad
 *    window / missing event) from a 502 (upstream/BigQuery/rollup unavailable).
 */

/** API origin. Empty ⇒ same-origin (`/api/...`), the production default. */
export const API_BASE: string = import.meta.env.VITE_API_BASE_URL ?? '';

/** The `[since, until)` window echoed back by every endpoint (ISO-8601). */
export interface ApiWindow {
  since: string;
  until: string;
}

/** A generic windowed row response: the echoed window + typed rows. */
export interface WindowResponse<Row> {
  window: ApiWindow;
  rows: Row[];
}

/** One daily cross-site summary row (rollup-backed → the trend). */
export interface SummaryRow {
  day: string;
  distinctPersons: number;
  crossSitePersons: number;
  distinctSites: number;
  eventCount: number;
}

/** One daily identity-summary row (identity_map view → Overview KPI + trend). */
export interface IdentitySummaryRow {
  day: string;
  resolvedIdentities: number;
  identityEdges: number;
}

/**
 * One id-type-breakdown row: an identifier type and the count of distinct
 * resolved ids of that type. Deliberately carries NO `id_value` / hash — counts
 * + the id-type label only (see `dashboard-api/src/queries.ts`).
 */
export interface IdTypeBreakdownRow {
  idType: string;
  resolvedIds: number;
}

/** One co-visitation row: a site pair and the count of shared persons (→ A/B). */
export interface CoVisitationRow {
  siteA: string;
  siteB: string;
  sharedPersons: number;
}

/** One shared-users row: a site-count bucket and how many persons hit it. */
export interface SharedUsersRow {
  siteCount: number;
  persons: number;
}

/** One site-breakdown row: a domain (pixel_id) + its visitor / event counts. */
export interface SiteBreakdownRow {
  site: string;
  visitors: number;
  events: number;
}

/** One assisted-leads row: converting/assisting sites + assisted count (→ journeys). */
export interface AssistedLeadsRow {
  convertingSite: string;
  assistingSite: string;
  assistedConversions: number;
}

/** One daily leads-summary row: a day + its lead / lead-person counts (→ trend). */
export interface LeadsSummaryRow {
  day: string;
  leads: number;
  leadPersons: number;
}

/** One leads-by-site row: a domain (pixel_id) + its lead / lead-person counts. */
export interface LeadsBySiteRow {
  site: string;
  leads: number;
  leadPersons: number;
}

/**
 * One pixel-health row: a pixel and its delivery aggregates. Counts + timestamps
 * + the tenant label only — never an identity/PII column (the API reads the base
 * table aggregate-only; see `dashboard-api/src/queries.ts`).
 */
export interface PixelHealthRow {
  pixelId: string;
  events: number;
  activeDays: number;
  firstSeen: string;
  lastSeen: string;
}

/** One silent-domain row: a pixel that went silent, its baseline volume, and
 *  when it was last seen. */
export interface SilentDomainRow {
  pixelId: string;
  baselineEvents: number;
  lastSeen: string;
}

/**
 * One realtime-pulse row: the "now" counters over a short trailing window. Every
 * field is a COUNT aggregated inside the warehouse — never an identity/PII value
 * (see `dashboard-api/src/queries.ts`). The endpoint returns exactly one such row.
 */
export interface RealtimePulseRow {
  events: number;
  activeSites: number;
  persons: number;
  crossSitePersons: number;
}

/**
 * One realtime-feed row: a minute bucket + pixel + event name + event count.
 * An aggregate activity ticker line (counts + labels + a timestamp only), NOT a
 * per-person event — the API never projects an identity column into the feed.
 */
export interface RealtimeFeedRow {
  bucket: string;
  pixelId: string;
  eventName: string;
  events: number;
}

/**
 * A failed API call. `status` is the HTTP status, or `0` when the request never
 * completed (network/CORS/abort-independent transport error). The UI branches on
 * it: 400 ⇒ a bad request (window too wide, missing event), 5xx ⇒ upstream down.
 */
export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

/** Shared window params. Both are optional (server defaults `until`→now). */
export interface WindowParams {
  since?: string;
  until?: string;
  /** Row cap for the attribution endpoints; server clamps to its ceiling. */
  limit?: number;
  /** AbortSignal so `useApi` can drop a stale/unmounted request. */
  signal?: AbortSignal;
}

/** Build a `/api/...` URL with only the defined params appended. */
function buildUrl(path: string, params: Record<string, string | undefined>): string {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') qs.set(key, value);
  }
  const query = qs.toString();
  return `${API_BASE}${path}${query ? `?${query}` : ''}`;
}

/**
 * Fetch JSON, translating every failure mode into an {@link ApiError}:
 *  - a transport failure (fetch rejects) ⇒ status 0 (unless it was an abort,
 *    which is re-thrown so the caller's cleanup can ignore it);
 *  - a non-2xx response ⇒ the response status, with the server's `error` string
 *    when present (the API answers `{ error }` on 400/502).
 */
async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, { signal, headers: { accept: 'application/json' } });
  } catch (err) {
    // A caller-initiated abort is not an API error — let useApi swallow it.
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new ApiError(0, err instanceof Error ? err.message : 'network request failed');
  }

  if (!res.ok) {
    let message = `request failed with status ${res.status}`;
    try {
      const body = (await res.json()) as { error?: unknown };
      if (body && typeof body.error === 'string') message = body.error;
    } catch {
      // Non-JSON error body — keep the generic status message.
    }
    throw new ApiError(res.status, message);
  }

  return (await res.json()) as T;
}

/** GET `/api/identities/summary` — daily resolved-identity activity (KPIs). */
export function fetchIdentitySummary(
  params: WindowParams = {},
): Promise<WindowResponse<IdentitySummaryRow>> {
  const url = buildUrl('/api/identities/summary', {
    since: params.since,
    until: params.until,
  });
  return getJson<WindowResponse<IdentitySummaryRow>>(url, params.signal);
}

/**
 * GET `/api/identities/id-type-breakdown` — identifier composition of the
 * resolved population as a COUNT DISTRIBUTION by id_type. Returns counts + the
 * id-type label only, never a hash/id_value.
 */
export function fetchIdTypeBreakdown(
  params: WindowParams = {},
): Promise<WindowResponse<IdTypeBreakdownRow>> {
  const url = buildUrl('/api/identities/id-type-breakdown', {
    since: params.since,
    until: params.until,
    limit: params.limit === undefined ? undefined : String(params.limit),
  });
  return getJson<WindowResponse<IdTypeBreakdownRow>>(url, params.signal);
}

/** GET `/api/cross-site/summary` — daily cross-site footprint (the trend). */
export function fetchSummary(
  params: WindowParams = {},
): Promise<WindowResponse<SummaryRow>> {
  const url = buildUrl('/api/cross-site/summary', {
    since: params.since,
    until: params.until,
  });
  return getJson<WindowResponse<SummaryRow>>(url, params.signal);
}

/** GET `/api/cross-site/co-visitation` — site pairs sharing persons (A/B). */
export function fetchCoVisitation(
  params: WindowParams = {},
): Promise<WindowResponse<CoVisitationRow>> {
  const url = buildUrl('/api/cross-site/co-visitation', {
    since: params.since,
    until: params.until,
    limit: params.limit === undefined ? undefined : String(params.limit),
  });
  return getJson<WindowResponse<CoVisitationRow>>(url, params.signal);
}

/** GET `/api/cross-site/shared-users` — cross-site reach distribution. */
export function fetchSharedUsers(
  params: WindowParams = {},
): Promise<WindowResponse<SharedUsersRow>> {
  const url = buildUrl('/api/cross-site/shared-users', {
    since: params.since,
    until: params.until,
    limit: params.limit === undefined ? undefined : String(params.limit),
  });
  return getJson<WindowResponse<SharedUsersRow>>(url, params.signal);
}

/**
 * GET `/api/cross-site/site-breakdown` — per-domain resolved-visitor + event
 * counts (Visitors-by-domain + the client-derived volume-tier table). Counts
 * only anchored/resolved persons; value stays a count-based proxy.
 */
export function fetchSiteBreakdown(
  params: WindowParams = {},
): Promise<WindowResponse<SiteBreakdownRow>> {
  const url = buildUrl('/api/cross-site/site-breakdown', {
    since: params.since,
    until: params.until,
    limit: params.limit === undefined ? undefined : String(params.limit),
  });
  return getJson<WindowResponse<SiteBreakdownRow>>(url, params.signal);
}

/**
 * GET `/api/cross-site/assisted-leads` — assisted cross-site conversions
 * (journeys). `event` is REQUIRED by the server (400 otherwise); the page gates
 * the call behind an event-name input so we never fire the guaranteed 400.
 */
export function fetchAssistedLeads(
  params: WindowParams & { event: string },
): Promise<WindowResponse<AssistedLeadsRow>> {
  const url = buildUrl('/api/cross-site/assisted-leads', {
    since: params.since,
    until: params.until,
    limit: params.limit === undefined ? undefined : String(params.limit),
    event: params.event,
  });
  return getJson<WindowResponse<AssistedLeadsRow>>(url, params.signal);
}

/**
 * GET `/api/leads/summary` — daily lead counts for a conversion event, over the
 * consent+bot-gated `cross_site_value` view. `event` is REQUIRED by the server
 * (400 otherwise); the page gates the call behind an event input so it never
 * fires the guaranteed 400 (same pattern as assisted-leads).
 */
export function fetchLeadsSummary(
  params: WindowParams & { event: string },
): Promise<WindowResponse<LeadsSummaryRow>> {
  const url = buildUrl('/api/leads/summary', {
    since: params.since,
    until: params.until,
    event: params.event,
  });
  return getJson<WindowResponse<LeadsSummaryRow>>(url, params.signal);
}

/** GET `/api/leads/by-site` — per-domain lead counts for a conversion event.
 *  `event` is REQUIRED by the server (400 otherwise). */
export function fetchLeadsBySite(
  params: WindowParams & { event: string },
): Promise<WindowResponse<LeadsBySiteRow>> {
  const url = buildUrl('/api/leads/by-site', {
    since: params.since,
    until: params.until,
    limit: params.limit === undefined ? undefined : String(params.limit),
    event: params.event,
  });
  return getJson<WindowResponse<LeadsBySiteRow>>(url, params.signal);
}

/**
 * GET `/api/pixel-health/summary` — per-pixel delivery aggregates (events,
 * active days, first/last seen) over the base table, aggregate-only. This is a
 * delivery/operational signal, NOT an identity view — no consent/bot gate and no
 * PII (counts + timestamps + the tenant label only).
 */
export function fetchPixelHealth(
  params: WindowParams = {},
): Promise<WindowResponse<PixelHealthRow>> {
  const url = buildUrl('/api/pixel-health/summary', {
    since: params.since,
    until: params.until,
    limit: params.limit === undefined ? undefined : String(params.limit),
  });
  return getJson<WindowResponse<PixelHealthRow>>(url, params.signal);
}

/**
 * GET `/api/realtime/pulse` — the "now" counters (events, active sites, persons,
 * cross-site persons) over a short trailing window, read live off the
 * `cross_site_value` view. Returns exactly one row; the page reads `rows[0]`.
 */
export function fetchRealtimePulse(
  params: WindowParams = {},
): Promise<WindowResponse<RealtimePulseRow>> {
  const url = buildUrl('/api/realtime/pulse', {
    since: params.since,
    until: params.until,
  });
  return getJson<WindowResponse<RealtimePulseRow>>(url, params.signal);
}

/**
 * GET `/api/realtime/feed` — the aggregate activity ticker: minute-bucketed
 * (time · pixel · event · count) rows over a short trailing window, newest
 * first. Counts + labels + a timestamp only, never a per-person event.
 */
export function fetchRealtimeFeed(
  params: WindowParams = {},
): Promise<WindowResponse<RealtimeFeedRow>> {
  const url = buildUrl('/api/realtime/feed', {
    since: params.since,
    until: params.until,
    limit: params.limit === undefined ? undefined : String(params.limit),
  });
  return getJson<WindowResponse<RealtimeFeedRow>>(url, params.signal);
}

/** Params for the silent-domain detector: the shared window plus the optional
 *  fail-closed `recentDays` / `minEvents` overrides (server clamps/validates). */
export interface SilentDomainParams extends WindowParams {
  /** Trailing "recent" sub-window (days) a pixel must be silent across. */
  recentDays?: number;
  /** Minimum baseline-window events for a pixel to be a candidate. */
  minEvents?: number;
}

/**
 * GET `/api/pixel-health/silent-domains` — pixels active in the baseline
 * sub-window but silent in the trailing recent sub-window (the silent-domain
 * alert). `recentDays` / `minEvents` are optional; the server falls back to its
 * operator defaults and validates fail-closed.
 */
export function fetchSilentDomains(
  params: SilentDomainParams = {},
): Promise<WindowResponse<SilentDomainRow>> {
  const url = buildUrl('/api/pixel-health/silent-domains', {
    since: params.since,
    until: params.until,
    limit: params.limit === undefined ? undefined : String(params.limit),
    recentDays: params.recentDays === undefined ? undefined : String(params.recentDays),
    minEvents: params.minEvents === undefined ? undefined : String(params.minEvents),
  });
  return getJson<WindowResponse<SilentDomainRow>>(url, params.signal);
}
