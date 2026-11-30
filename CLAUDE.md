# Agent guide

This repository is a **first-class Ghost participant**: it runs the
Architecture -> Coding -> QA pipeline via the workflows in `.github/workflows/`.

## Ghost workflows (scaffolded)

- `ghost-arch.yml` — Architecture agent (`@ghost`, read-only plan).
- `claude.yml` — Coding agent (`@ghost-code`, implements + opens a PR).
- `ghost-qa.yml` — QA agent (`@ghost-qa`, read-only review).
- `auto-pr.yml` — opens a PR for pushed `claude/**` branches.
- `automerge.yml` — auto-merges bot PRs once CI is green.

## Required operator step

The pipeline is INERT until an operator adds the repo Actions secrets
`ANTHROPIC_API_KEY` and `GH_PAT`. Scaffolding the workflow files is necessary but
NOT sufficient — the secrets cannot be pushed as files.

## Build & test

All checks below are offline and require no GCP credentials. Agents must leave
them green before committing.

```bash
# Terraform formatting + static validation of the warehouse IaC
terraform -chdir=infra/terraform fmt -check -recursive
terraform -chdir=infra/terraform init -backend=false
terraform -chdir=infra/terraform validate

# Schema JSON validity + DDL <-> schema parity (drift check)
python3 scripts/validate_schemas.py

# Snowflake port (AWS migration): syntax check + BigQuery-vs-Snowflake view
# equivalence on a sample. Needs `pip install sqlglot duckdb`.
python3 scripts/validate_snowflake_sql.py
python3 scripts/compare_snowflake_views.py

# Root build/test — these ALSO fan out into the dashboard-api subpackage
# (root postbuild/posttest run `npm --prefix dashboard-api ...`), so a failing
# dashboard test fails the root gate. Both need `npm install` (network) first.
npm run build
npm test
```

## Services

- **Collector** (`src/`, root `package.json`, root `Dockerfile`) — the pixel
  gateway; `deploy.yml` builds/deploys this image + Cloud Run service (and, since
  FGP-32/E12, also the dashboard-api + dashboard SPA images when those Dockerfiles
  exist).
- **Dashboard API** (`dashboard-api/`) — a read-only BigQuery Cloud Run service
  (FGP-21), a **self-contained subpackage** gated OFF in IaC by default
  (`enable_dashboard_api = false`). FGP-32/E12 wired its **CD path** (`deploy.yml`
  builds the image) and an optional **front door**: enabling the dashboard SPA
  (`enable_dashboard`) fronts it behind the shared LB at same-origin `/api/*` with
  ingress locked to internal+LB-only (optionally IAP-protected). The root
  build/test fan into it so it is a real CI gate.
- **Dashboard** (`dashboard/`) — a Vite + React + TypeScript SPA (FGP-23 shell;
  FGP-26/E6 wires the **first data page**; FGP-30/E10 adds the **Realtime
  activity** page — counters + an aggregate feed + cross-site moments, driven by
  **polling** a minutes-scale trailing window via `useApi`'s `refreshMs` /
  `keepPreviousData`, against two new `dashboard-api` `/api/realtime/*` endpoints
  over the `cross_site_value` view plus the existing co-visitation endpoint;
  aggregate-only, auto-paused on a hidden tab; FGP-31/E11 makes the shared read
  window **URL-addressable** (`useWindowParams` → `?since=&until=&event=`, so every
  view is a shareable deep link) and turns the **Cross-site value** page into a
  **shareable value report**: **Copy link** + per-section **CSV** (client-side
  `Blob`, RFC-4180 + a formula-injection guard) + **Print / Save as PDF** (browser
  `window.print()` + a `@media print` stylesheet — **no CSV/PDF libs**, the
  subpackage stays dependency-free), plus contextual cross-links that carry the
  window between pages). The **Cross-site value** page calls
  the four FGP-25 `dashboard-api` cross-site endpoints through a reusable,
  dependency-free client (`src/lib/api.ts` + `useApi` hook) with inline-SVG
  charts; the other pages remain data-less stubs. FGP-32/E12 adds the **CD path +
  front door**: a `dashboard/Dockerfile` (+ `nginx.conf`, Vite build → nginx with
  an SPA history fallback on `$PORT`), an `infra/terraform/dashboard.tf` SPA Cloud
  Run service fronted — with the Dashboard API — by **one shared external HTTPS LB**
  (url-map path matcher: `/api/*` → API, `/*` → SPA) for **same-origin** `/api`
  with no CORS, and optional **IAP** (`infra/terraform/iap.tf`) putting one Google
  sign-in in front of both (all gated on new `enable_dashboard`/`enable_iap`,
  default-OFF); `deploy.yml` builds the SPA + API images and flips the toggles. A
  Vite dev proxy (`/api` → `VITE_API_PROXY`) keeps dev same-origin. **"Value" is a
  count-based proxy, not revenue** — the
  warehouse has no monetary column (`warehouse/ddl/cross_site_value.sql`). A
  **self-contained subpackage** like `dashboard-api`; the root build/test fan
  into it (`npm --prefix dashboard build|test`) so it is a real CI gate.

An optional `terraform plan` against a sandbox project runs only when
`project_id` and credentials are present; it is skipped in default CI.

See [`warehouse/README.md`](warehouse/README.md) for the warehouse layout,
plan/apply flow, and schema-change policy.
