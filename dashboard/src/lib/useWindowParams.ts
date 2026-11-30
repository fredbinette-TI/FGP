import { useCallback, useMemo, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { Window } from '../components/WindowControls';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Default read window: the trailing 30 days, anchored to "now". Computed on
 * demand (uses `new Date()`), so a bare URL is now-anchored while a *shared* URL
 * pins absolute `since`/`until` (what {@link useWindowParams} writes on commit) —
 * a recipient of a shared link therefore sees exactly the same data.
 */
export function defaultWindow(): Window {
  const until = new Date();
  const since = new Date(until.getTime() - 30 * DAY_MS);
  return { since: since.toISOString(), until: until.toISOString() };
}

/** What {@link useWindowParams} exposes: the resolved window + conversion event. */
export interface WindowParamsState {
  window: Window;
  setWindow: (next: Window) => void;
  event: string;
  setEvent: (next: string) => void;
}

/**
 * The shared read window (and the conversion `event`) made URL-addressable, so
 * every data page is a shareable/bookmarkable deep link. Wraps `useSearchParams`
 * and reads `?since=&until=&event=`, falling back to a stable {@link defaultWindow}
 * when a param is absent.
 *
 * Design (mirrors the `Tabs` `?tab=` pattern):
 *  - **URL is the source of truth.** `setWindow`/`setEvent` are committed by
 *    `WindowControls.onChange` / the event form; they write with `{ replace: true }`
 *    and merge via a *functional* `URLSearchParams` update, so they never clobber
 *    a co-existing key (e.g. Person Explorer's `?tab=`).
 *  - **No history churn from the default.** When params are absent we return a
 *    fallback computed *once per mount* (a ref) rather than writing it — a bare
 *    URL stays clean, and the fallback's `since`/`until` don't change between
 *    renders (so they don't churn the `useApi` deps or refetch in a loop).
 *  - **Empty event ⇒ no param.** `setEvent('')` deletes `?event=` rather than
 *    writing an empty value, keeping shared URLs tidy.
 */
export function useWindowParams(): WindowParamsState {
  const [searchParams, setSearchParams] = useSearchParams();

  // Stable fallback so absent params don't recompute (and thus churn deps) on
  // every render. Computed lazily, once, on first render of this mount.
  const fallback = useRef<Window | null>(null);
  if (fallback.current === null) fallback.current = defaultWindow();

  const since = searchParams.get('since') ?? fallback.current.since;
  const until = searchParams.get('until') ?? fallback.current.until;
  const event = searchParams.get('event') ?? '';

  const window = useMemo<Window>(() => ({ since, until }), [since, until]);

  const setWindow = useCallback(
    (next: Window) => {
      setSearchParams(
        (prev) => {
          const params = new URLSearchParams(prev);
          params.set('since', next.since);
          params.set('until', next.until);
          return params;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const setEvent = useCallback(
    (next: string) => {
      const trimmed = next.trim();
      setSearchParams(
        (prev) => {
          const params = new URLSearchParams(prev);
          if (trimmed) params.set('event', trimmed);
          else params.delete('event');
          return params;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  return { window, setWindow, event, setEvent };
}
