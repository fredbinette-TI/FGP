# Warehouse (BigQuery)

The FGP warehouse landing layer, defined as Infrastructure-as-Code.

## Layout

```
infra/terraform/          # Terraform — source of truth for `apply`
  schemas/*.json          # BigQuery table schemas (referenced by table resources)
warehouse/ddl/*.sql       # Canonical CREATE TABLE DDL (docs + drift check)
warehouse/rollups/*.sql   # Scheduled-query SELECT bodies (materialize the rollups)
warehouse/dsar/*.sql      # DSAR/erasure operator runbooks (not wired into apply)
scripts/validate_schemas.py  # Offline JSON validity + DDL<->schema parity check
```

> **Why `rollups/` and `dsar/` sit outside `ddl/`.** The parity check
> (`scripts/validate_schemas.py`) auto-discovers every `schemas/*.json` and
> parses the matching `ddl/<name>.sql` as a `CREATE TABLE`. Non-`CREATE-TABLE`
> SQL (scheduled-query bodies, imperative `DELETE`s) lives outside `ddl/` so it
> is never mis-parsed. The two rollup **tables** still have a JSON schema + a
> `ddl/rollup_*.sql` that DO join the parity check; only their SELECT **bodies**
> live in `rollups/`.

## Tables

| Table                | Purpose                                              | `raw_payload` |
|----------------------|------------------------------------------------------|---------------|
| `raw_pixel_events`   | Append-only landing table for streamed pixel events. | `JSON`        |
| `dead_letter_events` | Events that failed decode/parse/validate/transform/load. | `STRING`  |
| `identity_map`       | **View** — identity-resolution graph over `raw_pixel_events` (see below). | — |
| `person_map`         | **View** — master-person-id associations (D1): UUIDs collapsed by shared hashed identity, over `identity_map` (see below). | — |
| `cross_site_value`   | **View** — per-person cross-site footprint (EPIC E): resolved persons × sites touched, over `person_map` + `raw_pixel_events` (see below). | — |
| `rollup_identity_daily`   | **Table** — daily materialized rollup of `identity_map` activity (EPIC E, FGP-22; gated on `enable_rollups`). | — |
| `rollup_cross_site_daily` | **Table** — daily materialized rollup of `cross_site_value` footprint metrics (EPIC E, FGP-22; gated on `enable_rollups`). | — |

Both tables are **day-partitioned on `received_at`**. `raw_pixel_events` sets
`require_partition_filter = true` (every query must include a `received_at`
filter — this bounds scan cost) and clusters on `pixel_id, event_name`.
`dead_letter_events` clusters on `error_stage`.

`raw_payload` is `JSON` in the landing table (queryable) but `STRING` in the
dead-letter table on purpose: a rejected payload may be unparseable / invalid
JSON, so it must always be storable.

## Ingest buffer (Pub/Sub)

A durable Pub/Sub buffer sits in front of the landing layer (`infra/terraform/pubsub.tf`,
`iam.tf`). It is toggled by `enable_pubsub` (default `true`) so the buffer can be
enabled/disabled independently of the warehouse tables.

```
gateway ──publish──▶ topic (fgp-pixel-events)
                        │
                        ▼  BigQuery subscription (fgp-pixel-events-to-bq)
                     raw_pixel_events        (successful writes stream straight in)
                        │
                        └─after max_delivery_attempts failures─▶ DLQ topic
                                                                 (fgp-pixel-events-dlq)
                                                                    │
                                                                    ▼ pull subscription
                                                                 (fgp-pixel-events-dlq-pull)
                                                                 messages retained for inspection
```

- **BigQuery subscription** (`google_pubsub_subscription.pixel_events_to_bq`) writes
  directly into `raw_pixel_events` using `use_table_schema = true`
  (top-level JSON keys → table columns), `drop_unknown_fields = true` (extra keys are
  ignored, not rejected), and `write_metadata = false` (no Pub/Sub metadata columns).
  `require_partition_filter = true` on the table constrains *queries*, not streaming
  writes, so the subscription writes normally.
- **Dead-letter queue.** After `max_delivery_attempts` (default 5) failed writes a
  message is routed to the DLQ topic instead of blocking the subscription. The DLQ has
  its own pull subscription so dead-lettered messages are **retained and inspectable**
  — a bare DLQ topic with no subscription would silently drop them.

### Message contract (gateway → topic)

Publish a **JSON object whose keys are `raw_pixel_events` column names**. The three
REQUIRED columns must always be present:

| Field         | Type                         | Notes                                  |
|---------------|------------------------------|----------------------------------------|
| `event_id`    | string                       | Dedupe key (UUID).                     |
| `received_at` | RFC3339 timestamp string     | Partition column, e.g. `2026-07-14T23:12:34Z`. |
| `raw_payload` | JSON value                   | `JSON`-typed column; send a JSON value directly (not a stringified blob). |

All other columns (`event_name`, `pixel_id`, `http_headers`, …) are optional; unknown
keys are dropped. A message that omits a REQUIRED column, sends a bad timestamp, or
otherwise fails the schema mapping will fail the write and — after
`max_delivery_attempts` — land in the DLQ. **This is the intended failure mode, not
data loss:** dead-lettered messages are retained on the DLQ pull subscription.

> **Boundary.** The DLQ is *not* wired into the `dead_letter_events` table. That table
> has a richer REQUIRED schema (`error_id`, `error_stage` taxonomy, `raw_payload` as
> `STRING`) that a raw Pub/Sub BigQuery subscription cannot populate. Draining the DLQ
> into `dead_letter_events` with proper error metadata is downstream pipeline work,
> out of scope for this IaC.

**IAM.** The Pub/Sub service agent (force-created via
`google_project_service_identity`, google-beta) is granted `bigquery.dataEditor` +
`bigquery.metadataViewer` on the dataset, `pubsub.publisher` on the DLQ topic, and
`pubsub.subscriber` on the source subscription. IAM propagation can make the first
post-apply writes fail transiently; this resolves on its own within a minute or two.

## Pixel gateway edge layer (Cloud Run + LB/CDN + pepper)

The public edge that fronts the ingest buffer is defined in
`infra/terraform/gateway.tf` + `secrets.tf` and toggled by `enable_gateway`
(default `true`). Warehouse-only users set it `false` to avoid the billable LB /
static IP / CDN.

```
client ──▶ global external HTTPS LB (+ Cloud CDN)
              │  Serverless NEG
              ▼
         Cloud Run gateway ──publish──▶ topic (fgp-pixel-events) ──▶ raw_pixel_events
              │
              └─ reads the hashing pepper from Secret Manager (latest version)
```

