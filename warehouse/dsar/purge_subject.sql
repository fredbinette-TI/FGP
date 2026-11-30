-- DSAR / erasure runbook — STEP 2 of 2: purge a subject from raw_pixel_events.
-- FGP-18 [D3]. Operator-run tooling; NOT wired into `terraform apply`.
--
-- One partition-filtered DELETE that erases a subject by any combination of the
-- durable UUID cookies and the peppered hash anchors. It is the single tool for
-- purge by uid / master / hash:
--
--   * purge by uid   — set @ti_uid and/or @ti_global to the cookie UUID(s).
--   * purge by hash   — set @email_sha256 and/or @phone_sha256 to the peppered
--                       HMAC-SHA256 (same pepper the collector uses; see
--                       src/hashing.ts).
--   * purge by master — a master_person_id IS a hash, so set @email_sha256 /
--                       @phone_sha256 to it AND set @ti_uid / @ti_global to the
--                       member UUIDs resolved by resolve_master_members.sql
--                       (Step 1). One DELETE erases the hash-matched rows AND
--                       the UUID-only rows that carry no hash.
--
-- Views need NO change: identity_map and person_map derive live over this base
-- table, so the DELETE propagates to both automatically.
--
-- Substitute ${project_id} / ${dataset_id} before running. Parameters:
--   @earliest      TIMESTAMP -- REQUIRED partition-filter floor. require_partition_filter
--                            --   forces a received_at predicate on every DELETE:
--                            --   omitting it ERRORS (fail-safe, not silent loss).
--                            --   Use a floor wide enough to cover all history,
--                            --   e.g. TIMESTAMP("2020-01-01"), or the purge is
--                            --   INCOMPLETE.
--   @ti_uid        STRING    -- leave unset (NULL) for any key you are not purging;
--   @ti_global     STRING    --   the NULL-safe predicates below ensure an unset
--   @email_sha256  STRING    --   param never matches a NULL column, so unrelated
--   @phone_sha256  STRING    --   subjects are not caught.
--
-- device_fp is DELIBERATELY EXCLUDED from this default key-set: it is a coarse,
-- gated, potentially shared print, so keying a DELETE on it risks collateral
-- erasure of other subjects. An operator can add
--   OR (@device_fp IS NOT NULL AND device_fp = @device_fp)
-- explicitly for a specific, known-safe value.
--
-- Residual surfaces this DELETE does NOT reach (see warehouse/README.md):
--   * dead_letter_events — unredacted payloads, no hashed key; erased only by
--     its bounded partition expiry (var.deadletter_retention_days).
--   * Pub/Sub buffer / DLQ — in-flight messages for a just-purged subject can
--     re-land within message_retention_duration (~7d); re-run after that window,
--     or wait out retention, for a hard guarantee.

DELETE FROM `${project_id}.${dataset_id}.raw_pixel_events`
WHERE received_at >= @earliest            -- REQUIRED partition filter
  AND (
       (@ti_uid       IS NOT NULL AND ti_uid       = @ti_uid)
    OR (@ti_global    IS NOT NULL AND ti_global    = @ti_global)
    OR (@email_sha256 IS NOT NULL AND email_sha256 = @email_sha256)
    OR (@phone_sha256 IS NOT NULL AND phone_sha256 = @phone_sha256)
  );
