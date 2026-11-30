import { useDocumentTitle } from '../lib/useDocumentTitle';

/**
 * Static, hand-authored reference page documenting *how the graph works*:
 * the identity-resolution ladder, the device-fingerprint signal catalog, and
 * the pixel-id / confidence-tier reference. It renders constants and rules
 * that already live in the codebase — no API, auth, or `dashboard-api` call —
 * so it stays inside the "shell only, no data wiring yet" boundary of E4.
 *
 * SOURCE-OF-TRUTH: the tables below are *static copies* mirrored from the
 * collector + warehouse. The dashboard is a self-contained subpackage and must
 * NOT import from the collector's `src/`, so if any of these change the copies
 * here must be updated by hand (Methodology.test.tsx pins representative
 * values so an obvious drift is caught):
 *   - identity ladder .......... warehouse/ddl/identity_map.sql
 *                                warehouse/ddl/raw_pixel_events.sql
 *   - fingerprint catalog ...... src/fingerprint.ts (FP_COMPONENT_KEYS, FP_ADVANCED_KEYS)
 *   - per-signal entropy ....... src/scoring.ts (SIGNAL_WEIGHTS)
 *   - tier / gate constants .... src/scoring.ts (FP_RELINK_THRESHOLD, FULL_BITS,
 *                                IOS_CONFIDENCE_CEIL) + identity_map.sql
 */

type Tier = 'coarse' | 'advanced';

interface IdentityLayer {
  id: string;
  source: string;
  scope: string;
  priority: string;
}

interface FingerprintSignal {
  key: string;
  tier: Tier;
  /** Approximate entropy weight in bits (SIGNAL_WEIGHTS). */
  bits: number;
}

interface TierRef {
  term: string;
  value: string;
  meaning: string;
}

// Resolution ladder — priority order mirrors identity_map.sql's
// COALESCE(email_sha256, phone_sha256, ti_global, ti_uid, device_fp), with the
// session/session→device→cross-property columns from raw_pixel_events.sql.
const IDENTITY_LAYERS: IdentityLayer[] = [
  {
    id: 'email_sha256',
    source: 'Deterministic lead PII',
    scope: 'Cross-device person',
    priority: '1 — highest',
  },
  {
    id: 'phone_sha256',
    source: 'Deterministic lead PII',
    scope: 'Cross-device person',
    priority: '2',
  },
  {
    id: 'ti_global',
    source: 'ti_global cookie',
    scope: 'Cross-property / global',
    priority: '3',
  },
  {
    id: 'ti_uid',
    source: 'ti_uid cookie',
    scope: 'Durable per-browser',
    priority: '4',
  },
  {
    id: 'device_fp',
    source: 'Device fingerprint (HMAC)',
    scope: 'Cookieless fallback',
    priority: '5 — weak, gated',
  },
];

// Fingerprint catalog — keys from FP_COMPONENT_KEYS (coarse vs advanced tier via
// FP_ADVANCED_KEYS), weights from SIGNAL_WEIGHTS in src/scoring.ts.
const FINGERPRINT_SIGNALS: FingerprintSignal[] = [
  // coarse signals — individually weak
  { key: 'language', tier: 'coarse', bits: 1.5 },
  { key: 'languages', tier: 'coarse', bits: 2 },
  { key: 'platform', tier: 'coarse', bits: 2 },
  { key: 'timezone', tier: 'coarse', bits: 3 },
  { key: 'screenWidth', tier: 'coarse', bits: 2 },
  { key: 'screenHeight', tier: 'coarse', bits: 2 },
  { key: 'screenAvailWidth', tier: 'coarse', bits: 1 },
  { key: 'screenAvailHeight', tier: 'coarse', bits: 1 },
  { key: 'colorDepth', tier: 'coarse', bits: 0.5 },
  { key: 'pixelRatio', tier: 'coarse', bits: 1 },
  { key: 'hardwareConcurrency', tier: 'coarse', bits: 1.5 },
  { key: 'deviceMemory', tier: 'coarse', bits: 1 },
  { key: 'maxTouchPoints', tier: 'coarse', bits: 0.5 },
  { key: 'cookieEnabled', tier: 'coarse', bits: 0.2 },
  { key: 'vendor', tier: 'coarse', bits: 1 },
  { key: 'colorScheme', tier: 'coarse', bits: 0.5 },
  { key: 'reducedMotion', tier: 'coarse', bits: 0.3 },
  { key: 'screenOrientation', tier: 'coarse', bits: 0.5 },
  // advanced, high-entropy signals — the real discriminators (HMAC-only,
  // stripped from raw_payload)
  { key: 'canvas', tier: 'advanced', bits: 8 },
  { key: 'webglVendor', tier: 'advanced', bits: 3 },
  { key: 'webglRenderer', tier: 'advanced', bits: 5 },
  { key: 'audio', tier: 'advanced', bits: 5 },
  { key: 'fonts', tier: 'advanced', bits: 6 },
];

