import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * A tiny hand-rolled async hook — deliberately NOT react-query, to keep this
 * lean subpackage dependency-free and trivially jsdom-testable (see CLAUDE.md).
 *
 * `run(signal)` is invoked whenever `deps` change (and on mount); its result
 * populates `data`. An `AbortController` is created per run and aborted on the
 * next change / unmount, so a stale or in-flight response can never overwrite a
 * newer one (`fetch`-based callers pass the `signal` through so the request is
 * actually cancelled). `reload()` re-runs with the current deps for retry.
 *
 * `enabled: false` short-circuits the effect (no request fires) and forces the
 * idle state — used to gate assisted-leads until an event name is entered.
 *
 * `refreshMs` (E10) drives interval POLLING: while enabled it bumps the same
 * `nonce` the request effect observes, so a fresh `run` fires every interval and
 * the newest tick's `AbortController` cancels any still-in-flight older one (the
 * newest response always wins). The interval is cleared on unmount and whenever
 * `enabled` is false or `refreshMs` is unset — no leak, no post-unmount setState.
 *
 * `keepPreviousData` (E10) makes a re-run (an interval tick or a `reload`, once
 * data exists) a BACKGROUND refresh: `loading` is not flipped and `data` is not
 * cleared, so a polling section shows the last values instead of blanking to a
 * spinner on every tick.
 */
export interface AsyncState<T> {
  data: T | null;
  error: Error | null;
  loading: boolean;
  /** Re-run the current request (retry button / manual refresh). */
  reload: () => void;
}

export interface UseApiOptions {
  /** When false, no request fires and the state is forced idle. Default true. */
  enabled?: boolean;
  /** Poll interval (ms). When set (>0) and enabled, re-run on this cadence. */
  refreshMs?: number;
  /** Keep the last `data`/`loading` across a background refresh (no blanking). */
  keepPreviousData?: boolean;
}

export function useApi<T>(
  run: (signal: AbortSignal) => Promise<T>,
  deps: readonly unknown[],
  options: UseApiOptions = {},
): AsyncState<T> {
  const enabled = options.enabled ?? true;
  const { refreshMs, keepPreviousData = false } = options;
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [loading, setLoading] = useState<boolean>(enabled);
  // Bumping this re-runs the effect without changing the caller's deps.
  const [nonce, setNonce] = useState(0);
  // Tracks whether a successful result has ever landed, so `keepPreviousData`
  // only suppresses the loading state on a genuine refresh (never the first load).
  const hasData = useRef(false);

  const reload = useCallback(() => setNonce((n) => n + 1), []);

  useEffect(() => {
    if (!enabled) {
      // Idle: clear any prior result so a disabled section shows its empty
      // prompt, not a stale response from when it was enabled.
      setData(null);
      setError(null);
      setLoading(false);
      hasData.current = false;
      return;
    }

    const controller = new AbortController();
    let active = true;
    // A background refresh (caller opted in + we already have data) keeps the
    // current data + loading=false so the section doesn't blank every tick.
    const background = keepPreviousData && hasData.current;
    if (!background) {
      setLoading(true);
      setError(null);
    }

    run(controller.signal)
      .then((result) => {
        if (active) {
          setData(result);
          hasData.current = true;
          setError(null);
          setLoading(false);
        }
      })
      .catch((err: unknown) => {
        // Swallow the abort we triggered ourselves; only surface real errors.
        if (!active) return;
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setError(err instanceof Error ? err : new Error(String(err)));
        setLoading(false);
      });

    return () => {
      active = false;
      controller.abort();
    };
    // `run` is intentionally excluded: callers pass a fresh closure each render,
    // so `deps` (the real inputs) + `nonce` (reload) drive re-runs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, nonce, keepPreviousData, ...deps]);

  // Interval-driven polling. Separate effect so a tick only bumps `nonce` (which
  // the request effect observes) rather than re-creating the request closure; the
  // interval is torn down on unmount / disable / cadence change.
  useEffect(() => {
    if (!enabled || !refreshMs || refreshMs <= 0) return;
    const id = setInterval(() => setNonce((n) => n + 1), refreshMs);
    return () => clearInterval(id);
  }, [enabled, refreshMs]);

  return { data, error, loading, reload };
}