- **Cloud Run** (`google_cloud_run_v2_service.gateway`) runs `var.image` as
  `var.service` in `var.region` under a dedicated least-privilege runtime SA.
  Ingress is `INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER`, so the service is
  reachable **only through the load balancer**, not its `*.run.app` URL.
- **Load balancer / CDN.** A Serverless NEG → global `EXTERNAL_MANAGED` backend
  service (`enable_cdn = true`) → url-map → target proxy → global forwarding
  rule on a static anycast IP (`gateway_lb_ip`). When `var.domain` is unset the
  LB exposes **HTTP (:80)** only so it stays applyable without DNS; set
  `var.domain` to add a `google_compute_managed_ssl_certificate` + **HTTPS
  (:443)** with an :80 → :443 redirect. The managed cert stays `PROVISIONING`
  (up to ~60 min) until a DNS A-record points the domain at `gateway_lb_ip`.
- **Public pixel.** `run.invoker` is granted to `allUsers` (toggle
  `allow_unauthenticated`; set `false` where a Domain-Restricted-Sharing org
  policy blocks it).
- **IAM.** The gateway SA gets `roles/secretmanager.secretAccessor` on the
  pepper secret and — when `enable_pubsub` is also on —
  `roles/pubsub.publisher` on the ingest topic.
- **Deploy contract.** `deploy.yml` passes `TF_VAR_project_id`, `TF_VAR_region`,
  `TF_VAR_service`, and `TF_VAR_image`; these map 1:1 to the declared variables,
  so the keyless CD applies the gateway out of the box with no workflow edits.

### Pepper secret (operator step)

`secrets.tf` creates only the Secret Manager **container**
(`var.pepper_secret_id`, default `fgp-pixel-pepper`). The **value is never
committed**. The gateway reads the `latest` version via `secret_key_ref`, so add
one out-of-band before (or shortly after) the first deploy:

```bash
printf '%s' "$YOUR_PEPPER" | \
  gcloud secrets versions add fgp-pixel-pepper --data-file=- --project="$PROJECT"
```

Alternatively supply a sensitive `TF_VAR_pepper_value` to let Terraform create
the first version (`google_secret_manager_secret_version.pepper`); leave it
`null` to keep the value entirely out of Terraform state.

