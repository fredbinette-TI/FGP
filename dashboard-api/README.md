# FGP Dashboard API (`dashboard-api/`)

A **read-only** Node/TypeScript (Express) service — a *second* Cloud Run
service alongside the pixel collector — that serves partition-filtered,
consent-and-bot-gated aggregates from the BigQuery warehouse to the dashboard
frontend. Started as a **skeleton** (FGP-21 / E1: an injectable app factory, a
health/readiness probe, a least-privilege read-only BigQuery client, and one
representative read endpoint) and extended in FGP-22 / E2 with a reusable **core
query layer** (`src/queries.ts`) and a **rollup-backed** cross-site endpoint.

It is a **self-contained subpackage** with its own `package.json`, `tsconfig`,
`Dockerfile`, and tests, so it never disturbs the collector's root build/deploy.

## Endpoints

- `GET /healthz` — liveness; **no BigQuery dependency** (Cloud Run liveness probe).
- `GET /readyz` — readiness; a cheap, capped `SELECT 1` proving BigQuery is
  reachable (503 when not).
- `GET /api/identities/summary?since=…&until=…` — the representative read:
  daily distinct resolved identities + identity-graph edge counts over a
  **bounded** `received_at` window, straight off the consent+bot-gated
  `identity_map` **view**.
- `GET /api/identities/id-type-breakdown?since=…&until=…&limit=…` — identifier
  composition of the resolved population as a **count distribution** by id type
  (`email_sha256` / `phone_sha256` / `ti_global` / `ti_uid` / `device_fp`), off
  the same consent+bot-gated `identity_map` **view** (FGP-28 / E8). Rows
  `{ idType, resolvedIds }`, ordered by `resolvedIds` desc. **Counts + the
  id-type label only, never a hash** — the `id_value` is aggregated away
  (`COUNT(DISTINCT id_value)`) and never leaves the warehouse. The per-window
  `COUNT(DISTINCT)` is a display grain, **non-additive** across windows.
- `GET /api/cross-site/summary?since=…&until=…` — daily cross-site footprint
  metrics (distinct persons, cross-site persons, distinct sites, event count)
  read from the **materialized `rollup_cross_site_daily` table** (FGP-22) rather
  than re-scanning the views. The bounded window is applied as a `day` filter
  (the rollup is `DATE`-partitioned with `require_partition_filter`). If
  `enable_rollups` is off in the IaC the table does not exist, so the endpoint
  **degrades to a 502** (an explicit upstream error, never a hang).

### Cross-site attribution engine (FGP-25 / E5)

Three read endpoints that aggregate **live** over the consent+bot-gated
`cross_site_value` **view** (the same live-view pattern `/api/identities/summary`
uses over `identity_map`) — no new BigQuery view/table. Each is bounded by the
`since`/`until` window, capped by `LIMIT @limit` (see `limit` below), and killed
(not billed) by the per-job `maximumBytesBilled` cap. They are **heavier** than
the rollup-backed `/summary` — co-visitation and assisted-leads self-join /
re-scan the view (which itself stacks views over `raw_pixel_events`); a
materialized co-visitation rollup is a possible future optimization.

**Privacy contract: counts + tenant site labels only, never the person hash.**
`master_person_id` is a peppered email/phone hash and is never returned — which
is why *shared users* is a site-count **distribution**, not a person list. DSAR
deletes still propagate for free (reads derive live off the view).

- `GET /api/cross-site/co-visitation?since=…&until=…&limit=…` — site **pairs**
  that share resolved persons. Rows `{ siteA, siteB, sharedPersons }`; each
  unordered pair appears once (`site_a < site_b`), ordered by `sharedPersons`
  desc.
- `GET /api/cross-site/shared-users?since=…&until=…&limit=…` — cross-site reach
  as a **site-count distribution**: how many persons touched N sites. Rows
  `{ siteCount, persons }` for `siteCount > 1`, ordered by `siteCount` desc.
- `GET /api/cross-site/assisted-leads?event=…&since=…&until=…&limit=…` — a
  conversion on one site preceded by the same person's touch on a **different**
  site (assist ordered strictly before the conversion). Rows
  `{ convertingSite, assistingSite, assistedConversions }`, ordered by
  `assistedConversions` desc. **`event` is REQUIRED** (the conversion event
  name — `event_name` is a free `STRING` with no canonical "conversion" value,
  so it is a request param, never hardcoded); a missing/blank `event` is a
  **400**.

Common params:
- `since` / `until` — bounded ISO-8601 window (same rules as the other reads;
  omitting `since` defaults to `until − FGP_DEFAULT_WINDOW_DAYS`; a span wider
  than `FGP_MAX_WINDOW_DAYS` is a 400).
