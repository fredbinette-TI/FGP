# FGP Dashboard (`dashboard/`)

A **Vite + React + TypeScript** single-page app — the dark-themed frontend that
will render the FGP warehouse aggregates served by the [`dashboard-api/`](../dashboard-api/).

**FGP-23 / E3** landed the **shell**: a dark-themed layout, a router, and eight
route stubs. **FGP-26 / E6** wires the **first data page** — Cross-site value —
to the [`dashboard-api/`](../dashboard-api/): a reusable, dependency-free
client + `useApi` hook + inline-SVG charts drive one page against four FGP-25
cross-site endpoints. The other pages remain data-less stubs (later epics), and
there is still **no auth** (a flagged follow-up). Like `dashboard-api/`, it is a
**self-contained subpackage** with its own `package.json`, `tsconfig`, and tests
so it never disturbs the collector's root build/deploy.

### Data layer (E6)

- `src/lib/api.ts` — typed `fetch` client, one function per endpoint; throws a
  typed `ApiError` (carrying HTTP `status`) on any failure.
- `src/lib/useApi.ts` — a small `useAsync` hook (`{data, error, loading, reload}`)
  with `AbortController` cleanup so stale/unmounted responses are dropped. No
  react-query / new runtime dependency.
- `src/components/` — `WindowControls` (shared `since`/`until` + presets),
  `AsyncSection` (loading/error+retry/empty), `StatTiles`, and inline-SVG
  `charts/TrendChart` + `charts/BarList` (no charting library).

> **Value is a count-based proxy, not revenue.** The warehouse has no monetary
> column (`warehouse/ddl/cross_site_value.sql`); the page labels event / reach
> **counts** as a proxy with a caveat and never fabricates dollars. "Confidence"
> is likewise a qualitative framing (reach distribution + the `device_fp`
> re-link gate and single-hop resolution limit), not an invented score.

## Layout

```
dashboard/
  index.html            # #root mount + <meta name="color-scheme">
  vite.config.ts        # react plugin + vitest (jsdom) block; base via VITE_BASE
  src/
    main.tsx            # StrictMode + <App/>, imports theme.css
    App.tsx             # <ThemeProvider> + <BrowserRouter> + <AppRoutes/>
    routes.tsx          # SINGLE SOURCE OF TRUTH for the route table
    theme/              # theme.css (dark palette tokens) + ThemeProvider.tsx
    components/         # AppShell (sidebar + top bar + <Outlet/>), PageScaffold
    pages/              # eight data-less stub pages
    test/setup.ts       # jest-dom matchers + RTL cleanup
```

## Routes

The route table in [`src/routes.tsx`](src/routes.tsx) drives the sidebar nav, the
`<Route>` tree, and the tests, so nav and router can never drift.

| Path | Label | Purpose (future data source) |
| --- | --- | --- |
| `/` | Overview | KPI tiles: resolved identities, cross-site persons, sites, events |
| `/realtime` | Realtime activity | `/api/realtime/pulse` + `/api/realtime/feed` + `/api/cross-site/co-visitation` (polled) |
| `/identities` | Identity resolution | `/api/identities/summary` |
| `/cross-site` | Cross-site value | `/api/cross-site/summary` |
| `/sites` | Sites / tenants | `pixel_id` / `account_id` breakdown |
| `/leads` | Leads | `/api/leads/summary` + `/api/leads/by-site` (event-gated) |
| `/pixel-health` | Pixel health | `/api/pixel-health/summary` + `/api/pixel-health/silent-domains` |
| `/consent` | Consent & privacy | `tracking_allowed` / `consent_state` / `consent_reason` |
| `/data-quality` | Data quality | dead-letter / bot-flag health |
| `/settings` | Settings | read-window defaults, API base, theme toggle |
| `*` | Not found | 404 fallback (not shown in the sidebar) |

### Realtime activity (E10)

