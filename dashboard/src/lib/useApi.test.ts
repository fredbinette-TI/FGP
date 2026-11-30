import { describe, it, expect, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useApi } from './useApi';

/** A deferred promise so a test can control when a run resolves/rejects. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('useApi', () => {
  it('goes loading → data', async () => {
    const d = deferred<string>();
    const { result } = renderHook(() => useApi(() => d.promise, ['k']));

    expect(result.current.loading).toBe(true);
    expect(result.current.data).toBeNull();

    await act(async () => {
      d.resolve('hello');
      await d.promise;
    });

    expect(result.current.loading).toBe(false);
    expect(result.current.data).toBe('hello');
    expect(result.current.error).toBeNull();
  });

  it('goes loading → error', async () => {
    const d = deferred<string>();
    const { result } = renderHook(() => useApi(() => d.promise, ['k']));

    await act(async () => {
      d.reject(new Error('boom'));
      await d.promise.catch(() => {});
    });

    await waitFor(() => expect(result.current.error).not.toBeNull());
    expect(result.current.error?.message).toBe('boom');
    expect(result.current.loading).toBe(false);
  });

  it('ignores a stale response after deps change (abort)', async () => {
    const first = deferred<string>();
    const second = deferred<string>();
    const signals: AbortSignal[] = [];

    const { result, rerender } = renderHook(
      ({ key }: { key: string }) =>
        useApi(
          (signal) => {
            signals.push(signal);
            return key === 'a' ? first.promise : second.promise;
          },
          [key],
        ),
      { initialProps: { key: 'a' } },
    );

    // Change deps → the first run's controller must abort.
    rerender({ key: 'b' });
    expect(signals[0].aborted).toBe(true);

    // Resolve the STALE first run last; it must not clobber the new state.
    await act(async () => {
      second.resolve('B');
      first.resolve('A');
      await Promise.resolve();
    });

    expect(result.current.data).toBe('B');
  });

  it('does not fire and stays idle when disabled', async () => {
    const run = vi.fn(() => Promise.resolve('x'));
    const { result } = renderHook(() =>
      useApi(run, ['k'], { enabled: false }),
    );

    expect(run).not.toHaveBeenCalled();
    expect(result.current.loading).toBe(false);
    expect(result.current.data).toBeNull();
  });

  it('reload re-runs the request', async () => {
    const run = vi.fn(() => Promise.resolve('v'));
    const { result } = renderHook(() => useApi(run, ['k']));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(run).toHaveBeenCalledTimes(1);

    await act(async () => {
      result.current.reload();
    });
    await waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  });

  it('refreshMs re-runs on the interval and stops when disabled', async () => {
    vi.useFakeTimers();
    try {
      const run = vi.fn(() => Promise.resolve('v'));
      const { rerender } = renderHook(
        ({ enabled }: { enabled: boolean }) =>
          useApi(run, ['k'], { enabled, refreshMs: 1000 }),
        { initialProps: { enabled: true } },
      );

      // Initial load.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(run).toHaveBeenCalledTimes(1);

      // Two ticks → two more runs.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(run).toHaveBeenCalledTimes(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(run).toHaveBeenCalledTimes(3);

      // Disabling tears the interval down — no further runs.
      rerender({ enabled: false });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(run).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears the interval on unmount (no post-unmount runs)', async () => {
    vi.useFakeTimers();
    try {
      const run = vi.fn(() => Promise.resolve('v'));
      const { unmount } = renderHook(() =>
        useApi(run, ['k'], { refreshMs: 1000 }),
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(run).toHaveBeenCalledTimes(1);

      unmount();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keepPreviousData keeps data + loading across a background refresh', async () => {
    const first = deferred<string>();
    const second = deferred<string>();
    let call = 0;
    const run = vi.fn(() => (call++ === 0 ? first.promise : second.promise));

    const { result } = renderHook(() =>
      useApi(run, ['k'], { keepPreviousData: true }),
    );

    // First load still shows the loading state (no prior data to keep).
    expect(result.current.loading).toBe(true);
    await act(async () => {
      first.resolve('one');
      await first.promise;
    });
    expect(result.current.data).toBe('one');
    expect(result.current.loading).toBe(false);

    // Background refresh: loading stays false and 'one' stays on screen until
    // the newer response lands.
    await act(async () => {
      result.current.reload();
    });
    expect(result.current.loading).toBe(false);
    expect(result.current.data).toBe('one');

    await act(async () => {
      second.resolve('two');
      await second.promise;
    });
    expect(result.current.data).toBe('two');
  });
});