- `limit` — max rows; omitted ⇒ `FGP_MAX_RESULT_ROWS`; clamped **down** to that
  ceiling so a caller can never widen it; a non-positive/non-integer value is a
  400.

All three answer **400** on a bad window / bad limit (and, for assisted-leads, a
missing `event`) *before* any BigQuery job, and **502** if the view query
errors.

> **Inherited boundaries** (from `cross_site_value` / D1, not regressions): only
> anchored persons are attributed; no transitive email↔phone unification;
> shared-device dual-master ambiguity carries into pair counts. The distinct
> counts are **window-scoped and non-additive** across separate windows.

Both read endpoints share the single audited safe-read builder in
[`src/queries.ts`](src/queries.ts): `resolveWindow` (always-bounded window),
`viewRef` (backtick-quoted, config-only reference), `buildIdentitySummaryQuery` /
`buildCrossSiteSummaryQuery`, and `scalar`. Route handlers
(`src/routes/dashboard.ts`) are thin wiring over it.

### Leads (FGP-29 / E9)

Two read endpoints over the same consent+bot-gated `cross_site_value` **view**,
gated on a **required** conversion event (like assisted-leads). Same privacy
contract: **counts + tenant site labels only, never the person hash** (the
`master_person_id` is aggregated away with `COUNT(DISTINCT …)`, never projected).

- `GET /api/leads/summary?event=…&since=…&until=…` — daily lead counts for a
  conversion event. Rows `{ day, leads, leadPersons }`, ordered by `day`.
- `GET /api/leads/by-site?event=…&since=…&until=…&limit=…` — leads per domain
  (per `pixel_id`). Rows `{ site, leads, leadPersons }`, ordered by `leads` desc,
  `LIMIT @limit`.

`event` is **REQUIRED** (`event_name` is a free `STRING` with no canonical "lead"
value — a request param, never hardcoded); a missing/blank `event` is a **400**.
**Resolved-only:** leads over `cross_site_value` exclude anonymous (unanchored)
conversions (the inherited D1 single-hop limit).

### Pixel Health (FGP-29 / E9)

