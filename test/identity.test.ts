import { describe, expect, it } from "vitest";
import {
  COOKIE_TI_GLOBAL,
  COOKIE_TI_OPTOUT,
  COOKIE_TI_SESS,
  COOKIE_TI_UID,
  DURABLE_MAX_AGE,
  SESSION_MAX_AGE,
  expireIdentityCookies,
  isValidId,
  optOutCookies,
  parseCookies,
  resolveIdentity,
  serializeCookie,
} from "../src/identity.js";

const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Deterministic ids so tests never depend on randomness.
const VALID_UID = "11111111-1111-4111-8111-111111111111";
const VALID_GLOBAL = "22222222-2222-4222-8222-222222222222";
const VALID_SESS = "33333333-3333-4333-8333-333333333333";

function seqFactory(...ids: string[]): () => string {
  let i = 0;
  return () => ids[i++] ?? `minted-${i}`;
}

/** Find the single Set-Cookie line for a given cookie name. */
function cookieFor(lines: string[], name: string): string | undefined {
  return lines.find((l) => l.startsWith(`${name}=`));
}

describe("parseCookies", () => {
  it("returns {} for an absent or empty header", () => {
    expect(parseCookies(undefined)).toEqual({});
    expect(parseCookies("")).toEqual({});
  });

  it("parses a single cookie", () => {
    expect(parseCookies("ti_uid=abc")).toEqual({ ti_uid: "abc" });
  });

  it("parses multiple cookies and trims whitespace", () => {
    expect(parseCookies("ti_uid=a;  ti_sess=b ;x=y")).toEqual({
      ti_uid: "a",
      ti_sess: "b",
      x: "y",
    });
  });

  it("is last-wins on duplicate keys", () => {
    expect(parseCookies("k=1; k=2; k=3")).toEqual({ k: "3" });
  });

  it("url-decodes values", () => {
    expect(parseCookies("k=a%20b%3Dc")).toEqual({ k: "a b=c" });
  });

  it("strips surrounding double quotes", () => {
    expect(parseCookies('k="quoted"')).toEqual({ k: "quoted" });
  });

  it("ignores segments without an '='", () => {
    expect(parseCookies("novalue; k=v")).toEqual({ k: "v" });
  });

  it("does not throw on malformed percent-encoding", () => {
    expect(parseCookies("k=%E0%A4%A")).toEqual({ k: "%E0%A4%A" });
  });
});

describe("isValidId", () => {
  it("accepts a UUID v4", () => {
    expect(isValidId(VALID_UID)).toBe(true);
  });

  it("rejects junk, wrong versions, and non-strings", () => {
    expect(isValidId("not-a-uuid")).toBe(false);
    expect(isValidId("11111111-1111-1111-1111-111111111111")).toBe(false); // v1
    expect(isValidId("")).toBe(false);
    expect(isValidId(undefined)).toBe(false);
    expect(isValidId(12345)).toBe(false);
  });
});

describe("serializeCookie", () => {
  it("emits the shared attributes", () => {
    const line = serializeCookie("ti_uid", VALID_UID, {
      maxAge: DURABLE_MAX_AGE,
      path: "/",
      sameSite: "None",
      secure: true,
      httpOnly: true,
    });
    expect(line).toContain(`ti_uid=${VALID_UID}`);
    expect(line).toContain("Path=/");
    expect(line).toContain(`Max-Age=${DURABLE_MAX_AGE}`);
    expect(line).toContain("SameSite=None");
    expect(line).toContain("Secure");
    expect(line).toContain("HttpOnly");
  });

  it("url-encodes the value", () => {
    const line = serializeCookie("k", "a b", { maxAge: 1 });
    expect(line.startsWith("k=a%20b")).toBe(true);
  });
});

