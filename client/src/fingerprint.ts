/**
 * Browser device-fingerprint collector — the client half of EPIC C.
 *
 * Gathers **stable, permission-free** device signals and returns them as a plain
 * component bag. It deliberately does NOT hash: the canonical, keyed id
 * (`device_fp`) is computed **server-side** with the secret pepper (see
 * `src/fingerprint.ts`), so the browser never holds the join key and a raw
 * fingerprint string is never persisted client-side.
 *
 * Everything is read from an **injected environment** (`navigator`, `screen`,
 * `Intl`, `window`, `document`) so the module is unit-testable in node with
 * fakes — no jsdom, matching the server's pure-core idiom.
 *
 * Signals live in a declarative **DIY catalog** ({@link FINGERPRINT_CATALOG}):
 * each entry carries a `tier` and a guarded `read`. Two tiers exist:
 *   - **coarse** — cheap, low-entropy, synchronous (language, screen, timezone,
 *     cookie/vendor, media preferences, …). Safe on the hot path.
 *   - **advanced** — expensive / high-entropy and the most fragile & privacy
 *     sensitive (canvas, webgl vendor/renderer, audio, fonts). These are OPT-IN
 *     and meant to run **at idle** off the critical path (see `pixel.ts`).
 *
 * Every `read` is strictly guarded (try/catch → `undefined`) and the signal is
 * simply omitted when the API is missing or throws — advanced signals defeated
 * by Safari/Firefox anti-fingerprinting fail closed to omitted. They are hints,
 * not identity.
 */

/** The two collection tiers. Coarse rides the hot path; advanced is idle-deferred. */
export type SignalTier = "coarse" | "advanced";

/** The subset of browser globals the collector reads. All optional so a partial
 *  or fake environment (tests, locked-down browsers) degrades gracefully. */
export interface FingerprintEnv {
  navigator?: {
    language?: string;
    languages?: readonly string[];
    platform?: string;
    hardwareConcurrency?: number;
    deviceMemory?: number;
    maxTouchPoints?: number;
    /** `navigator.cookieEnabled`. */
    cookieEnabled?: boolean;
    /** `navigator.vendor` (browser-engine hint, e.g. "Google Inc."). */
    vendor?: string;
  };
  screen?: {
    width?: number;
    height?: number;
    availWidth?: number;
    availHeight?: number;
    colorDepth?: number;
    /** `screen.orientation` — only `.type` is read (e.g. "landscape-primary"). */
    orientation?: { type?: string };
  };
  window?: {
    devicePixelRatio?: number;
    /** `window.matchMedia` — guarded, used for CSS media-preference signals. */
    matchMedia?: (query: string) => { matches?: boolean };
    /** OfflineAudioContext constructor (standard + webkit) for the audio signal. */
    OfflineAudioContext?: unknown;
    webkitOfflineAudioContext?: unknown;
  };
  Intl?: {
    DateTimeFormat?: () => { resolvedOptions: () => { timeZone?: string } };
  };
  /** Injected DOM used only for opt-in advanced signals. */
  document?: {
    createElement: (tag: string) => unknown;
  };
}

/** The component bag sent to the server under the `fp` key. All keys optional —
 *  absent signals are simply omitted (the server whitelists + ignores extras). */
export interface FingerprintComponents {
  // --- coarse ---
  language?: string;
  languages?: string;
  platform?: string;
  timezone?: string;
  screenWidth?: number;
  screenHeight?: number;
  screenAvailWidth?: number;
  screenAvailHeight?: number;
  colorDepth?: number;
  pixelRatio?: number;
  hardwareConcurrency?: number;
  deviceMemory?: number;
  maxTouchPoints?: number;
  cookieEnabled?: boolean;
  vendor?: string;
  colorScheme?: string;
  reducedMotion?: boolean;
  screenOrientation?: string;
  // --- advanced (idle-deferred) ---
  canvas?: string;
  webglVendor?: string;
  webglRenderer?: string;
  audio?: string;
  fonts?: string;
}

