import { randomUUID } from "node:crypto";
import { INGEST_PIPELINE } from "./envelope.js";

/**
 * The validate-stage dead-letter record (FGP-11). Its top-level keys map 1:1
 * onto the `dead_letter_events` BigQuery columns (see
 * infra/terraform/schemas/dead_letter_events.json) because the dedicated
 * BigQuery subscription uses `use_table_schema=true` + `drop_unknown_fields=true`.
 *
 * PRIVACY: `raw_payload` is a JSON **string** of the **redacted** payload (raw
 * email/phone already stripped by `hashLeadPii`) and `source_ip` is already
 * **truncated** — dead-lettering must never become a PII-leak backdoor.
 *
 * REQUIRED columns (`error_id`, `received_at`, `raw_payload`) must ALWAYS be
 * populated — a missing REQUIRED column dead-letters the row on write.
 */
export interface DeadLetterEnvelope {
  /** Unique id for this dead-letter record. REQUIRED. */
  error_id: string;
  /** Gateway ingestion time (RFC 3339 / ISO 8601). REQUIRED, partition column. */
  received_at: string;
  /** Redacted payload serialized to STRING (payload may be odd/invalid). REQUIRED. */
  raw_payload: string;
  /** Pipeline stage that rejected the event. Always `"validate"` here. */
  error_stage: string;
  /** Short machine-readable failure reason. */
  error_reason: string | null;
  /** Detailed failure message. */
  error_detail: string | null;
  /** Truncated source IP (see `truncateIp`). */
  source_ip: string | null;
  /** Name/version of the ingesting pipeline. */
  ingest_pipeline: string;
  /** Additional structured metadata (JSON column). */
  attributes: Record<string, unknown>;
}

/** The pipeline stage every record from this module carries. */
export const DEAD_LETTER_STAGE = "validate";

/** Inputs for {@link buildDeadLetter}, decoupled from any HTTP framework. */
export interface DeadLetterInput {
  /** The already-redacted payload — serialized to the `raw_payload` STRING. */
  payload: unknown;
  /** Machine-readable failure reason (populates `error_reason`). */
  reason: string;
  /** Detailed failure message (populates `error_detail`). */
  detail?: string | null;
  /** Truncated source IP; forwarded verbatim (already `/24`|`/48`). */
  sourceIp?: string | null;
  /** Ingestion time; injectable for deterministic tests. */
  now?: Date;
  /** Record id; injectable for deterministic tests. */
  errorId?: string;
  /** Pipeline name; defaults to {@link INGEST_PIPELINE}. */
  ingestPipeline?: string;
  /** Extra structured metadata (JSON column). */
  attributes?: Record<string, unknown>;
}

/** Serialize a value to a STRING, never throwing (fails safe to a marker). */
function safeStringify(value: unknown): string {
  try {
    // `?? {}` keeps the REQUIRED column non-null for an absent body; a
    // successful stringify of `undefined` would otherwise yield `undefined`.
    return JSON.stringify(value ?? {}) ?? "{}";
  } catch {
    return '"[unserializable]"';
  }
}

/**
 * Pure request-reject → dead-letter mapping. No network, no side effects, no
 * clock or randomness unless the caller omits `now`/`errorId` (defaults let the
 * real request path stay terse while tests inject fixed values). Symmetric with
 * `buildEnvelope`.
 */
export function buildDeadLetter(input: DeadLetterInput): DeadLetterEnvelope {
  return {
    error_id: input.errorId ?? randomUUID(),
    received_at: (input.now ?? new Date()).toISOString(),
    raw_payload: safeStringify(input.payload),
    error_stage: DEAD_LETTER_STAGE,
    error_reason: input.reason ?? null,
    error_detail: input.detail ?? null,
    source_ip: input.sourceIp ?? null,
    ingest_pipeline: input.ingestPipeline ?? INGEST_PIPELINE,
    attributes: input.attributes ?? {},
  };
}
