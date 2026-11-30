-- Object-level grants (run after 01–05). Mirrors the GCP IAM split:
--   loader  → INSERT on the two landing tables only;
--   reader  → SELECT on the views + rollups + raw table (pixel-health reads it
--             aggregate-only, exactly as on BigQuery);
--   rollup  → read the views, own/overwrite the rollups, delete for retention.

GRANT INSERT ON TABLE ${database}.${schema}.RAW_PIXEL_EVENTS   TO ROLE FGP_LOADER;
GRANT INSERT ON TABLE ${database}.${schema}.DEAD_LETTER_EVENTS TO ROLE FGP_LOADER;

GRANT SELECT ON TABLE ${database}.${schema}.RAW_PIXEL_EVENTS        TO ROLE FGP_READER;
GRANT SELECT ON VIEW  ${database}.${schema}.IDENTITY_MAP            TO ROLE FGP_READER;
GRANT SELECT ON VIEW  ${database}.${schema}.PERSON_MAP              TO ROLE FGP_READER;
GRANT SELECT ON VIEW  ${database}.${schema}.CROSS_SITE_VALUE        TO ROLE FGP_READER;
GRANT SELECT ON TABLE ${database}.${schema}.ROLLUP_IDENTITY_DAILY   TO ROLE FGP_READER;
GRANT SELECT ON TABLE ${database}.${schema}.ROLLUP_CROSS_SITE_DAILY TO ROLE FGP_READER;

GRANT SELECT ON VIEW  ${database}.${schema}.IDENTITY_MAP     TO ROLE FGP_ROLLUP;
GRANT SELECT ON VIEW  ${database}.${schema}.CROSS_SITE_VALUE TO ROLE FGP_ROLLUP;
GRANT SELECT, DELETE ON TABLE ${database}.${schema}.RAW_PIXEL_EVENTS   TO ROLE FGP_ROLLUP;
GRANT SELECT, DELETE ON TABLE ${database}.${schema}.DEAD_LETTER_EVENTS TO ROLE FGP_ROLLUP;
GRANT SELECT, INSERT, DELETE, TRUNCATE ON TABLE ${database}.${schema}.ROLLUP_IDENTITY_DAILY   TO ROLE FGP_ROLLUP;
GRANT SELECT, INSERT, DELETE, TRUNCATE ON TABLE ${database}.${schema}.ROLLUP_CROSS_SITE_DAILY TO ROLE FGP_ROLLUP;
GRANT CREATE TASK ON SCHEMA ${database}.${schema} TO ROLE FGP_ROLLUP;