> **Required APIs.** The gateway needs `run`, `compute`, and `secretmanager`
> enabled on the project. These are managed by Terraform — see
> [Project API enablement](#project-api-enablement) below.

## Dashboard front door (SPA + API behind one LB, optional IAP)

The dashboard edge is defined in `infra/terraform/dashboard.tf` +
`dashboard_api.tf` + `iap.tf` and toggled by `enable_dashboard` (**default
`false`**, so a default apply provisions nothing here and stays unbilled — like
`enable_gateway`/`enable_dashboard_api`). FGP-32 / E12 turned it on end-to-end.

```
client ──▶ external HTTPS LB ──┬─ /api/* ─▶ Dashboard API (Cloud Run, BigQuery read-only)
              │  (url-map)      └─  /*    ─▶ Dashboard SPA (Cloud Run, nginx static)
              └─ optionally IAP-protected — one Google sign-in in front of BOTH
```

- **One shared LB for same-origin.** A single `EXTERNAL_MANAGED` HTTPS LB with a
  url-map **path matcher** routes `/api/*` to the API backend and everything else
  to the SPA. That gives the SPA its expected same-origin `/api/...` with **no
  CORS** (`dashboard_api_cors_allowed_origins` stays empty). Both Cloud Run
  services set ingress to **internal+LB-only**, so the LB is the sole entry point.
  As with the gateway, no `dashboard_domain` ⇒ HTTP (:80) only; set one for a
  managed cert + HTTPS (:443). `dashboard_lb_ip` is the A-record target.
- **Enabling the SPA implies the API.** `enable_dashboard` turns on the Dashboard
  API service (so the `/api` backend exists) and its dataset-scoped read IAM.
- **SPA is static-only.** Its dedicated runtime SA gets **no BigQuery grants**;
  only the API SA has `roles/bigquery.dataViewer` (dataset) + `jobUser` (project),
  never a write role.
- **IAP (optional, `enable_iap`).** Identity-Aware Proxy on the LB **backend
  services** (not directly on Cloud Run) puts one Google sign-in in front of both.
  The IAP service agent gets `roles/run.invoker` on both services and human access
  is `roles/iap.httpsResourceAccessor` for `iap_members`; `allUsers` is **not**
  granted when IAP is on (fails closed). IAP requires HTTPS, so `enable_iap`
  requires `dashboard_domain` (enforced by a resource precondition). Provide an
  OAuth client via `iap_create_brand = true` (org-internal brand) **or** an
  existing `iap_oauth_client_id`/`iap_oauth_client_secret` (the secret is
  sensitive — pass via `TF_VAR`/a repo secret, never commit it).
- **Deploy contract.** `deploy.yml` builds the SPA image (guarded on
  `dashboard/Dockerfile`) and the API image (guarded on `dashboard-api/Dockerfile`)
  and passes `TF_VAR_dashboard_image` / `TF_VAR_dashboard_api_image` + the enable
  flags; `enable_iap` is gated on the IAP repo vars/secrets being present and
  degrades to LB-without-IAP otherwise. The gateway-only path is unaffected (each
  extra build step is guarded on its Dockerfile existing).

> **Required APIs.** The front door additionally needs `iap` enabled on the
> project (appended to `activate_apis`); `run`/`compute` are already required by
> the gateway.

## Project API enablement

The module is **self-bootstrapping**: `infra/terraform/services.tf` enables the
GCP APIs it needs via `google_project_service`, so a bare `terraform apply` on a
fresh project no longer fails with a "service not enabled" error. Every resource
that needs an API declares `depends_on = [google_project_service.apis]` (on the
whole `for_each` collection, so it stays valid even when the set is empty), so
the APIs are turned on before anything that uses them.

- Toggled by `enable_services` (default `true`). Orgs that manage API enablement
  centrally (org policy / landing-zone module) set `enable_services = false`;
  the service set then becomes empty and Terraform assumes the APIs in
  `activate_apis` are already on. The `depends_on` references remain valid
  against the empty map, so nothing else changes.
- `activate_apis` (default: `bigquery`, `pubsub`, `run`, `compute`,
  `secretmanager`, `iam`, `serviceusage` — all `*.googleapis.com`) is a
  superset. `pubsub`/`run`/`compute`/`secretmanager` are only strictly needed
  when the matching `enable_pubsub`/`enable_gateway` toggles are on, but a static
  superset is simplest and harmless.
- `disable_on_destroy = false` and `disable_dependent_services = false`: a shared
  warehouse project must **never** turn off an API on `terraform destroy` — other
  workloads may depend on it.
- **Propagation.** Newly enabled APIs can take ~1 min to propagate. The very
  first apply on a brand-new project may need a re-run; this is expected. No
  `time_sleep`/provisioner is used, so offline `validate` stays hermetic.

## Identity resolution, consent & retention (EPIC D)

### Consent columns

`raw_pixel_events` carries three consent columns: `tracking_allowed` (`BOOL`) and
`consent_state` (`STRING`), both schema v5, plus `consent_reason` (`STRING`, added
schema v8). The collector resolves consent per request (opt-out cookie → `Sec-GPC`
→ `DNT` → explicit payload signal → configured default) and, when tracking is
denied, mints no identity cookie and nulls the `ti_*` / `email_sha256` /
`phone_sha256` / `device_fp` columns while still redacting raw PII.
`tracking_allowed = FALSE` marks such rows so consent is also enforceable at
**read time** (see the view below). See [`src/consent.ts`](../src/consent.ts).

- **`tracking_allowed`** is the sole enforcement gate — the boolean the
  `identity_map` / `person_map` views read (`NULL`/pre-v5 = allowed).
- **`consent_state`** is the resolved outcome (`granted` / `denied`).
- **`consent_reason`** records *which precedence rung* decided the outcome
  (`optout` / `gpc` / `dnt` / `payload` / `default`) — audit-only provenance so a
  DSAR/regulatory review can prove *why* tracking was denied (or granted) for a
  given event. It is a low-cardinality label with no user data; it is **not** a
  gate and is never used to widen collection. Null on pre-v8 rows.

An audit query — denied hits grouped by the signal that denied them:

```sql
SELECT consent_reason, COUNT(*) AS events
FROM `PROJECT.fgp_raw.raw_pixel_events`
WHERE received_at >= TIMESTAMP('2020-01-01')   -- required partition filter
  AND tracking_allowed IS FALSE
GROUP BY consent_reason
ORDER BY events DESC;
```

### `identity_map` view

`identity_map` (Terraform `google_bigquery_table` with a `view` block; SQL in
[`warehouse/ddl/identity_map.sql`](ddl/identity_map.sql)) stitches the several
identifiers (`ti_uid`, `ti_global`, `email_sha256`, `phone_sha256`, `device_fp`)
into a resolved canonical id and emits the identity-graph **edges** —
co-occurrence pairs observed on the same event.

- **Resolved id priority:** `email_sha256` > `phone_sha256` > `ti_global` >
  `ti_uid` > `device_fp` (a deterministic per-event pick).
- **Consent at read time:** rows with `tracking_allowed = FALSE` are excluded;
  `NULL` (pre-v5 rows) is treated as allowed.
- **Bot/abuse at read time (D4):** rows with `bot_flag = TRUE` are excluded too
  (`bot_flag IS NOT TRUE`), so ingest-flagged crawlers/automation never stitch
  into the graph; `NULL`/absent (pre-v9 rows) is treated as human. This is where
  the observe-only ingest flag is actually enforced, reversibly (raw rows stay).
- **Cost control:** the base table sets `require_partition_filter = true`, so any
  query through the view must still filter `received_at`.
- **Boundary.** A full connected-components stitch (transitively merging ids that
  never co-occur on one event) is **downstream scheduled work**, consistent with
  the "downstream pipeline is out of scope for this IaC" boundary above. The
  first slice of that stitch — collapsing UUIDs by a shared hashed identity —
  ships as the `person_map` view below.

### `person_map` view (Master Person ID, D1)

`person_map` (Terraform `google_bigquery_table` with a `view` block; SQL in
[`warehouse/ddl/person_map.sql`](ddl/person_map.sql)) is the **first slice** of
the transitive stitch that `identity_map` defers. It collapses the UUID
identifiers (`ti_uid`, `ti_global`) that share a **strong hashed identity**
(`email_sha256` / `phone_sha256`) under one **master person id** (the hashed
anchor). Two distinct UUIDs that ever appeared alongside the same email hash both
resolve to that hash → they collapse into a single master person.

It is built **on top of `identity_map`**, not directly on `raw_pixel_events`.
That is the DRY choice: the consent gate and the cookieless `device_fp` re-link
gate (FGP-15) are already baked into `identity_map`'s edges, so `person_map`
inherits **both** automatically and cannot drift from them. An `identity_map`
edge that pairs a UUID with a hashed anchor **is** a `uuid → person` association;
`person_map` selects exactly those edges and normalizes the UUID to the subject,
the anchor to the master.

- **Columns (one row per per-event association):** `received_at` (passthrough of
  the base partition column), `event_id`, `id_type` (`ti_uid` | `ti_global`),
  `id_value` (the UUID), `master_person_id_type` (`email_sha256` | `phone_sha256`),
  `master_person_id` (the hashed anchor / person key), and `master_person_rank`
  (`1`=email, `2`=phone) so a downstream `MIN` picks one anchor deterministically.
- **Collapse is a downstream aggregation over a window**, mirroring the "edges
  here, closure downstream" contract (a global `GROUP BY` inside the view would
  pre-aggregate `received_at` away and break `require_partition_filter`). The
  canonical query:

  ```sql
  -- master person id per UUID within a window; email beats phone, then
  -- lexicographic tiebreak on the hash value.
  SELECT id_type, id_value,
         ARRAY_AGG(master_person_id
                   ORDER BY master_person_rank, master_person_id
                   LIMIT 1)[OFFSET(0)] AS master_person_id
  FROM `PROJECT.fgp_raw.person_map`
  WHERE received_at >= TIMESTAMP("2020-01-01")   -- required partition filter
  GROUP BY id_type, id_value;
  ```

- **Cost control:** the constraint propagates from `raw_pixel_events` through
  `identity_map`, so any query through `person_map` must still filter
  `received_at` (kept as a passthrough column for exactly this reason).
- **Coupling.** `person_map` reads `identity_map`'s edge columns by name
  (`id_type_a`, `id_value_a`, `id_type_b`, `id_value_b`, `received_at`,
  `event_id`); a change to that shape silently breaks it. Both files carry a
  cross-reference comment.
