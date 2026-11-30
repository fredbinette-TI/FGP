-- DSAR / erasure runbook — STEP 1 of 2: resolve a master's member UUIDs.
-- FGP-18 [D3]. Operator-run tooling; NOT wired into `terraform apply`.
--
-- Purpose: "purge by master" must be TRANSITIVE over person_map. A
-- master_person_id IS a peppered email/phone hash, but a subject collapsed under
-- it also has UUID-ONLY rows (the E1/E4 rows in person_map's worked example)
-- that carry no hash. A DELETE keyed only on the hash would leave those behind.
-- This query expands a seed master hash into every ti_uid / ti_global that maps
-- to it within a window, so Step 2 (purge_subject.sql) can OR them in.
--
-- For a uid seed or a bare hash seed you do NOT need this step — the key-set is
-- just the seed itself; feed it straight into purge_subject.sql.
--
-- Substitute ${project_id} / ${dataset_id} before running. Set the parameters:
--   @master_person_id  STRING    -- the peppered email_sha256 / phone_sha256 hash
--   @earliest          TIMESTAMP -- REQUIRED partition-filter floor; use a floor
--                                --   wide enough to cover all history, e.g.
--                                --   TIMESTAMP("2020-01-01"), or the member rows
--                                --   are missed and the purge is INCOMPLETE.
--
-- This is person_map's canonical collapse query, restricted to the seed master.
-- Because require_partition_filter propagates through the views, the received_at
-- floor is mandatory. It returns one row per member UUID: (id_type, id_value).
-- Copy those id_value values into purge_subject.sql's @ti_uid / @ti_global (and
-- pass the master hash itself as @email_sha256 / @phone_sha256).
--
-- LIMITATIONS (person_map D1, single-hop): no email/phone cross-anchor closure,
-- and only UUIDs SEEN INSIDE the queried window are resolved. Pick a wide window
-- and understand this is not full person unification.

SELECT
  id_type,
  id_value
FROM `${project_id}.${dataset_id}.person_map`
WHERE received_at >= @earliest            -- REQUIRED partition filter
  AND master_person_id = @master_person_id
GROUP BY id_type, id_value;
