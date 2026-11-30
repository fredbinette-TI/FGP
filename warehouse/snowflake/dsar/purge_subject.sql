-- Snowflake port of warehouse/dsar/purge_subject.sql — DSAR erasure runbook
-- (operator-run, not scheduled). See the BigQuery file for the full procedure:
-- resolve the subject's identifiers first (resolve_master_members.sql), then
-- purge. Rollups pick up the deletion on their next full rebuild.
--
-- Session variables replace BigQuery named params. Leave an identifier NULL to
-- skip it. Snowflake has no partition filter requirement, but keep the
-- received_at floor to bound the scan.
--
--   SET earliest     = '2024-01-01T00:00:00Z'::TIMESTAMP_TZ;
--   SET ti_uid       = NULL;
--   SET ti_global    = NULL;
--   SET email_sha256 = '<hash>';
--   SET phone_sha256 = NULL;

DELETE FROM ${database}.${schema}.RAW_PIXEL_EVENTS
WHERE received_at >= $earliest
  AND (
       ($ti_uid       IS NOT NULL AND ti_uid       = $ti_uid)
    OR ($ti_global    IS NOT NULL AND ti_global    = $ti_global)
    OR ($email_sha256 IS NOT NULL AND email_sha256 = $email_sha256)
    OR ($phone_sha256 IS NOT NULL AND phone_sha256 = $phone_sha256)
  );

-- Time Travel keeps deleted rows recoverable for DATA_RETENTION_TIME_IN_DAYS
-- (then Fail-safe). If erasure must be immediate, set a low retention on this
-- table and confirm the policy with legal.