- **Boundary (still the connected-components frontier).** UUID↔UUID edges
  (`ti_uid`↔`ti_global`, same browser) are **excluded** — D1 collapses by
  *hashed identity*, not device continuity. There is **no transitive closure**:
  email↔email via a shared UUID, and email↔phone for the same person, are **not**
  unified — they remain two master persons. A UUID seen with two anchors (shared
  browser, family) has no single true person; the `MIN(rank, value)` pick is
  deterministic but arbitrary (a known single-hop limitation).
- **Privacy.** `master_person_id` is a peppered email/phone hash — no new raw
  PII. Because the view derives live, DSAR deletes on `raw_pixel_events`
  propagate automatically.

## Cross-site value (EPIC E)

### `cross_site_value` view

`cross_site_value` (Terraform `google_bigquery_table` with a `view` block; SQL in
[`warehouse/ddl/cross_site_value.sql`](ddl/cross_site_value.sql)) is the internal,
analyst-facing surface that answers the **cross-site value** question a first-party
graph exists to answer: *for a resolved person, which distinct sites/tenants did
they touch, how often, and what value did they generate.*

It is built **on top of `person_map`** (the UUID → master-person mapping), joined
back to `raw_pixel_events` for the **site dimension** (`pixel_id` / `account_id` /
`event_name`). That is the same DRY choice as `person_map`-on-`identity_map`: the
consent gate, the bot/abuse gate (FGP-19) and the cookieless `device_fp` re-link
gate (FGP-15) are baked into `identity_map` and flow through `person_map`, so the
person↔UUID half inherits all three and cannot drift. The gates are **re-applied**
on the `raw_pixel_events` half (`tracking_allowed IS NOT FALSE AND bot_flag IS NOT
TRUE`) so a person's *non-anchor* (UUID-only) events on other sites can't smuggle
denied/bot rows back in.

Joining the mapping back to `raw_pixel_events` on the UUID value is what attributes
a person's **full cross-site footprint**, including their UUID-only events on sites
where no anchor ever co-occurred — `person_map` alone only sees the anchor events.

- **Grain — one row per (event, resolved person, site):** `received_at`
  (passthrough of the base partition column), `event_id`, `master_person_id`,
  `master_person_id_type` (`email_sha256` | `phone_sha256`), `master_person_rank`
  (`1`=email, `2`=phone), `pixel_id` (the "site"), `account_id`, `event_name`.
- **One master per UUID (fan-out guard).** `person_map` emits one row per anchor
  co-occurrence, so the view pre-collapses it to a single master per UUID (D1
  `MIN(rank, value)` tiebreak: email beats phone, then lexicographic on the hash)
  **before** the join. Skipping this would fan the join out and inflate counts —
  the single most important correctness detail.
- **Value = downstream aggregation.** "Value" is deliberately **not** hard-coded in
  the view: `raw_pixel_events` has no monetary column today (`raw_payload` is
  `JSON`). The view exposes the raw per-event grain; the canonical collapse below
  computes value as event/site counts and cross-site reach. The canonical query:

  ```sql
  SELECT
    master_person_id,
    ARRAY_AGG(master_person_id_type ORDER BY master_person_rank LIMIT 1)[OFFSET(0)]
      AS master_person_id_type,
    COUNT(DISTINCT pixel_id)                 AS site_count,   -- cross-site reach
    COUNT(DISTINCT event_id)                 AS event_count,
    COUNT(DISTINCT pixel_id) > 1             AS is_cross_site,
    MIN(received_at)                         AS first_seen,
    MAX(received_at)                         AS last_seen
  FROM `PROJECT.fgp_raw.cross_site_value`
  WHERE received_at >= TIMESTAMP("2020-01-01")   -- REQUIRED partition filter
  GROUP BY master_person_id;
  ```

  A value rollup can now use the standardized **`lead_value` `FLOAT64` column**
  (FGP-33 / E13) — e.g. `SUM(lead_value)` / `AVG(lead_value)` for conversion
  events — instead of `SUM(JSON_VALUE(raw_payload,'$.value'))` over an unstandard­
  ized payload. `cross_site_value` can adopt it in a **follow-up** (a warehouse-view
  ticket; E13 only produces the column). "Value" remains a tenant-reported
  count/score **proxy, not verified revenue** — there is no monetary/currency
  column.
- **Cost control.** `raw_pixel_events` sets `require_partition_filter = true` and
  the constraint propagates through the views, so every query **through**
  `cross_site_value` must still filter `received_at` (kept as the passthrough
  column so the caller's predicate pushes onto the event scan). Note the person
  mapping half scans `person_map` **full-history** (a fixed wide `received_at`
  floor inside the view) so a UUID's master is known even when its anchoring event
  predates the caller's window — the caller's `received_at` filter bounds which
  events are *counted*, not which persons are *known*.
- **Coupling.** The view reads `person_map`'s output columns (`id_type`,
  `id_value`, `master_person_id`, `master_person_id_type`, `master_person_rank`,
  `received_at`) and `raw_pixel_events`' `ti_uid` / `ti_global` / `pixel_id` /
  `account_id` / `event_name` / `event_id` / gate columns by name; a rename in
  either upstream silently breaks it. All three files carry a cross-reference
  comment.
- **Boundary (inherited D1 single-hop limit).** Only **anchored** persons appear —
  a UUID that never co-occurred with an email/phone hash has no `master_person_id`,
  so purely anonymous UUID-only traffic is **not** attributed. No transitive
  email↔phone unification, and shared-device ambiguity (a UUID seen with two
  anchors → a deterministic-but-arbitrary master) carries over; cross-site counts
  inherit it. Consistent with `person_map`'s stated frontier.
- **Privacy.** No new PII: `master_person_id` is the existing peppered email/phone
  hash; `pixel_id` / `account_id` are tenant labels. Because the view derives live,
  DSAR deletes on `raw_pixel_events` propagate automatically.

### Scheduled rollup tables (FGP-22 / E2)

Two small, day-partitioned **materialized** rollups let the dashboard read
pre-aggregated daily metrics instead of re-scanning `raw_pixel_events` (through
the views) on every request. They are defined in `infra/terraform/rollups.tf` +
`iam.tf`, gated on `enable_rollups` (**default `false`**), so a default apply is
byte-for-byte unchanged and adds no billing (matches `enable_cloud_armor` /
`enable_dashboard_api`).

```
identity_map / cross_site_value  ──scheduled query (DTS, daily)──▶  rollup_* tables
   (gated VIEWS, derive-on-read)     WRITE_TRUNCATE over a rolling      (DATE-partitioned
                                     received_at window, as a           on `day`,
                                     dedicated scheduler SA)            require_partition_filter)
```