// Pixel-id / confidence-tier reference — the re-link gate constants from
// src/scoring.ts plus the read-time exclusions enforced in identity_map.sql.
const TIER_REFERENCE: TierRef[] = [
  {
    term: 'pixel_id',
    value: 'tenant / site',
    meaning:
      'Tenant pixel identifier and warehouse cluster column — scopes every event to a site/tenant.',
  },
  {
    term: 'FP_RELINK_THRESHOLD',
    value: '0.5',
    meaning:
      'Minimum device_fp confidence to be re-link eligible; below this the print never stitches identities.',
  },
  {
    term: 'FULL_BITS',
    value: '25',
    meaning:
      'Entropy bits at which the saturating confidence curve reaches 0.5 — one strong advanced signal is needed to clear the threshold.',
  },
  {
    term: 'IOS_CONFIDENCE_CEIL',
    value: '0.4',
    meaning:
      'Confidence ceiling when the Apple/Safari anti-fingerprinting guard fires — below the threshold by design, so guarded Apple prints never re-link.',
  },
  {
    term: 'tracking_allowed',
    value: 'consent gate',
    meaning:
      'Rows with tracking_allowed = FALSE are excluded from the identity graph at read time (NULL is treated as allowed).',
  },
  {
    term: 'bot_flag',
    value: 'bot exclusion',
    meaning:
      'Rows flagged bot_flag = TRUE at ingest are excluded at read time, so declared crawlers never stitch into the graph.',
  },
];

function TierTag({ tier }: { tier: Tier }) {
  return (
    <span className={`tag${tier === 'advanced' ? ' tag--advanced' : ''}`}>{tier}</span>
  );
}

export function Methodology() {
  useDocumentTitle('Methodology');

  return (
    <section className="page">
      <h1 className="page__title">Methodology</h1>
      <p className="page__desc">
        How the first-party graph resolves identity — the resolution ladder, the
        device-fingerprint signal catalog, and the pixel-id / confidence-tier
        reference. This page mirrors constants and rules that live in the
        collector and warehouse; it renders no live data.
      </p>

      <div className="panel-stack">
        <section className="panel" aria-labelledby="identity-layers">
          <h2 id="identity-layers">Identity layers</h2>
          <p>
            Each event carries several identifiers. The identity-resolution view
            picks a single canonical id per event by priority — most stable and
            highest-signal first, cookieless fallback last:
          </p>
          <table className="ref-table">
            <thead>
              <tr>
                <th scope="col">Identifier</th>
                <th scope="col">Source</th>
                <th scope="col">Scope</th>
                <th scope="col">Priority</th>
              </tr>
            </thead>
            <tbody>
              {IDENTITY_LAYERS.map((layer) => (
                <tr key={layer.id}>
                  <td>
                    <code>{layer.id}</code>
                  </td>
                  <td>{layer.source}</td>
                  <td>{layer.scope}</td>
                  <td>{layer.priority}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="page__note">
            Resolved id priority:{' '}
            <code>
              email_sha256 &gt; phone_sha256 &gt; ti_global &gt; ti_uid &gt;
              device_fp
            </code>
            . Sessions (<code>ti_sess</code>) scope activity but are not a
            resolution key; deterministic co-occurrence edges feed the downstream{' '}
            <code>master_person_id</code> in <code>person_map</code>.{' '}
            <strong>device_fp</strong> is a weak, gated, cookieless fallback —
            not a hard identifier — usable only when its derived confidence
            clears the re-link gate and the Apple/Safari guard did not fire.
          </p>
        </section>

        <section className="panel" aria-labelledby="fingerprint-catalog">
          <h2 id="fingerprint-catalog">Fingerprint catalog</h2>
          <p>
            The browser pixel gathers a bag of permission-free device signals in
            two tiers. Coarse signals are individually weak; the{' '}
            <TierTag tier="advanced" /> signals are the real discriminators.
            Advanced signals are <strong>HMAC-only</strong> — they contribute to
            the peppered <code>device_fp</code> but are stripped from{' '}
            <code>raw_payload</code> and never stored raw. Weights are an
            approximate entropy heuristic (in bits), not measured population
            entropy.
          </p>
          <table className="ref-table">
            <thead>
              <tr>
                <th scope="col">Signal</th>
                <th scope="col">Tier</th>
                <th scope="col">Entropy (bits)</th>
              </tr>
            </thead>
            <tbody>
              {FINGERPRINT_SIGNALS.map((signal) => (
                <tr key={signal.key}>
                  <td>
                    <code>{signal.key}</code>
                  </td>
                  <td>
                    <TierTag tier={signal.tier} />
                  </td>
                  <td>{signal.bits}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        <section className="panel" aria-labelledby="pixel-tier-reference">
          <h2 id="pixel-tier-reference">Pixel-id / tier reference</h2>
          <p>
            <code>pixel_id</code> identifies the tenant/site; the confidence
            &ldquo;tiers&rdquo; are the re-link gate constants plus the
            consent and bot read-time exclusions enforced by the identity graph.
          </p>
          <dl className="ref-dl">
            {TIER_REFERENCE.map((ref) => (
              <div className="ref-dl__row" key={ref.term}>
                <dt>
                  <code>{ref.term}</code>
                  <span className="ref-dl__value">{ref.value}</span>
                </dt>
                <dd>{ref.meaning}</dd>
              </div>
            ))}
          </dl>
        </section>
      </div>
    </section>
  );
}