The **one** read surface off the base `raw_pixel_events` **table** rather than a
gated view — a *delivery/operational* signal ("is this pixel still POSTing
events?"), which must not be conflated with identity resolution ("did it resolve
anyone"). It is safe because it is **aggregate-only**: it projects only counts,
timestamps, and the tenant `pixel_id` label — **never** an identity/PII column
(`master_person_id`, `email_sha256`, `device_fp`, `raw_payload`, …). It is
deliberately **not** consent/bot-gated: a denied or bot hit still means the pixel
is firing, and counts-only stays privacy-safe. The `received_at` window is always
bound (partition filter satisfied) and the byte cap still applies.

- `GET /api/pixel-health/summary?since=…&until=…&limit=…` — per-`pixel_id`
  delivery aggregates. Rows `{ pixelId, events, activeDays, firstSeen, lastSeen }`,
  ordered by `events` desc, `LIMIT @limit`.
- `GET /api/pixel-health/silent-domains?since=…&until=…&recentDays=…&minEvents=…&limit=…`
  — pixels **active** in the baseline sub-window `[since, until − recentDays)`
  (with `baseline_events >= minEvents`) but **silent** in the trailing recent
  sub-window `[until − recentDays, until)` (a `LEFT JOIN … WHERE recent IS NULL`
  anti-join). Rows `{ pixelId, baselineEvents, lastSeen }`, ordered by
  `baselineEvents` desc. `recentDays` / `minEvents` are **optional** fail-closed
  positive-int params over the operator defaults (`FGP_SILENT_RECENT_DAYS` /
  `FGP_SILENT_MIN_EVENTS`); a non-positive/non-integer value is a **400**.
  Operational, not authoritative — a very-low-traffic pixel can look "silent" on
  a short recent window (mitigated by `minEvents`). The shipped alert is this
  detection endpoint + the in-app alert panel; an out-of-band push channel
  (Slack/email/Cloud Monitoring via a scheduler) needs CD + secrets and is a
  deferred follow-up.

## Read-only, by three independent guards

1. **IAM** — the runtime SA gets only `roles/bigquery.dataViewer` (scoped to the
   dataset) + `roles/bigquery.jobUser` (project, to run query jobs). **No**
   write/`dataEditor` role, ever (`infra/terraform/iam.tf`).
2. **Code** — `QueryClient` exposes only `query()`; there is no insert/DML
   surface (`src/bigquery.ts`).
3. **Cost** — every job carries `maximumBytesBilled` (`FGP_MAX_BYTES_BILLED`),
   so a runaway scan is killed rather than billed.

## Correctness invariants

- **Partition filter is mandatory.** `raw_pixel_events` sets
  `require_partition_filter = true`, so any query omitting a `received_at`
  filter — including through the `identity_map` / `person_map` views —
  hard-errors. `resolveWindow` (`src/routes/dashboard.ts`) ALWAYS produces a
  bounded window (defaulting when `since` is omitted) and **rejects** a span
  wider than `FGP_MAX_WINDOW_DAYS` *before* any job is created.
- **Reads the views (or rollups derived from them), not the base table.**
  Querying `identity_map` / `person_map` / `cross_site_value` inherits the
  consent gate (`tracking_allowed`) and bot exclusion (`bot_flag`) for free and
  cannot drift from them. The rollup tables are materialized **from those gated
  views** (FGP-22), so they inherit the gates too. Reading `raw_pixel_events`
  directly would bypass both — don't, **except** the E9 Pixel Health endpoints,
  which read the base table on purpose (delivery health ≠ identity) and stay
  privacy-safe by projecting **aggregates only** — counts + timestamps + the
  `pixel_id` label, never an identity/PII column. This is the one deliberate,
  documented exception.
- **Parameterized queries only.** Every user value rides as a BigQuery named
  parameter; only operator config (dataset/location) is ever interpolated.

## Configuration (all via env)

| Var | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | HTTP listen port (Cloud Run injects it). |
| `GCP_PROJECT_ID` | *(ADC)* | Project owning the dataset; empty ⇒ resolve via ADC / metadata. |
| `FGP_DATASET` | `fgp_raw` | Dataset the views live in. |
| `FGP_BQ_LOCATION` | `US` | BigQuery job location — **must match** the dataset. |
| `FGP_MAX_BYTES_BILLED` | `1073741824` | Hard per-job byte cap (fail-closed if invalid). |
| `FGP_CORS_ALLOWED_ORIGINS` | *(empty ⇒ deny)* | Dashboard origins allowed cross-origin. |
| `FGP_BQ_ENABLED` | `true` | Set falsey to select the network-free `NoopQueryClient`. |
| `FGP_DEFAULT_WINDOW_DAYS` | `7` | Window injected when `since` is omitted. |
| `FGP_MAX_WINDOW_DAYS` | `92` | Max span; wider requests are rejected (4xx). |
| `FGP_ROLLUP_IDENTITY_TABLE` | `rollup_identity_daily` | Daily identity-activity rollup name (kept in sync with the IaC var). |
| `FGP_ROLLUP_CROSS_SITE_TABLE` | `rollup_cross_site_daily` | Daily cross-site rollup name backing `/api/cross-site/summary`. |
| `FGP_MAX_RESULT_ROWS` | `500` | Hard `LIMIT` ceiling (and default) for the E5 attribution / E9 endpoints; a request `limit` is clamped down to it (fail-closed if invalid). |
| `FGP_SILENT_RECENT_DAYS` | `1` | Default trailing "recent" sub-window (days) for the E9 silent-domain detector; a request `recentDays` overrides it (fail-closed if invalid). |
| `FGP_SILENT_MIN_EVENTS` | `1` | Default minimum baseline-events floor for the E9 silent-domain detector; a request `minEvents` overrides it (fail-closed if invalid). |

Unlike the public pixel, an **empty CORS allowlist DENIES** cross-origin reads —
the dashboard is not a public endpoint.

## Build & test (offline; no GCP / network)

```bash
npm ci            # or: npm install
npm run build     # tsc
npm test          # vitest + supertest against a fake QueryClient
```

The root package fans these in (`npm run build` / `npm test` at the repo root
also build/test this subpackage), so CI gates on them.

## Deploy status

The IaC layer (`infra/terraform/dashboard_api.tf`) is **gated off by default**
(`enable_dashboard_api = false`), so a default `terraform apply` is byte-for-byte
unchanged and adds no billing.

**FGP-32 / E12 wired the CD path + a front door.** `deploy.yml` now builds this
image (guarded on the `dashboard-api/Dockerfile` existing) and passes
`TF_VAR_dashboard_api_image`, so a real image replaces the placeholder. Two ways
to run it:

- **Standalone** — `enable_dashboard_api = true` alone keeps the service's
  default all-ingress and the optional `dashboard_api_allow_unauthenticated`
  public-invoker path (unchanged behaviour).
- **Behind the shared front door** — enabling the dashboard SPA
  (`enable_dashboard = true`, `infra/terraform/dashboard.tf`) **implies this
  service** and puts it behind one external HTTPS LB at same-origin `/api/*`. Its
  ingress then locks to **internal+LB-only** and its invoker is granted to
  `allUsers` (LB, no IAP) or the **IAP** service agent (LB + `enable_iap`) — so
  the standalone `allUsers` grant is suppressed to avoid an IAP auth bypass. This
  is why the SPA needs no CORS (`dashboard_api_cors_allowed_origins` stays empty).
