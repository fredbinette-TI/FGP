import { describe, it, expect } from 'vitest';
import { createElement, type ReactNode } from 'react';
import { renderHook, act } from '@testing-library/react';
import { MemoryRouter, useSearchParams } from 'react-router-dom';
import { useWindowParams } from './useWindowParams';

const DAY_MS = 24 * 60 * 60 * 1000;

/** A MemoryRouter wrapper at the given URL — JSX-free so this stays a `.ts`. */
function makeWrapper(entry: string) {
  return ({ children }: { children: ReactNode }) =>
    createElement(MemoryRouter, { initialEntries: [entry] }, children);
}

/** Combine the hook under test with a live view of the search params. */
function useCombined() {
  const state = useWindowParams();
  const [params] = useSearchParams();
  return { state, params };
}

describe('useWindowParams', () => {
  it('reads since / until / event from the URL', () => {
    const { result } = renderHook(() => useWindowParams(), {
      wrapper: makeWrapper(
        '/cross-site?since=2026-06-01T00:00:00.000Z&until=2026-07-01T00:00:00.000Z&event=purchase',
      ),
    });
    expect(result.current.window.since).toBe('2026-06-01T00:00:00.000Z');
    expect(result.current.window.until).toBe('2026-07-01T00:00:00.000Z');
    expect(result.current.event).toBe('purchase');
  });

  it('falls back to a trailing-30d window (no event) when params are absent', () => {
    const { result } = renderHook(() => useWindowParams(), {
      wrapper: makeWrapper('/cross-site'),
    });
    const spanDays =
      (Date.parse(result.current.window.until) - Date.parse(result.current.window.since)) / DAY_MS;
    expect(Math.round(spanDays)).toBe(30);
    expect(result.current.event).toBe('');
  });

  it('setWindow writes since/until (replace) and preserves a co-existing ?tab=', () => {
    const { result } = renderHook(() => useCombined(), {
      wrapper: makeWrapper('/people?tab=devices'),
    });
    act(() => result.current.state.setWindow({ since: 'S', until: 'U' }));
    expect(result.current.params.get('since')).toBe('S');
    expect(result.current.params.get('until')).toBe('U');
    // The Tabs key is not clobbered by the window write.
    expect(result.current.params.get('tab')).toBe('devices');
  });

  it('setEvent sets a non-empty event and deletes the param when cleared', () => {
    const { result } = renderHook(() => useCombined(), {
      wrapper: makeWrapper('/cross-site'),
    });
    act(() => result.current.state.setEvent('purchase'));
    expect(result.current.params.get('event')).toBe('purchase');
    act(() => result.current.state.setEvent('   '));
    expect(result.current.params.get('event')).toBeNull();
  });
});
