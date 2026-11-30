import type { Server } from "node:http";
import type { EventEmitter } from "node:events";

/**
 * Graceful-shutdown wiring for the Dashboard API. Cloud Run sends `SIGTERM` on
 * scale-in / redeploy; on the signal we stop accepting new connections and let
 * in-flight requests (and their BigQuery reads) finish before exiting.
 *
 * This is a deliberate port of the collector's `src/shutdown.ts`: for a
 * skeleton, a small duplication across packages beats coupling two otherwise
 * independent services through a shared module (noted under Risks in the plan).
 * Kept injectable (the emitter and exit fn are parameters) so it is
 * unit-testable with fakes — no real signals, no `process.exit` in tests.
 */
export interface ShutdownOptions {
  /** Signals that trigger a drain. Defaults to SIGTERM + SIGINT. */
  signals?: string[];
  /** Emitter the handlers attach to. Defaults to `process`. */
  emitter?: EventEmitter;
  /** Called once the server has closed. Defaults to `process.exit(0)`. */
  onClosed?: () => void;
  /** Structured log sink; defaults to `console.log`. */
  log?: (message: string) => void;
}

/** Anything with a `close(cb)` — the real `http.Server` or a test fake. */
type Closable = Pick<Server, "close">;

export function installGracefulShutdown(
  server: Closable,
  options: ShutdownOptions = {},
): void {
  const signals = options.signals ?? ["SIGTERM", "SIGINT"];
  const emitter: EventEmitter = options.emitter ?? process;
  const onClosed = options.onClosed ?? (() => process.exit(0));
  const log = options.log ?? ((m: string) => console.log(m)); // eslint-disable-line no-console

  const shutdown = (signal: string): void => {
    log(`${signal} received — draining connections`);
    server.close(() => {
      log("server closed — exiting");
      onClosed();
    });
  };

  for (const signal of signals) {
    emitter.on(signal, () => shutdown(signal));
  }
}