- **Tables.** `rollup_identity_daily(day, resolved_identities, identity_edges)`
  and `rollup_cross_site_daily(day, distinct_persons, cross_site_persons,
  distinct_sites, event_count)`. Both are `DATE`-partitioned on `day` with
  `require_partition_filter = true` (so every read is bounded, like
  `raw_pixel_events`) and carry partition expiry as a staleness backstop. Their
  JSON schema + `ddl/rollup_*.sql` join the parity check.
- **Bodies read the VIEWS, never `raw_pixel_events`**
  ([`warehouse/rollups/*.sql`](rollups/)), so the consent / bot / device_fp
  re-link gates are inherited and cannot drift. Each carries a rolling
  `received_at` floor (`TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL
  rollup_window_months MONTH)`) that both bounds scan cost — the **only**
  footprint bound, since a scheduled query has no `maximumBytesBilled` knob — and
  satisfies the propagated `require_partition_filter` (drop it and the job
  hard-errors, fail-safe).
- **Materialization.** One `google_bigquery_data_transfer_config`
  (`data_source_id = "scheduled_query"`) per rollup, `write_disposition =
  WRITE_TRUNCATE`, `location = var.location` (must equal the dataset location),
  running as a dedicated least-privilege **scheduler SA**. A full
  truncate-and-rebuild each run is idempotent and re-derives from the gated
  views.
- **IAM (least-privilege).** The scheduler SA gets dataset `dataViewer` (read the
  source views) + **table-scoped** `dataEditor` on *only* the two rollup tables
  (write results) + project `jobUser` (run jobs). The Data Transfer Service
  service agent needs `serviceAccountTokenCreator` on the SA to impersonate it.
  The Dashboard API's existing `dataViewer` already covers reading the rollups,
  so no new read grant is needed. ⚠️ The **applier's** identity also needs
  `serviceAccountUser` (actAs) on the scheduler SA to create the transfers (grant
  out-of-band); IAM/actAs propagation can make the **first** scheduled run fail
  transiently.
- ⚠️ **Residual DSAR/consent surface.** Unlike the live views, a materialized
  copy does **not** propagate a base-table `DELETE` instantly. Mitigations: the
  bodies read only the gated views, store only **counts** (no raw PII / no
  hashes), rebuild via `WRITE_TRUNCATE` each run (so a DSAR delete / opt-out
  clears within one schedule interval) and carry partition expiry. Treat the
  bounded staleness window as the residual surface.
- ⚠️ **Non-additive metrics.** `distinct_persons` / `cross_site_persons` /
  `distinct_sites` (and `resolved_identities`) are per-day `COUNT(DISTINCT …)`
  values — a **display grain**, *not* summable across days (a person/site active
  on multiple days is counted once per day). `identity_edges` and `event_count`
  are additive.