describe("resolveIdentity", () => {
  it("mints all three ids when no cookies are present", () => {
    const { ids, setCookies } = resolveIdentity({
      idFactory: seqFactory(VALID_UID, VALID_GLOBAL, VALID_SESS),
    });

    expect(ids).toEqual({
      ti_uid: VALID_UID,
      ti_global: VALID_GLOBAL,
      ti_sess: VALID_SESS,
    });
    expect(setCookies).toHaveLength(3);
    expect(cookieFor(setCookies, COOKIE_TI_UID)).toBeDefined();
    expect(cookieFor(setCookies, COOKIE_TI_GLOBAL)).toBeDefined();
    expect(cookieFor(setCookies, COOKIE_TI_SESS)).toBeDefined();
  });

  it("mints valid UUID v4 values using the real factory", () => {
    const { ids } = resolveIdentity();
    expect(ids.ti_uid).toMatch(UUID_V4_RE);
    expect(ids.ti_global).toMatch(UUID_V4_RE);
    expect(ids.ti_sess).toMatch(UUID_V4_RE);
  });

  it("reuses valid durable cookies verbatim and emits NO Set-Cookie for them", () => {
    const { ids, setCookies } = resolveIdentity({
      cookies: { ti_uid: VALID_UID, ti_global: VALID_GLOBAL },
      idFactory: seqFactory("SHOULD-NOT-BE-USED"),
    });

    expect(ids.ti_uid).toBe(VALID_UID);
    expect(ids.ti_global).toBe(VALID_GLOBAL);
    // never-overwrite: no Set-Cookie for the reused durable ids.
    expect(cookieFor(setCookies, COOKIE_TI_UID)).toBeUndefined();
    expect(cookieFor(setCookies, COOKIE_TI_GLOBAL)).toBeUndefined();
    // ti_sess was absent, so it is minted + set.
    expect(cookieFor(setCookies, COOKIE_TI_SESS)).toBeDefined();
  });

  it("preserves a valid ti_sess value but refreshes its expiry (sliding)", () => {
    const { ids, setCookies } = resolveIdentity({
      cookies: { ti_sess: VALID_SESS },
    });

    expect(ids.ti_sess).toBe(VALID_SESS); // value never overwritten
    const line = cookieFor(setCookies, COOKIE_TI_SESS);
    expect(line).toBeDefined();
    expect(line).toContain(`ti_sess=${VALID_SESS}`);
    expect(line).toContain(`Max-Age=${SESSION_MAX_AGE}`); // expiry refreshed
  });

  it("treats a malformed/spoofed value as absent and mints fresh", () => {
    const { ids, setCookies } = resolveIdentity({
      cookies: { ti_uid: "spoofed-garbage; DROP TABLE" },
      idFactory: seqFactory(VALID_UID),
    });

    expect(ids.ti_uid).toBe(VALID_UID);
    expect(cookieFor(setCookies, COOKIE_TI_UID)).toBeDefined();
  });

  it("applies the correct Max-Age and attributes per cookie", () => {
    const { setCookies } = resolveIdentity({
      idFactory: seqFactory(VALID_UID, VALID_GLOBAL, VALID_SESS),
    });

    const uid = cookieFor(setCookies, COOKIE_TI_UID)!;
    const global = cookieFor(setCookies, COOKIE_TI_GLOBAL)!;
    const sess = cookieFor(setCookies, COOKIE_TI_SESS)!;

    expect(uid).toContain(`Max-Age=${DURABLE_MAX_AGE}`);
    expect(global).toContain(`Max-Age=${DURABLE_MAX_AGE}`);
    expect(sess).toContain(`Max-Age=${SESSION_MAX_AGE}`);

    for (const line of [uid, global, sess]) {
      expect(line).toContain("SameSite=None");
      expect(line).toContain("Secure");
      expect(line).toContain("HttpOnly");
      expect(line).toContain("Path=/");
    }
  });
});

describe("resolveIdentity read-only mode (mint:false)", () => {
  it("reuses valid ids verbatim without emitting any Set-Cookie", () => {
    const { ids, setCookies } = resolveIdentity({
      cookies: {
        ti_uid: VALID_UID,
        ti_global: VALID_GLOBAL,
        ti_sess: VALID_SESS,
      },
      mint: false,
      idFactory: seqFactory("SHOULD-NOT-BE-USED"),
    });

    expect(ids).toEqual({
      ti_uid: VALID_UID,
      ti_global: VALID_GLOBAL,
      ti_sess: VALID_SESS,
    });
    // Denied tracking: nothing minted, no Set-Cookie at all (incl. no ti_sess
    // slide).
    expect(setCookies).toHaveLength(0);
  });

  it("nulls absent/malformed ids instead of minting", () => {
    const { ids, setCookies } = resolveIdentity({
      cookies: { ti_uid: "garbage" },
      mint: false,
      idFactory: seqFactory("SHOULD-NOT-BE-USED"),
    });

    expect(ids).toEqual({ ti_uid: null, ti_global: null, ti_sess: null });
    expect(setCookies).toHaveLength(0);
  });
});

describe("expireIdentityCookies", () => {
  it("emits Max-Age=0 lines for all three identity cookies", () => {
    const lines = expireIdentityCookies();
    expect(lines).toHaveLength(3);
    for (const name of [COOKIE_TI_UID, COOKIE_TI_GLOBAL, COOKIE_TI_SESS]) {
      const line = cookieFor(lines, name)!;
      expect(line).toBeDefined();
      expect(line).toContain("Max-Age=0");
      expect(line).toContain("SameSite=None");
      expect(line).toContain("Secure");
      expect(line).toContain("HttpOnly");
    }
  });
});

describe("optOutCookies", () => {
  it("sets a durable ti_optout marker and expires the identity cookies", () => {
    const lines = optOutCookies();
    const optout = cookieFor(lines, COOKIE_TI_OPTOUT)!;
    expect(optout).toContain(`${COOKIE_TI_OPTOUT}=1`);
    expect(optout).toContain(`Max-Age=${DURABLE_MAX_AGE}`);

    for (const name of [COOKIE_TI_UID, COOKIE_TI_GLOBAL, COOKIE_TI_SESS]) {
      expect(cookieFor(lines, name)).toContain("Max-Age=0");
    }
  });
});
