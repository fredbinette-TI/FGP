import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createPublisher } from "./publisher.js";
import { installGracefulShutdown } from "./shutdown.js";

// Centralized env parsing. Fail-closed on a missing FGP_PEPPER lives in
// loadConfig — without it every lead-PII hash would be absent or reversible, so
// refuse to boot rather than silently drop hashes in prod.
const config = loadConfig();

const app = buildApp({
  publisher: createPublisher(),
  pepper: config.pepper,
  allowedOrigins: config.corsAllowedOrigins,
  defaultConsent: config.defaultConsent,
  honorDntGpc: config.honorDntGpc,
  allowedEventNames: config.allowedEventNames,
  urlAllowedSchemes: config.urlAllowedSchemes,
  urlAllowedHosts: config.urlAllowedHosts,
  truncateIp: config.truncateIp,
  enablePrevPage: config.enablePrevPage,
  enableBotFilter: config.enableBotFilter,
  botUaPatterns: config.botUaPatterns,
});

// Must bind 0.0.0.0 so Cloud Run's front-end can reach the container.
const server = app.listen(config.port, "0.0.0.0", () => {
  // eslint-disable-next-line no-console
  console.log(`fgp-collector listening on 0.0.0.0:${config.port}`);
});

// Drain in-flight requests on SIGTERM/SIGINT (Cloud Run scale-in / redeploy).
installGracefulShutdown(server);
