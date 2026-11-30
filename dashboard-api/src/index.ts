import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createQueryClient } from "./bigquery.js";
import { installGracefulShutdown } from "./shutdown.js";

// Centralized env parsing. Fail-closed on bad numeric/boolean values lives in
// loadConfig — a mistyped cost cap or window bound refuses to boot rather than
// silently running an unbounded or uncapped query in prod.
const config = loadConfig();

const app = buildApp({
  bq: createQueryClient(config),
  projectId: config.projectId,
  dataset: config.dataset,
  rollupCrossSiteTable: config.rollupCrossSiteTable,
  allowedOrigins: config.corsAllowedOrigins,
  defaultWindowDays: config.defaultWindowDays,
  maxWindowDays: config.maxWindowDays,
  maxResultRows: config.maxResultRows,
  silentRecentDays: config.silentRecentDays,
  silentMinEvents: config.silentMinEvents,
});

// Must bind 0.0.0.0 so Cloud Run's front-end can reach the container.
const server = app.listen(config.port, "0.0.0.0", () => {
  // eslint-disable-next-line no-console
  console.log(`fgp-dashboard-api listening on 0.0.0.0:${config.port}`);
});

// Drain in-flight requests on SIGTERM/SIGINT (Cloud Run scale-in / redeploy).
installGracefulShutdown(server);
