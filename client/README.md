# FGP browser pixel (`client/`)

The embeddable tracking tag — the client half of the collector. It fires events
into the [`/e` collector](../README.md#collector-service-src) and gathers a
permission-free **device-fingerprint** signal bag that the server turns into the
keyed, non-reversible `device_fp` column.

```
client/
  src/pixel.ts        # the embeddable tag (config, queue, transport ladder)
  src/fingerprint.ts  # permission-free device-signal collector (injected env)
  dist/pixel.js       # built bundle (git-ignored; produced by `npm run build:client`)
```

## Embed snippet

Paste this once, high in the `<head>`. The async loader defines `window.fgp`
immediately so `fgp('track', …)` calls made **before** the script loads are
buffered and replayed on load:

```html
<script>
  window.fgp = window.fgp || function () {
    (window.fgp.q = window.fgp.q || []).push(arguments);
  };
</script>
<script
  async
  src="https://YOUR-GATEWAY-HOST/pixel.js"
  data-pixel-id="px_123"
  data-account-id="acct_9"></script>
```

An automatic `pageview` fires on load. Track custom events anywhere:

```html
<script>
  fgp('track', 'signup', { plan: 'pro' });
  fgp('pageview');            // manual re-fire (e.g. SPA route change)
  fgp('consent', 'denied');   // set consent state for subsequent events
</script>
```

## Cheap page signals

Every payload carries a small, **permission-free** bag of page context gathered
with zero prompts (it is page metadata, not device fingerprinting, so it flows
regardless of consent):

| Field             | Source                  | Server use                                            |
|-------------------|-------------------------|-------------------------------------------------------|
| `page_url`        | `location.href`         | Sanitized + used to reconstruct `prev_page_url`.      |
| `referrer`        | `document.referrer`     | Sanitized (scheme-allowlisted, credential-stripped) — first-hit `prev_page_url` fallback. |
| `title`           | `document.title`        | Page context.                                         |
| `viewport_width`  | `window.innerWidth`     | Page context.                                         |
| `viewport_height` | `window.innerHeight`    | Page context.                                         |

Empty signals are omitted. A tenant may **override `page_url`** for SPA route
changes by passing it in `props` (`fgp('pageview', { page_url: '/route' })`);
the reserved `fp` / `consent` / `event_id` fields can never be overridden.
Without these signals the server's `prev_page_url` enrichment is always empty,
so real pixel traffic now supplies them.

## Commerce / lead fields

Any event may carry three **reserved commerce/intent keys** that the collector
promotes to first-class `raw_pixel_events` columns (FGP-33). There is **no new
verb** — the generic `track(name, props)` carries them; just include them in the
`props`:

```js
fgp('track', 'lead', {
  lead_value: 5000,                                  // number → FLOAT64 column
  listing: { id: 'L1', price: 42999, url: '…' },     // object → JSON column
  vehicle: { make: 'Acme', model: 'X', year: 2024 }, // object → JSON column
});
```

| Field        | Type     | Column      | Notes                                                                 |
|--------------|----------|-------------|-----------------------------------------------------------------------|
| `lead_value` | number   | `FLOAT64`   | Standardized numeric value/score of the event. Non-finite / negative / non-numeric coerces to null server-side. |
| `listing`    | object   | `JSON`      | Structured listing (id/price/url/…), passed through like `raw_payload`. Non-object → null. |
| `vehicle`    | object   | `JSON`      | Structured vehicle attributes (make/model/year/vin/…), passed through like `raw_payload`. Non-object → null. |

These describe the **page/product** the visitor saw, not the person, so — like
`event_name` and the cheap page context — they are **not consent-gated** and land
even on a denied/opted-out hit. Extraction runs on the **already-redacted** body,
so any lead PII nested inside `listing`/`vehicle` is still stripped by the
PII-redaction pass before the object is stored.

On the `sendBeacon` / `fetch` POST rungs the full objects ride in the JSON body.
On the `<img>` GET fallback the object-valued fields are **bracket-encoded**
(`listing[id]=…&vehicle[make]=…`) so the server's `qs` parser rebuilds them, and
`lead_value` rides as a scalar param; the usual `GET_URL_MAX` cap still governs,
so a very large object silently truncates on the GET rung (POST carries it fully).

> **Value is a proxy, not revenue.** `lead_value` is tenant-reported and
> count/score-adjacent, not verified currency — there is intentionally no
> currency field. A VIN or listing id is product/vehicle data, not identity PII,
> so it is stored (not hashed); nested URLs inside `listing`/`vehicle` are not
> sanitized (only top-level URL fields are), identical to today's `raw_payload`.

## Event id (idempotency)

Each event is stamped with a client-minted **UUID v4 `event_id`** (via
`crypto.randomUUID`). Because the credentialed transport ladder can
double-deliver (a `sendBeacon` and an `<img>` GET both firing on unload), the
stable `event_id` lets the collector dedupe the copies to one row (see
`resolveEventId`). On engines without `crypto.randomUUID` the field is omitted
and the server mints its own id (status quo). It rides the POST body and, on the
GET fallback, as a top-level param prioritized ahead of the (potentially long)
page URLs so it always survives the URL-length cap.

## Consent

The pixel surfaces the browser privacy signals and an explicit tenant-set state
into each event payload; the **collector** makes the final decision and gates
identity cookies, PII hashing and `device_fp` on it.

- **Passive signals.** Every payload carries a `consent` object built from
  `navigator.globalPrivacyControl` (`gpc`) and `navigator.doNotTrack` (`dnt`).
  These also ride as the `Sec-GPC` / `DNT` request headers, which the collector
  reads first; the payload copy is a fallback if a proxy strips the headers.
- **Explicit state.** `fgp('consent', 'granted' | 'denied')` sets an explicit
  state applied to all subsequent events (values other than `granted`/`denied`
  are ignored). Call it once your CMP resolves.
- **Client-side gate (defense-in-depth).** On a *positive* objection — an
  explicit `denied` state, `Sec-GPC`, or `DNT: 1` — the pixel does **not gather
  or send** the device fingerprint at all: the coarse pass is skipped, the
  idle-deferred advanced collectors never execute (the idle callback re-checks
  consent at fire time), and `fp` ships empty. The event, the `consent` object, and the
  cheap page context still flow so the pageview counts and the server applies
  its authoritative decision. An **absent** signal still sends `fp` so the
  server default policy (`FGP_DEFAULT_CONSENT`) governs — the client never
  over-gates. This makes "`device_fp` emitted only when consent granted" true at
  the edge, not just server-side.
- **Server precedence.** The collector resolves consent as `ti_optout` cookie →
  `Sec-GPC: 1` → `DNT: 1` → explicit payload `consent` → configured default
  (`FGP_DEFAULT_CONSENT`, honoring GPC/DNT is toggled by `FGP_HONOR_DNT_GPC`).
  When denied it mints no identity cookie and nulls the join-key columns while
  still redacting raw PII — see [`src/consent.ts`](../src/consent.ts). Which rung
  decided the outcome is persisted as `consent_reason`
  (`optout`/`gpc`/`dnt`/`payload`/`default`) for DSAR/audit — it is provenance
  only and never widens collection.

## Opt-out

`GET|POST /optout` on the collector sets a durable `ti_optout` cookie and clears
the identity cookies (`ti_uid`/`ti_global`/`ti_sess`). Afterwards every event is
accepted (the host page never breaks) but lands with `tracking_allowed = false`
and no identity/PII/`device_fp` join keys. This is the ePrivacy right-to-object
control the earlier design delegated to tenants.

```html
<a href="https://YOUR-GATEWAY-HOST/optout">Do not track me</a>
```

## `data-*` configuration

| Attribute          | Required | Default                         | Meaning                                             |
|--------------------|----------|---------------------------------|-----------------------------------------------------|
| `data-pixel-id`    | yes      | `null`                          | Tenant pixel identifier (`pixel_id`).               |
| `data-account-id`  | no       | `null`                          | Tenant account identifier (`account_id`).           |
| `data-endpoint`    | no       | `<script origin>/e`             | Absolute collector URL. Defaults to the host that served the tag. |
| `data-fp-advanced` | no       | *absent* → **off**              | Opt in to the high-entropy, idle-deferred advanced signals (`canvas` / `webglVendor` / `webglRenderer` / `audio` / `fonts`). Present (and not `"false"`) → on. |

## Transport ladder

Each event is sent down a **credentialed** ladder so the first-party identity
cookies (`SameSite=None; Secure`) always flow. The first rung that accepts the
event wins:

1. **`navigator.sendBeacon`** — a JSON `Blob`; survives page unload.
2. **`fetch`** — `{ method: 'POST', credentials: 'include', keepalive: true }`.
3. **`<img>` GET beacon** — last resort (`/e?…`). Drops the advanced signals
   (the list is derived from the catalog's advanced tier, so a newly-added
   advanced signal is dropped automatically) and caps the URL length; `fp` rides
   as `fp[key]=value`.

## Device fingerprint

The pixel **only gathers** signals; the canonical id is computed **server-side**
with a secret pepper (HMAC-SHA256), so the browser never holds the join key and
the warehouse never stores a raw fingerprint string — only the peppered
`device_fp`. See [`src/fingerprint.ts`](../src/fingerprint.ts) for the server
side and [`warehouse/README.md`](../warehouse/README.md) for the column.

### Signal catalog & tiers

Signals live in a declarative **DIY catalog** (`FINGERPRINT_CATALOG` in
[`fingerprint.ts`](src/fingerprint.ts)) — one entry per signal, each carrying a
`tier` and a strictly-guarded `read` (try/catch → omitted). It is dependency-free
(no FingerprintJS-style library) and the **single source of collection truth** on
the client; the server's `FP_COMPONENT_KEYS` / `FP_ADVANCED_KEYS` remain the
authoritative whitelist, and the client keys stay a subset of it. Two tiers:

- **`coarse`** — cheap, low-entropy, synchronous, safe on the hot path:
  `language(s)`, `platform`, `timezone`, screen geometry
  (`width/height/avail/colorDepth`), `pixelRatio`, `hardwareConcurrency`,
  `deviceMemory`, `maxTouchPoints`, `cookieEnabled`, `vendor`, `colorScheme`,
  `reducedMotion`, `screenOrientation`.
- **`advanced`** — expensive / high-entropy and the most fragile & privacy
  sensitive: `canvas`, `webglVendor`, `webglRenderer`, `audio`
  (OfflineAudioContext characteristics), `fonts` (measured-width probe). They are
  **off by default** (`data-fp-advanced`), the first to be defeated by
  Safari/Firefox anti-fingerprinting (each fails closed to omitted), and are
  hints — not identity.

### Idle-deferral (first event is coarse-only)

The advanced signals are **idle-deferred** off the critical path so the initial
auto `pageview` fires immediately carrying only the coarse bag. After load the
pixel schedules a one-shot pass via `requestIdleCallback` (`setTimeout(…, 0)`
fallback); once it resolves, the advanced bag is **memoized** and merged into
every *subsequent* event's `fp` — no extra events are emitted. The idle callback
**re-checks consent at fire time** (defense-in-depth), so a late `denied` / GPC /
DNT resolved by a CMP after scheduling still suppresses the expensive collectors
(they never touch the DOM).

Because `device_fp` is an order-independent HMAC over the *present* component
set, the initial coarse-only event yields a **different** `device_fp` than the
advanced-enriched events. That is expected and consistent with `device_fp` being
a documented **weak / fallback** key.

> **Consent gates the fingerprint.** Device fingerprinting has GDPR / ePrivacy
> exposure, so `device_fp` is emitted **only when consent is granted** (see
> [Consent](#consent) above) — a denied/opted-out event stores no `device_fp`.
> Even when emitted it is a **weak, fallback** join key for cookie-blocked
> browsers: signals drift as browsers upgrade and monitors move, so treat it as a
> hint, not a hard identity. First-party identity cookies remain the primary id.

## Build

No bundler is required to run the tests (the modules are node-testable via
dependency injection — see [`test/pixel.test.ts`](../test/pixel.test.ts) and
[`test/fingerprint.client.test.ts`](../test/fingerprint.client.test.ts)). To
produce the minified, dependency-free IIFE bundle served to browsers:

```bash
npm run build:client   # esbuild → client/dist/pixel.js (git-ignored)
```
