# FGP

## Collector service (`src/`)

A small Node/TypeScript (Express) service — the browser-embeddable pixel
collector that runs on Cloud Run behind the [gateway edge](#pixel-gateway-edge).
It accepts events, resolves first-party identity, keyed-hashes lead PII, and
publishes an envelope to Pub/Sub.

Endpoints:

- `POST /e` — accepts an event body (any `Content-Type`; `sendBeacon`/`fetch`),
  publishes the envelope, returns `204`.
- `GET /e` — classic `<img>` beacon; same identity→hash→envelope→publish path
  (fields ride in the query string), returns a 1×1 transparent GIF.
- `OPTIONS /e` — CORS preflight, answered `204`; never publishes.
- `GET /healthz` — Cloud Run liveness probe.

Browser-facing behavior:

- **Credentialed CORS** (`src/cors.ts`): the identity cookies are minted
  `SameSite=None; Secure; HttpOnly` for a third-party context, so a cross-origin
  `fetch`/`XHR` with `credentials: 'include'` requires the server to **reflect**
  the request `Origin` (the wildcard `*` is illegal on credentialed requests),
  return `Access-Control-Allow-Credentials: true`, and always `Vary: Origin`.
  The allowlist comes from `FGP_CORS_ALLOWED_ORIGINS`; empty ⇒ reflect any
  origin — the documented, overridable default, since the pixel embeds on
  arbitrary opted-in tenant domains.
- **No CDN caching** of `/e`: every `/e` response carries `Cache-Control:
  no-store` so the CDN-backed LB (`CACHE_ALL_STATIC`) never serves a cached
  response and never swallows a `Set-Cookie` identity refresh.
- **Graceful shutdown** (`src/shutdown.ts`): `SIGTERM`/`SIGINT` drain in-flight
  requests via `server.close()` so an awaited publish is not cut off on Cloud
  Run scale-in / redeploy.

- **Consent gate** (`src/consent.ts`): every event resolves a consent decision
  (`ti_optout` cookie → `Sec-GPC` → `DNT` → explicit payload `consent` →
  configured default). When denied the collector mints no identity cookie and
  nulls the `ti_*` / hashed-PII / `device_fp` columns (raw PII is redacted
  regardless), sets `tracking_allowed=false`, and still returns 204/GIF — privacy
  handling never breaks the host page. `GET|POST /optout` sets a durable
  `ti_optout` cookie and clears the identity cookies.

Configuration (`src/config.ts`, all via env): `PORT` (default `8080`),
`FGP_PEPPER` (required — fail-closed), `FGP_FIREHOSE_STREAM` (AWS: Amazon Data
Firehose stream → Snowflake; takes precedence) / `FGP_PUBSUB_TOPIC` (GCP) —
both empty ⇒ Noop publish, `FGP_FIREHOSE_DEADLETTER_STREAM` / `FGP_DEADLETTER_TOPIC`
(optional dead-letter targets),
`FGP_CORS_ALLOWED_ORIGINS` (comma list; empty ⇒ reflect-any),
`FGP_DEFAULT_CONSENT` (`granted`|`denied`, default `granted`),
`FGP_HONOR_DNT_GPC` (bool, default on).

```bash
npm install
npm run build   # tsc
npm test        # vitest (in-process supertest; no network / GCP)
```

## Client pixel (`client/`)

The embeddable browser tag (the client half of the collector). Loaded via a
`<script>` tag, it reads its config from `data-*` attributes, drains an async
command queue (`window.fgp`), fires an automatic `pageview`, exposes
`track(name, props)`, and sends events down a **credentialed** transport ladder
so identity cookies flow: `navigator.sendBeacon` → `fetch({credentials:'include',
keepalive:true})` → `<img>` GET beacon.

- **Device fingerprint.** The pixel gathers **stable, permission-free** signals
  (`language(s)`, `platform`, `timezone`, screen geometry, `hardwareConcurrency`,
  `deviceMemory`, `maxTouchPoints`) into an `fp` block. Optional high-entropy
  `canvas` / `webgl-vendor` signals are **opt-in** (`data-fp-advanced`, off by
  default) and are dropped from `raw_payload` (only the hash keeps them).
- **Keyed server-side, never raw.** The client only *collects* signals; the
  server (`src/fingerprint.ts`) canonicalizes them (key-order-independent) and
  computes `device_fp = HMAC-SHA256(canonical, pepper)` — fail-closed to `null`
  when un-peppered, exactly like lead-PII hashing. The warehouse stores only the
  peppered `device_fp`, never a raw fingerprint string.
- **Fallback signal.** `device_fp` is a **weak** join key for cookie-blocked
  browsers (signals drift; anti-fingerprinting defenses defeat the advanced
  ones). First-party identity cookies remain the primary id. Tenants own consent
  (GDPR / ePrivacy).

The modules are node-testable via dependency injection (no jsdom). Build the
browser bundle with `npm run build:client` (esbuild → `client/dist/pixel.js`).
See [`client/README.md`](client/README.md) for the embed snippet, `data-*`
attributes, and consent notes.

## Warehouse (infra/)

The BigQuery warehouse landing layer is defined as Infrastructure-as-Code under
[`infra/terraform`](infra/terraform), with canonical DDL and docs in
[`warehouse/`](warehouse/README.md).

- `raw_pixel_events` — append-only landing table for streamed pixel events
  (day-partitioned on `received_at`, clustered on `pixel_id, event_name`,
  `require_partition_filter = true`).
- `dead_letter_events` — events that fail decode/parse/validate/transform/load
  (`raw_payload` stored as `STRING` since it may be unparseable).

Terraform is the source of truth for `apply`; the `warehouse/ddl/*.sql` files
mirror the JSON schemas and back a drift check. See
[`warehouse/README.md`](warehouse/README.md) for plan/apply and the
schema-change policy.

The module is **self-bootstrapping**: it enables the GCP APIs it needs
(`infra/terraform/services.tf`, toggle `enable_services`, default `true`), so a
bare `terraform apply` on a fresh project works without first running
`gcloud services enable`. Orgs that manage APIs centrally set
`enable_services = false`. See
[Project API enablement](warehouse/README.md#project-api-enablement).

## Pixel gateway (edge)

The public edge that ingests pixel hits is also IaC
(`infra/terraform/gateway.tf`, `secrets.tf`), gated on `enable_gateway`
(default `true`):

```
client ─▶ global HTTPS LB + Cloud CDN ─▶ Cloud Run gateway ─▶ Pub/Sub ─▶ raw_pixel_events
                                              └─ pepper from Secret Manager
```

The Cloud Run service is LB-only ingress; the gateway keyed-hashes IP /
identifiers with a **pepper** secret (container in IaC, **value supplied
out-of-band — never committed**) before publishing. The `region`, `service`,
and `image` variables match the `TF_VAR_*` the Deploy workflow sets, so the
keyless CD applies the gateway out of the box. See
[`warehouse/README.md`](warehouse/README.md#pixel-gateway-edge-layer-cloud-run--lbcdn--pepper)
for the edge layer, the domain/HTTPS toggle, and the pepper operator step.

## Dashboard API (`dashboard-api/`)

A **read-only** Node/TypeScript (Express) service — a *second* Cloud Run
service alongside the collector — that serves partition-filtered,
consent-and-bot-gated warehouse aggregates to the dashboard frontend
(FGP-21 / E1). It is a **self-contained subpackage** (`dashboard-api/`) with its
own `package.json`, `tsconfig`, `Dockerfile`, and tests, so it never disturbs
the collector's root build/deploy.

- **Read-only, three independent guards:** IAM (dataset-scoped
  `bigquery.dataViewer` + project `bigquery.jobUser`, **never** a write role),
  code (the `QueryClient` exposes only `query()`), and cost (`maximumBytesBilled`
  on every job).
- **Partition-filter enforced in code:** `require_partition_filter = true` on
  `raw_pixel_events` means any read omitting a `received_at` filter hard-errors,
  so the API ALWAYS injects a bounded window and rejects an over-wide span
  before hitting BigQuery.
- **Reads the views, not the base table:** querying `identity_map` /
  `person_map` inherits the consent gate (`tracking_allowed`) and bot exclusion
  (`bot_flag`) for free.

The IaC (`infra/terraform/dashboard_api.tf`) is gated on `enable_dashboard_api`
(**default `false`**), so a default `terraform apply` is unchanged and adds no
billing. **There is no CD path building the dashboard image yet** (a follow-up);
enabling the layer applies against the placeholder `dashboard_api_image`. The
root `npm run build` / `npm test` fan out into this subpackage so CI gates on
it. See [`dashboard-api/README.md`](dashboard-api/README.md) for endpoints,
config, and the opt-in.