export interface CollectOptions {
  /** Gather the opt-in high-entropy advanced signals. Default false. */
  advanced?: boolean;
}

/** Assign `value` to `out[key]` only when it is a usable (non-empty) signal.
 *  Booleans pass straight through; empty strings and non-finite numbers drop. */
function put(
  out: FingerprintComponents,
  key: keyof FingerprintComponents,
  value: unknown,
): void {
  if (value === undefined || value === null) return;
  if (typeof value === "string" && value.length === 0) return;
  if (typeof value === "number" && !Number.isFinite(value)) return;
  (out as Record<string, unknown>)[key] = value;
}

/** Resolve the IANA timezone via Intl, guarded (older/locked-down engines). */
function readTimezone(env: FingerprintEnv): string | undefined {
  try {
    return env.Intl?.DateTimeFormat?.().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

/** Join `navigator.languages` deterministically (client-ordered), or undefined. */
function readLanguages(env: FingerprintEnv): string | undefined {
  const langs = env.navigator?.languages;
  return Array.isArray(langs) && langs.length > 0 ? langs.join(",") : undefined;
}

/** Match a CSS media query via guarded `matchMedia`; undefined if unavailable. */
function matchMedia(env: FingerprintEnv, query: string): boolean | undefined {
  const mm = env.window?.matchMedia;
  if (typeof mm !== "function") return undefined;
  const result = mm(query);
  return result?.matches === true;
}

/** Resolved `prefers-color-scheme` ("dark"/"light"), guarded; omitted otherwise. */
function readColorScheme(env: FingerprintEnv): string | undefined {
  try {
    if (matchMedia(env, "(prefers-color-scheme: dark)")) return "dark";
    if (matchMedia(env, "(prefers-color-scheme: light)")) return "light";
    return undefined;
  } catch {
    return undefined;
  }
}

/** Resolved `prefers-reduced-motion: reduce`, guarded; omitted when unavailable. */
function readReducedMotion(env: FingerprintEnv): boolean | undefined {
  try {
    return matchMedia(env, "(prefers-reduced-motion: reduce)");
  } catch {
    return undefined;
  }
}

/** Opt-in canvas fingerprint: render a fixed string and return the data URL.
 *  Returns undefined whenever the API is missing or throws (tainted/blocked). */
function readCanvas(doc: FingerprintEnv["document"]): string | undefined {
  if (!doc) return undefined;
  try {
    const canvas = doc.createElement("canvas") as {
      getContext?: (t: string) => unknown;
      toDataURL?: () => string;
    };
    const ctx = canvas.getContext?.("2d") as
      | {
          textBaseline?: string;
          font?: string;
          fillText?: (t: string, x: number, y: number) => void;
        }
      | null
      | undefined;
    if (!ctx || typeof ctx.fillText !== "function") return undefined;
    ctx.textBaseline = "top";
    ctx.font = "14px 'Arial'";
    ctx.fillText("fgp-fingerprint-\u{1F310}", 2, 2);
    return typeof canvas.toDataURL === "function" ? canvas.toDataURL() : undefined;
  } catch {
    return undefined;
  }
}

/** Read an unmasked WebGL debug-renderer-info string (vendor or renderer),
 *  guarded like {@link readCanvas}. `param` names the extension constant. */
function readWebglParam(
  doc: FingerprintEnv["document"],
  param: "UNMASKED_VENDOR_WEBGL" | "UNMASKED_RENDERER_WEBGL",
): string | undefined {
  if (!doc) return undefined;
  try {
    const canvas = doc.createElement("canvas") as {
      getContext?: (t: string) => unknown;
    };
    const gl = (canvas.getContext?.("webgl") ??
      canvas.getContext?.("experimental-webgl")) as
      | {
          getExtension: (n: string) => Record<string, number> | null;
          getParameter: (p: number) => unknown;
        }
      | null
      | undefined;
    if (!gl) return undefined;
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    if (!ext) return undefined;
    const code = ext[param];
    if (typeof code !== "number") return undefined;
    const value = gl.getParameter(code);
    return typeof value === "string" && value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Opt-in audio signal: a DIY, **synchronous** OfflineAudioContext probe. Rather
 *  than an async render (which the single-shot `read` contract can't await), it
 *  reads the stably-available characteristics — context sample rate plus the
 *  DynamicsCompressor default AudioParam values — which vary by audio stack.
 *  Guarded: undefined when the API is missing or throws. */
function readAudio(env: FingerprintEnv): string | undefined {
  try {
    const Ctor = (env.window?.OfflineAudioContext ??
      env.window?.webkitOfflineAudioContext) as
      | (new (channels: number, length: number, sampleRate: number) => {
          sampleRate?: number;
          createDynamicsCompressor?: () => Record<
            string,
            { value?: number } | undefined
          >;
        })
      | undefined;
    if (typeof Ctor !== "function") return undefined;
    const ctx = new Ctor(1, 5000, 44100);
    if (!ctx || typeof ctx.createDynamicsCompressor !== "function") {
      return undefined;
    }
    const comp = ctx.createDynamicsCompressor();
    const nums = [
      ctx.sampleRate,
      comp?.threshold?.value,
      comp?.knee?.value,
      comp?.ratio?.value,
      comp?.attack?.value,
      comp?.release?.value,
    ].filter((n): n is number => typeof n === "number" && Number.isFinite(n));
    if (nums.length === 0) return undefined;
    return nums.map((n) => Math.round(n * 1000) / 1000).join(",");
  } catch {
    return undefined;
  }
}

/** Font candidates probed by {@link readFonts}. Kept small + bounded so the
 *  measured-width vector stays scalar-ish for the GET budget (advanced keys are
 *  dropped from GET anyway, but keep the value modest). */
const FONT_PROBE_LIST = [
  "Arial",
  "Courier New",
  "Georgia",
  "Times New Roman",
  "Verdana",
  "Comic Sans MS",
  "Trebuchet MS",
  "Impact",
] as const;

/** Opt-in fonts signal: a measured-width probe via canvas `measureText`. Each
 *  candidate font is measured against a monospace fallback; the rendered widths
 *  differ by which fonts the OS actually has. Guarded → omitted on failure. */
function readFonts(doc: FingerprintEnv["document"]): string | undefined {
  if (!doc) return undefined;
  try {
    const canvas = doc.createElement("canvas") as {
      getContext?: (t: string) => unknown;
    };
    const ctx = canvas.getContext?.("2d") as
      | {
          font?: string;
          measureText?: (t: string) => { width: number };
        }
      | null
      | undefined;
    if (!ctx || typeof ctx.measureText !== "function") return undefined;
    const probe = "mmmmmmmmmmlli";
    const widths: string[] = [];
    for (const font of FONT_PROBE_LIST) {
      ctx.font = "72px '" + font + "', monospace";
      const w = ctx.measureText(probe).width;
      if (typeof w === "number" && Number.isFinite(w)) {
        widths.push(String(Math.round(w)));
      }
    }
    return widths.length > 0 ? widths.join(",") : undefined;
  } catch {
    return undefined;
  }
}

/** A single declarative signal: its component key, tier, and guarded reader. */
export interface SignalSpec {
  key: keyof FingerprintComponents;
  tier: SignalTier;
  read: (env: FingerprintEnv) => string | number | boolean | undefined | null;
}

/**
 * The DIY signal catalog — the **single source of collection truth** on the
 * client. Order is irrelevant (the server canonicalizes sorted). Adding a signal
 * is one entry here; remember to add its key to the server whitelist
 * (`FP_COMPONENT_KEYS`, and `FP_ADVANCED_KEYS` for advanced) or the server
 * silently ignores it. Client keys must stay a subset of the server whitelist.
 */
export const FINGERPRINT_CATALOG: readonly SignalSpec[] = [
  // --- coarse: cheap, low-entropy, hot-path safe ---
  { key: "language", tier: "coarse", read: (e) => e.navigator?.language },
  { key: "languages", tier: "coarse", read: readLanguages },
  { key: "platform", tier: "coarse", read: (e) => e.navigator?.platform },
  { key: "timezone", tier: "coarse", read: readTimezone },
  { key: "screenWidth", tier: "coarse", read: (e) => e.screen?.width },
  { key: "screenHeight", tier: "coarse", read: (e) => e.screen?.height },
  { key: "screenAvailWidth", tier: "coarse", read: (e) => e.screen?.availWidth },
  { key: "screenAvailHeight", tier: "coarse", read: (e) => e.screen?.availHeight },
  { key: "colorDepth", tier: "coarse", read: (e) => e.screen?.colorDepth },
  { key: "pixelRatio", tier: "coarse", read: (e) => e.window?.devicePixelRatio },
  {
    key: "hardwareConcurrency",
    tier: "coarse",
    read: (e) => e.navigator?.hardwareConcurrency,
  },
  { key: "deviceMemory", tier: "coarse", read: (e) => e.navigator?.deviceMemory },
  { key: "maxTouchPoints", tier: "coarse", read: (e) => e.navigator?.maxTouchPoints },
  { key: "cookieEnabled", tier: "coarse", read: (e) => e.navigator?.cookieEnabled },
  { key: "vendor", tier: "coarse", read: (e) => e.navigator?.vendor },
  { key: "colorScheme", tier: "coarse", read: readColorScheme },
  { key: "reducedMotion", tier: "coarse", read: readReducedMotion },
  {
    key: "screenOrientation",
    tier: "coarse",
    read: (e) => e.screen?.orientation?.type,
  },
  // --- advanced: expensive / high-entropy / fragile; idle-deferred + opt-in ---
  { key: "canvas", tier: "advanced", read: (e) => readCanvas(e.document) },
  {
    key: "webglVendor",
    tier: "advanced",
    read: (e) => readWebglParam(e.document, "UNMASKED_VENDOR_WEBGL"),
  },
  {
    key: "webglRenderer",
    tier: "advanced",
    read: (e) => readWebglParam(e.document, "UNMASKED_RENDERER_WEBGL"),
  },
  { key: "audio", tier: "advanced", read: readAudio },
  { key: "fonts", tier: "advanced", read: (e) => readFonts(e.document) },
];

/** The advanced (high-entropy, idle-deferred) signal keys, derived from the
 *  catalog. Consumed by `pixel.ts` to drop them from the GET beacon and to gate
 *  the idle pass — and mirrored server-side by `FP_ADVANCED_KEYS`. */
export const ADVANCED_SIGNAL_KEYS: readonly string[] = FINGERPRINT_CATALOG
  .filter((s) => s.tier === "advanced")
  .map((s) => s.key);

/** Collect one tier from the catalog into a component bag. */
function collectTier(env: FingerprintEnv, tier: SignalTier): FingerprintComponents {
  const out: FingerprintComponents = {};
  for (const spec of FINGERPRINT_CATALOG) {
    if (spec.tier !== tier) continue;
    put(out, spec.key, spec.read(env));
  }
  return out;
}

/**
 * Collect the **coarse** signals — synchronous, cheap, hot-path safe. Deterministic
 * for a fixed `env`. This is what the first event(s) carry before the idle pass.
 */
export function collectCoarse(env: FingerprintEnv): FingerprintComponents {
  return collectTier(env, "coarse");
}

/**
 * Collect the **advanced** signals — the expensive / high-entropy probes meant to
 * run at idle (canvas, webgl vendor/renderer, audio, fonts). Each is strictly
 * guarded and omitted on failure. Reads the injected DOM/window only.
 */
export function collectAdvanced(env: FingerprintEnv): FingerprintComponents {
  return collectTier(env, "advanced");
}

/**
 * Collect the device-fingerprint component bag from the injected environment.
 * Thin wrapper over the catalog: coarse always, advanced when opted in. Kept so
 * existing callers/tests stay green. Pure aside from reading `env`.
 */
export function collectFingerprint(
  env: FingerprintEnv,
  opts: CollectOptions = {},
): FingerprintComponents {
  const out = collectCoarse(env);
  if (opts.advanced) Object.assign(out, collectAdvanced(env));
  return out;
}