The **Realtime activity** page (`src/pages/Realtime.tsx`) is a "now" view of
cross-site pixel activity. There is **no streaming / SSE / websocket** surface —
the API is read-only, window-bounded, and aggregate-only — so "realtime" here
means **polling a short trailing window** on a fixed interval: the same
`fetch` → `useApi` → `AsyncSection` path as every other page, re-run on a timer
(`useApi`'s new `refreshMs` / `keepPreviousData` options).

- **Counters** — `/api/realtime/pulse`: events, active sites, persons, and
  cross-site persons as one aggregated row.
- **Live feed** — `/api/realtime/feed`: an **aggregate activity ticker**
  (minute-bucketed counts by pixel + event, newest first), **not** a per-person
  event stream.
- **Cross-site moments** — reuses `/api/cross-site/co-visitation` over the same
  short window (site pairs sharing a resolved person "right now").

Both realtime endpoints read the `cross_site_value` **view live** (never the
day-grained rollup, which drops the current partial day). The trailing window is
in **minutes** (5m / 15m / 60m presets), and a **Live/Paused** toggle plus an
**auto-pause when the browser tab is hidden** stop the polling.

> **Cost note.** Every poll is a fresh BigQuery scan, so the cadence is a
> deliberately conservative fixed interval (~12s) and the window is kept to
> minutes (a tiny partition scan). Do **not** poll faster; the server's global
> `maximumBytesBilled` cap still kills any runaway job. Like the rest of the
> dashboard, every figure is a **count-based value proxy, not revenue**.

### Cross-linking + shareable value report (E11)

The **Cross-site value** page is "the value report", and the shared read window
(plus the conversion `event`) is **URL-addressable**, so every data view is a
shareable/bookmarkable deep link.

- **`src/lib/useWindowParams.ts`** — a hook over `useSearchParams` exposing
  `{ window, setWindow, event, setEvent }` synced to `?since=&until=&event=`. It
  falls back to a stable trailing-30d `defaultWindow()` when params are absent
  (unwritten, so a bare URL stays clean and now-anchored) and writes only on
  commit with `{ replace: true }` via a *functional* `URLSearchParams` update, so
  it never clobbers a co-existing key (e.g. Person Explorer's `?tab=`). A **shared**
  URL pins absolute `since/until`, so a recipient sees the same data. `Sites`,
  `PersonExplorer`, and `Leads` adopt it too, so incoming cross-links honour the
  window (and event).
- **`src/lib/export.ts`** — dependency-free export helpers: `toCsv` (RFC-4180
  quoting + a formula-injection guard for cells starting `= + - @`), `downloadCsv`
  (`Blob` → object URL → anchor click), `buildShareUrl` / `copyShareLink`
  (`navigator.clipboard`), and `printReport` (`window.print`). Every browser-only
  API is **feature-detected** so the helpers no-op under jsdom.
- **`src/components/ReportActions.tsx`** — the report action bar (**Copy link** ·
  **Download CSV** · **Print / Save as PDF**) plus a reusable `CsvButton` used per
  section. Kept generic like `DataTable`/`Tabs`/`StatTiles`.

> **No CSV/PDF libraries.** The subpackage stays dependency-free (only `react`,
> `react-dom`, `react-router-dom`): **CSV** is a client-side `Blob` download and
> **PDF** is the browser's own **Print / Save as PDF** driven by `window.print()`
> plus a `@media print` report stylesheet (forces a light, high-contrast surface
> so the PDF is legible, hides the app chrome + controls, and reveals a
> self-describing report header). The **count-based-proxy, not-revenue** caveat
> travels with the report header and CSVs; no `$` column is ever emitted.

## Theme

Dark by default. The palette lives in [`src/theme/theme.css`](src/theme/theme.css)
as CSS custom properties under `:root[data-theme="dark"]`, tuned for WCAG-AA text
contrast; a light token set is kept for a later toggle. `ThemeProvider` reflects
the active theme onto `<html data-theme>` and exposes a `toggleTheme()`. No
CSS-in-JS runtime dependency — plain CSS keeps the bundle lean.

## Configuration

| Var | Meaning |
| --- | --- |
| `VITE_BASE` | Build-time base path for later sub-path static hosting (defaults to `/`). |
| `VITE_API_BASE_URL` | Dashboard API base for the client (`src/lib/api.ts`). **Unset ⇒ same-origin** (`/api/...`), the production default. |
| `VITE_API_PROXY` | Dev-server-only target for the `/api` proxy (`vite.config.ts`), so local dev stays same-origin and avoids the API's cross-origin denial. Defaults to `http://localhost:8080`. |

## Build & test (offline; no GCP / network beyond install)

```bash
npm ci            # or: npm install
npm run build     # tsc -b && vite build
npm test          # vitest (jsdom + @testing-library/react)
```

The root package fans these in (`npm run build` / `npm test` at the repo root
also build/test this subpackage), so the existing `ci.yml` gates the frontend
with no workflow edit.

## Deploy status

**CD path exists (FGP-32 / E12).** The SPA now ships as a self-contained image
and is hosted on Cloud Run behind a shared same-origin front door:

- **`Dockerfile` + `nginx.conf`** — a multi-stage build from the `dashboard/`
  context (mirrors `dashboard-api/`): `npm ci && npm run build` (Vite) → static
  `dist/` served by nginx with an **SPA history fallback**
  (`try_files $uri /index.html`), binding Cloud Run's `$PORT`. Built with
  `VITE_BASE=/` and `VITE_API_BASE_URL` **unset** (same-origin `/api/...`).
- **IaC** (`infra/terraform/dashboard.tf`, gated on `enable_dashboard`) — the SPA
  Cloud Run service + a dedicated static-only runtime SA (**no BigQuery grants**)
  + **one shared external HTTPS Application LB** whose URL-map path matcher routes
  `/api/*` → the Dashboard API backend and everything else → this SPA. That is
  what makes `/api/...` same-origin (no CORS). Both Cloud Run services set
  ingress to internal+LB-only, so the LB is the sole entry point.
- **Auth** (`infra/terraform/iap.tf`, gated on `enable_iap`) — optional
  **Identity-Aware Proxy** on the LB backends puts one Google sign-in in front of
  both the SPA and the API. IAP requires HTTPS, so `enable_iap` requires
  `dashboard_domain`. Without IAP the LB is an open front door.
- **Deploy** — `deploy.yml` builds this image (guarded on the Dockerfile existing)
  and passes `TF_VAR_dashboard_image` + the enable flags; `enable_iap` is gated on
  the IAP repo vars/secrets being present and degrades to LB-without-IAP otherwise.

> Everything is **default-OFF** (`enable_dashboard = false`), so a default apply
> provisions nothing here and stays unbilled — matching the `enable_gateway` /
> `enable_dashboard_api` convention.