- **Config.** `enable_rollups` (default `false`), `rollup_schedule` (default
  `"every 24 hours"`), `rollup_window_months` (default `null` ⇒ derive from
  `retention_months`, `ceil`'d to an integer), and the table-name vars
  `rollup_identity_table` / `rollup_cross_site_table` (also surfaced to the
  Dashboard API so `/api/cross-site/summary` reads the right table).

### Cross-site attribution (E5)

The **query-layer sibling** of the rollup (FGP-25 / E5): the three attribution
questions — **co-visitation**, **shared users**, and **assisted leads** — are
plain aggregations over the existing `cross_site_value` view, so **no new view
or table is needed**. They ship as parameterized query builders + read endpoints
in the Dashboard API (`dashboard-api/src/queries.ts`,
[`dashboard-api/README.md`](../dashboard-api/README.md)), reading the view
**live** (like `/api/identities/summary` over `identity_map`), bounded by the
`[since, until)` window, a `LIMIT`, and the per-job `maximumBytesBilled` cap.
Aggregating over the view (rather than a new rollup) keeps the consent / bot /
`device_fp` re-link gates from drifting; co-visitation and assisted-leads are
pairwise/path and parameterized (site filters, conversion event), which do not
reduce to a small day-partitioned rollup without a cardinality blow-up.

**Privacy — counts + tenant site labels only, never `master_person_id`** (the
peppered email/phone hash). That is why *shared users* is a site-count
distribution, not a person list. Every user value rides as a bound param
(`@since`, `@until`, `@limit`, `@conversion_event`); only the project/dataset/
view name is interpolated (inside backticks). The window is always present so
the propagated `require_partition_filter` is satisfied.

The canonical SQL for each (all bound params):

```sql
-- Co-visitation — site pairs sharing persons.
WITH ps AS (
  SELECT DISTINCT master_person_id, pixel_id
  FROM `PROJECT.DATASET.cross_site_value`
  WHERE received_at >= @since AND received_at < @until )
SELECT a.pixel_id AS site_a, b.pixel_id AS site_b,
       COUNT(DISTINCT a.master_person_id) AS shared_persons
FROM ps a JOIN ps b
  ON a.master_person_id = b.master_person_id AND a.pixel_id < b.pixel_id
GROUP BY site_a, site_b ORDER BY shared_persons DESC LIMIT @limit;
```

```sql
-- Shared users — cross-site reach as COUNTS, not hashes (a site-count distribution).
WITH per_person AS (
  SELECT master_person_id, COUNT(DISTINCT pixel_id) AS site_count
  FROM `PROJECT.DATASET.cross_site_value`
  WHERE received_at >= @since AND received_at < @until
  GROUP BY master_person_id )
SELECT site_count, COUNT(*) AS persons
FROM per_person WHERE site_count > 1
GROUP BY site_count ORDER BY site_count DESC LIMIT @limit;
```

```sql
-- Assisted leads — a conversion on one site preceded by the same person's touch
-- on a DIFFERENT site (assist ordered strictly before the conversion).
WITH conv AS (
  SELECT master_person_id, pixel_id AS converting_site, event_id, received_at AS ts
  FROM `PROJECT.DATASET.cross_site_value`
  WHERE event_name = @conversion_event
    AND received_at >= @since AND received_at < @until ),
touches AS (
  SELECT master_person_id, pixel_id, received_at AS ts
  FROM `PROJECT.DATASET.cross_site_value`
  WHERE received_at >= @since AND received_at < @until )
SELECT c.converting_site, t.pixel_id AS assisting_site,
       COUNT(DISTINCT c.event_id) AS assisted_conversions
FROM conv c JOIN touches t
  ON t.master_person_id = c.master_person_id
  AND t.ts < c.ts AND t.pixel_id != c.converting_site
GROUP BY converting_site, assisting_site
ORDER BY assisted_conversions DESC LIMIT @limit;
```

### Leads + Pixel Health (E9)

E9 (FGP-29) adds two more **query-layer siblings** — again **no new view or
table** — but on a deliberate architectural split:

- **Leads** is an *identity/value* view, so it reads the same consent+bot-gated
  `cross_site_value` **view** as E5, for a **required** conversion event
  (`event_name = @event`): a daily `summary` and a per-`pixel_id` `by-site`
  breakdown. Same privacy contract — **counts + tenant site labels only, never
  `master_person_id`** (the hash is aggregated away with `COUNT(DISTINCT …)`).
  Resolved-only (the inherited D1 single-hop limit; anonymous conversions
  excluded).

- **Pixel Health / silent-domain** is a *delivery/operational* signal, so it is
  the **one** Dashboard API read off the base `raw_pixel_events` **table** rather
  than a gated view — because "is this pixel still POSTing events?" must not be
  conflated with "did it resolve anyone." This is safe because it is
  **aggregate-only**: it projects **only** `COUNT(*)` / `COUNT(DISTINCT day)` /
  `MIN`/`MAX(received_at)` grouped by the tenant `pixel_id` label — **never** an
  identity/PII column (`master_person_id`, `email_sha256`, `device_fp`,
  `raw_payload`, …), so no ungated data leaves the warehouse. It is deliberately
  **not** consent/bot-gated: a denied or bot hit still means the pixel is firing,
  and counts-only stays privacy-safe. The `received_at` window is always bound
  (satisfying `require_partition_filter`) and the byte cap still applies.

```sql
-- Pixel health — per-pixel delivery aggregates (aggregate-only, base table).
SELECT pixel_id,
       COUNT(*) AS events,
       COUNT(DISTINCT TIMESTAMP_TRUNC(received_at, DAY)) AS active_days,
       MIN(received_at) AS first_seen,
       MAX(received_at) AS last_seen
FROM `PROJECT.DATASET.raw_pixel_events`
WHERE received_at >= @since AND received_at < @until
  AND pixel_id IS NOT NULL
GROUP BY pixel_id ORDER BY events DESC LIMIT @limit;
```

```sql
-- Silent domains — active in baseline [since, recent_since) but silent in the
-- trailing recent [recent_since, until) window (recent_since = until − recentDays).
WITH baseline AS (
  SELECT pixel_id, COUNT(*) AS baseline_events, MAX(received_at) AS last_seen
  FROM `PROJECT.DATASET.raw_pixel_events`
  WHERE received_at >= @since AND received_at < @recent_since
    AND pixel_id IS NOT NULL
  GROUP BY pixel_id HAVING COUNT(*) >= @min_events ),
recent AS (
  SELECT DISTINCT pixel_id
  FROM `PROJECT.DATASET.raw_pixel_events`
  WHERE received_at >= @recent_since AND received_at < @until
    AND pixel_id IS NOT NULL )
SELECT b.pixel_id, b.baseline_events, b.last_seen
FROM baseline b LEFT JOIN recent r ON b.pixel_id = r.pixel_id
WHERE r.pixel_id IS NULL
ORDER BY b.baseline_events DESC LIMIT @limit;
```

Silent-domain detection is **operational, not authoritative** — a very-low-traffic
pixel can look "silent" on a short recent window, mitigated by the `@min_events`
baseline floor and a configurable `recentDays`. The shipped alert is this endpoint
plus the in-app alert panel; an out-of-band push channel (Slack/email/Cloud
Monitoring) needs CD + secrets and is a deferred follow-up.

- ⚠️ **Conversion event is a PARAMETER, never hardcoded.** `event_name` is a free
  `STRING` with no canonical "lead"/"conversion" value (the same reason "value"
  was deferred in `cross_site_value`), so assisted-leads takes a **required**
  `@conversion_event` — the endpoint returns 400 without it.
- ⚠️ **Cost.** Co-visitation and assisted-leads self-join / double-scan the view,
  and each view scan re-runs the stacked views over `raw_pixel_events` (plus
  `person_map`'s full-history person-resolution scan). Bounded by the window on
  **both** legs, `maxWindowDays`, `LIMIT @limit`, and `maximumBytesBilled` — but
  heavier than the rollup-backed summary. A materialized co-visitation rollup is
  a possible future optimization (out of scope, like the deferred monetary
  metric).
- ⚠️ **Inherited D1 single-hop limits** (from `cross_site_value`): only anchored
  persons attributed; no transitive email↔phone unification; shared-device
  dual-master ambiguity carries into pair counts. A boundary, not a regression.
- ⚠️ **Non-additive counts.** `shared_persons` / `persons` / `assisted_conversions`
  are window-scoped distinct counts — not summable across separate windows.
- **Coupling.** The builders read `cross_site_value`'s output columns
  (`master_person_id`, `pixel_id`, `event_name`, `event_id`, `received_at`) by
  name; a rename upstream silently breaks them (a cross-reference comment is
  carried in `queries.ts`).

### Identifier-type breakdown (E8 — Person Explorer)

The **query-layer sibling** for the Person Explorer's *Devices & multi-fingerprint*
tab (FGP-28 / E8): the identifier composition of the resolved population as a
**count distribution** by id type. Like the E5 builders it is a plain aggregation
over an existing view — the `identity_map` **view** — so **no new view or table
is needed**. It ships as a parameterized builder + read endpoint in the Dashboard
API (`buildIdTypeBreakdownQuery`, `GET /api/identities/id-type-breakdown`; see
[`dashboard-api/README.md`](../dashboard-api/README.md)), reading the view
**live**, bounded by the `[since, until)` window, a `LIMIT`, and the per-job
`maximumBytesBilled` cap.

**Privacy — counts + the id-type label only, never a hash.** The view emits
identity-graph edges as two `(id_type, id_value)` sides per row; the builder
UNNESTs both sides and returns `COUNT(DISTINCT id_value)` per `id_type`. The
`id_value` (a hashed identifier) is **aggregated away and never leaves the
warehouse** — the same contract as *shared users* being a distribution, not a
person list. This is deliberately an **aggregate** view of the person graph:
there is no keyed single-subject lookup and no endpoint accepts a person key or
returns a `master_person_id` (a true single-subject / DSAR-style view is deferred
behind auth). Every user value rides as a bound param (`@since`, `@until`,
`@limit`); only the project/dataset/view name is interpolated (inside backticks);
the window is always present so the propagated `require_partition_filter` holds.

```sql
-- Id-type breakdown — resolved population by identifier type as COUNTS, not hashes.
SELECT id.id_type AS id_type, COUNT(DISTINCT id.id_value) AS resolved_ids
FROM `PROJECT.DATASET.identity_map`,
UNNEST([
  STRUCT(id_type_a AS id_type, id_value_a AS id_value),
  STRUCT(id_type_b AS id_type, id_value_b AS id_value)
]) AS id
WHERE received_at >= @since AND received_at < @until
GROUP BY id_type ORDER BY resolved_ids DESC LIMIT @limit;
```

- ⚠️ **`device_fp` is a weak, gated fallback**, not a strong/primary key: it only
  contributes when its confidence clears the re-link threshold and the Apple guard
  did not fire (FGP-15). The breakdown must be labelled accordingly (the UI
  cross-links Methodology); a high `device_fp` count is coarse reach, not strong
  identity.
- ⚠️ **Non-additive counts.** `resolved_ids` is a window-scoped `COUNT(DISTINCT)`
  — a display grain, not summable across separate windows.
- **Coupling.** The builder reads `identity_map`'s edge columns (`id_type_a`,
  `id_value_a`, `id_type_b`, `id_value_b`) by name; a rename upstream silently
  breaks it (a cross-reference comment is carried in `queries.ts`).

### Retention & DSAR / erasure (FGP-18 / D3)

#### Retention — 25-month expiry (data minimization)

`raw_pixel_events` partitions expire after `var.retention_months` (**default
`25`** => `ceil(25 * 30.4375)` = **761 days**), wired through
`time_partitioning.expiration_ms`. This is the erasure-by-expiry lever;
BigQuery background-drops partitions older than the window.

- ⚠️ **Behavior change:** the default flips from *retain forever* to *25 months*.
  On the next `apply` for an existing deployment, partitions older than ~761 days
  begin expiring. To **retain longer** (or effectively forever), set
  `var.partition_expiration_days` to an explicit day-count — when non-null it
  **overrides** `retention_months`. Changing the expiry is an **in-place table
  update** (no recreate, no data copy).
- **`dead_letter_events` caveat.** That table stores raw (pre-redaction)
  payloads that **may contain unredacted PII** and has **no hashed keys**, so it
  is **not surgically erasable** by the DSAR `DELETE` below. Its bounded
  partition expiry (`var.deadletter_retention_days`, **default `90`**) is the
  **only** erasure lever — document it as a residual-PII surface.

#### DSAR / erasure of a subject — purge by uid / master / hash

There is no raw PII to match on — the peppered hashes and the durable UUID
cookies **are** the join keys. The operator runbooks live in
[`warehouse/dsar/`](dsar/) (outside `warehouse/ddl/`, so they don't disturb the
DDL↔schema parity check) and are **imperative operator tooling, not wired into
`terraform apply`**. Two steps:

1. **Resolve the key-set** —
   [`dsar/resolve_master_members.sql`](dsar/resolve_master_members.sql). "Purge
   by master" is **transitive over `person_map`**: a `master_person_id` *is* a
   hash, but a subject collapsed under it also has **UUID-only rows** (the E1/E4
   rows in `person_map`'s worked example) that carry no hash. This query expands
   a seed master hash into every `ti_uid` / `ti_global` that maps to it. For a
   uid or bare-hash seed the key-set is just the seed — skip this step.
2. **Delete** — [`dsar/purge_subject.sql`](dsar/purge_subject.sql): one
   partition-filtered `DELETE` OR-ing all resolved keys with **NULL-safe**
   predicates (an unset param never matches a `NULL` column):

   ```sql
   DELETE FROM `PROJECT.DATASET.raw_pixel_events`
   WHERE received_at >= @earliest            -- REQUIRED partition filter
     AND (
          (@ti_uid       IS NOT NULL AND ti_uid       = @ti_uid)
       OR (@ti_global    IS NOT NULL AND ti_global    = @ti_global)
       OR (@email_sha256 IS NOT NULL AND email_sha256 = @email_sha256)
       OR (@phone_sha256 IS NOT NULL AND phone_sha256 = @phone_sha256)
     );
   ```

   Because `email_sha256` / `phone_sha256` **are** the `master_person_id`,
   **purge by master** = feed the master hash into `@email_sha256` /
   `@phone_sha256` **plus** the UUIDs resolved in Step 1. Compute hashes as the
   HMAC-SHA256 of the normalized email/phone keyed by the same pepper the
   collector uses (see [`src/hashing.ts`](../src/hashing.ts)).

- **`device_fp` is deliberately excluded** from the default key-set — a coarse,
  gated, potentially shared print, so keying a `DELETE` on it risks collateral
  erasure. An operator can add it explicitly for a known-safe value.
- **Views need no change.** `identity_map` / `person_map` / `cross_site_value`
  derive live, so the base-table `DELETE` propagates to all three automatically.
- ⚠️ **`require_partition_filter = true`** forces a `received_at` predicate on
  every `DELETE`; omitting `@earliest` **errors** (fail-safe). Set the floor wide
  enough (e.g. `TIMESTAMP("2020-01-01")`) or the purge is **incomplete**.
- ⚠️ **Master purge is single-hop and window-bounded** (`person_map` D1 limit):
  no email/phone cross-anchor closure, and only UUIDs seen inside the queried
  window are resolved. Pick a wide window; this is not full person unification.
- ⚠️ **Pub/Sub re-materialization.** A `DELETE` does not touch the ingest buffer
  / DLQ (`message_retention_duration`, ~7d). In-flight messages for a
  just-purged subject can re-land within that window; re-run after it, or wait
  out retention, for a hard guarantee.

#### Opt-out (right to object)

The collector's `/optout` endpoint sets a durable `ti_optout` cookie and clears
the identity cookies; subsequent events land with `tracking_allowed = FALSE` and
no join keys.

## Source of truth & schema-change policy

- **Terraform is authoritative for `apply`.** The `schemas/*.json` files are read
  directly by the `google_bigquery_table` resources.
- The `warehouse/ddl/*.sql` files **document intent** and back a drift test.
  They must mirror the JSON schemas exactly (column name, type, mode).
- To change a schema: edit the JSON schema **and** the matching `.sql` in the
  same change, then run the parity check below. BigQuery only allows additive,
  compatible column changes in place; anything else needs a migration.

### Schema history

- **`schema_version = 10`** added `lead_value FLOAT64`, `listing JSON` and
  `vehicle JSON` (all NULLABLE) to `raw_pixel_events` — the commerce/intent field
  extension (FGP-33 / E13). The collector promotes three tenant-reported fields
  from `raw_payload` JSON to first-class columns via
  [`src/leadfields.ts`](../src/leadfields.ts): `lead_value` is the standardized
  numeric value/score (the `SUM`/`AVG` value-rollup input the `cross_site_value`
  note deferred; a number or numeric string coerced to a finite, non-negative
  float, else null), while `listing`/`vehicle` pass through as JSON objects like
  `raw_payload` (contract-agnostic — no subfield guessing). They describe the
  page/product, **not the person**, so like `bot_flag`/page context they are
  **commerce metadata, not consent-gated**: stamped even on a denied/opted-out
  hit. Extraction runs on the **already-redacted** body, so nested lead PII is
  still stripped and no raw PII re-enters a typed column; a VIN / listing id is
  product data, not identity PII, so it is stored (not hashed). Additive +
  NULLABLE, so backward-compatible: the Pub/Sub→BigQuery subscription
  (`use_table_schema = true`, `drop_unknown_fields = true`) leaves old rows
  `NULL`, and all three columns MUST be present in BOTH the schema JSON and the
  DDL or published values are silently dropped. The live table still needs the
  columns added (an in-place `ADD COLUMN` / re-apply). Wiring `lead_value` into
  `cross_site_value` / `rollup_cross_site_daily` is a **follow-up**; E13 only
  produces the columns.
- **`schema_version = 9`** added `bot_flag BOOL` and `bot_reason STRING` (both
  NULLABLE) to `raw_pixel_events` — the observe-only bot/abuse filter (D4). The
  collector stamps every event at ingest via [`src/botfilter.ts`](../src/botfilter.ts):
  `bot_flag` is a boolean and `bot_reason` a bounded categorical provenance token
  (`ua:crawler`/`ua:automation`/`ua:empty`/`fp:headless`) — **never** the raw
  User-Agent, so no unbounded/PII-ish string re-enters a typed column. It is
  **operational metadata, not consent-gated**: it is computed and stored even on
  a denied/opted-out hit (like `consent_reason`), never nulled. Classification is
  observe-only at ingest (never a drop/500 — heuristics are evadable); the only
  enforcement is at **read time** in `identity_map`, which now excludes rows where
  `bot_flag IS TRUE` (raw rows are retained, so the exclusion is reversible).
  Additive + NULLABLE, so backward-compatible: the Pub/Sub→BigQuery subscription
  (`use_table_schema = true`, `drop_unknown_fields = true`) leaves old rows `NULL`
  (treated as human via `bot_flag IS NOT TRUE`), and both columns MUST be present
  in BOTH the schema JSON and the DDL or published values are silently dropped.
  The live table still needs the columns added (an in-place `ADD COLUMN` /
  re-apply). An *optional* edge complement (Cloud Armor rate-limiting, gated
  behind `enable_cloud_armor`, default off) is provisioned in the IaC.
- **`schema_version = 8`** added `consent_reason STRING` (NULLABLE) to
  `raw_pixel_events` — audit-only provenance recording which precedence rung
  (`optout`/`gpc`/`dnt`/`payload`/`default`) decided consent (see
  [`src/consent.ts`](../src/consent.ts)). It closes the D2 gap where the decision's
  provenance was computed but discarded, so a DSAR can prove *why* tracking was
  denied. Stored as a free `STRING` (no CHECK/enum) so new rungs stay
  forward-compatible; it is **not** an enforcement gate (`tracking_allowed`
  remains the boolean the views read) and never widens collection. Additive +
  NULLABLE, so backward-compatible: the Pub/Sub→BigQuery subscription
  (`use_table_schema = true`, `drop_unknown_fields = true`) leaves old rows
  `NULL`, and the column MUST be present in BOTH the schema JSON and the DDL or
  published values are silently dropped. The live table still needs the column
  added (an in-place `ADD COLUMN` / re-apply).
- **`schema_version = 5`** added `tracking_allowed BOOL` and `consent_state
  STRING` (both NULLABLE) to `raw_pixel_events` — the consent gate (EPIC D). When
  `tracking_allowed = FALSE` the identity/PII/`device_fp` columns are null and the
  `identity_map` view excludes the row. Additive + NULLABLE, so the change is
  backward-compatible (the Pub/Sub→BigQuery subscription leaves old rows `NULL`,
  and the view treats `NULL` as allowed). The live table still needs the columns
  added (an in-place `ADD COLUMN` / re-apply), exactly like the v4 note below.
- **`schema_version = 4`** added `device_fp STRING` (NULLABLE) to
  `raw_pixel_events` — the peppered HMAC-SHA256 of the canonical browser
  device-fingerprint signals (see [`src/fingerprint.ts`](../src/fingerprint.ts)
  and [`client/README.md`](../client/README.md)). It is a **weak, fallback**
  join key for cookie-blocked browsers; first-party identity cookies remain the
  primary id, and a raw fingerprint string is **never** stored. Additive +
  NULLABLE, so the change is backward-compatible: the Pub/Sub→BigQuery
  subscription (`use_table_schema = true`, `drop_unknown_fields = true`) leaves
  old rows `NULL`. The live table still needs the column added (an in-place
  `ADD COLUMN` / re-apply).

## Plan / apply

Authentication uses Application Default Credentials (ADC) or Workload Identity
in CI — **no service-account keys live in this repo**.

Remote state is intentionally **not** committed. Configure a GCS backend at init
time (concurrent applies are unsafe until you do):

```bash
cd infra/terraform

# backend.hcl (operator-provided, not committed):
#   bucket = "your-tf-state-bucket"
#   prefix = "fgp/warehouse"
terraform init -backend-config=backend.hcl

cp terraform.tfvars.example terraform.tfvars   # then edit project_id, etc.
terraform plan
terraform apply
```

> `deletion_protection = true` and `delete_contents_on_destroy = false` are the
> defaults. `terraform destroy` will refuse to drop the tables/dataset until an
> operator overrides `deletion_protection` / `delete_contents_on_destroy` — this
> is intentional for a warehouse.

## Tests (offline — no GCP credentials required)

```bash
terraform -chdir=infra/terraform fmt -check -recursive
terraform -chdir=infra/terraform init -backend=false
terraform -chdir=infra/terraform validate
python3 scripts/validate_schemas.py        # JSON validity + DDL<->schema parity
```

An optional `terraform plan` against a sandbox project can be run only when
`project_id` and credentials are present; it is skipped in default CI.
