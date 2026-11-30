import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { installGracefulShutdown } from "../src/shutdown.js";

describe("installGracefulShutdown", () => {
  it("closes the server and invokes onClosed on SIGTERM", () => {
    // Fake server whose close() runs its callback synchronously.
    const close = vi.fn((cb?: () => void) => {
      cb?.();
    });
    const onClosed = vi.fn();
    const emitter = new EventEmitter();

    installGracefulShutdown(
      { close } as unknown as Parameters<typeof installGracefulShutdown>[0],
      { emitter, onClosed, log: () => {}, signals: ["SIGTERM", "SIGINT"] },
    );

    // No signal yet → nothing happened.
    expect(close).not.toHaveBeenCalled();

    emitter.emit("SIGTERM");
    expect(close).toHaveBeenCalledTimes(1);
    expect(onClosed).toHaveBeenCalledTimes(1);
  });

  it("also drains on SIGINT", () => {
    const close = vi.fn((cb?: () => void) => cb?.());
    const onClosed = vi.fn();
    const emitter = new EventEmitter();

    installGracefulShutdown(
      { close } as unknown as Parameters<typeof installGracefulShutdown>[0],
      { emitter, onClosed, log: () => {} },
    );

    emitter.emit("SIGINT");
    expect(close).toHaveBeenCalledTimes(1);
    expect(onClosed).toHaveBeenCalledTimes(1);
  });
});
