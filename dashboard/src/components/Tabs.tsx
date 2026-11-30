import {
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { useSearchParams } from 'react-router-dom';

/**
 * A small, dependency-free, ARIA-correct tab primitive — the tabbed shell for
 * the Person Explorer (E8), kept generic like {@link DataTable}/`StatTiles` so a
 * later page can reuse it.
 *
 * Accessibility (WAI-ARIA tabs pattern):
 *  - a `role="tablist"` wraps `role="tab"` buttons; the active tab carries
 *    `aria-selected` and controls its `role="tabpanel"` via `aria-controls`.
 *  - roving tabindex: only the selected tab is in the tab order (`tabIndex 0`),
 *    the rest are `-1` and reachable with ArrowLeft/ArrowRight (Home/End jump to
 *    the ends), matching native tab semantics.
 *  - the panel is labelled by its tab (`aria-labelledby`).
 *
 * Deep-linking: the active tab is synced to a `?tab=<id>` query param via
 * `useSearchParams`, so a tab is shareable/bookmarkable; an absent/unknown param
 * falls back to `defaultTabId` (or the first tab). Selection is otherwise owned
 * internally — callers just supply `{ id, label, panel }`.
 */
export interface TabDef {
  id: string;
  label: string;
  panel: ReactNode;
}

export interface TabsProps {
  tabs: TabDef[];
  /** Initial tab when the URL carries no (valid) `?tab=`; defaults to the first. */
  defaultTabId?: string;
  /** Query-param key used to persist the active tab. Default `tab`. */
  paramKey?: string;
  /** Accessible name for the tablist. */
  ariaLabel?: string;
}

export function Tabs({
  tabs,
  defaultTabId,
  paramKey = 'tab',
  ariaLabel = 'Sections',
}: TabsProps) {
  const baseId = useId();
  const [searchParams, setSearchParams] = useSearchParams();
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const ids = tabs.map((t) => t.id);
  const fallback = defaultTabId && ids.includes(defaultTabId) ? defaultTabId : ids[0];

  // The URL is the source of truth when it names a known tab; otherwise fall
  // back. `useState` seeds the very first render (before the param is written).
  const paramTab = searchParams.get(paramKey);
  const [internal, setInternal] = useState<string>(
    paramTab && ids.includes(paramTab) ? paramTab : fallback,
  );
  const active = paramTab && ids.includes(paramTab) ? paramTab : internal;

  const select = (id: string) => {
    setInternal(id);
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set(paramKey, id);
        return next;
      },
      { replace: true },
    );
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    let next = index;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (index + 1) % tabs.length;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp')
      next = (index - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = tabs.length - 1;
    else return;
    e.preventDefault();
    select(tabs[next].id);
    tabRefs.current[next]?.focus();
  };

  const tabId = (id: string) => `${baseId}-tab-${id}`;
  const panelId = (id: string) => `${baseId}-panel-${id}`;

  return (
    <div className="tabs">
      <div className="tabs__list" role="tablist" aria-label={ariaLabel}>
        {tabs.map((tab, i) => {
          const selected = tab.id === active;
          return (
            <button
              key={tab.id}
              ref={(el) => {
                tabRefs.current[i] = el;
              }}
              type="button"
              role="tab"
              id={tabId(tab.id)}
              aria-selected={selected}
              aria-controls={panelId(tab.id)}
              tabIndex={selected ? 0 : -1}
              className={`tabs__tab${selected ? ' tabs__tab--active' : ''}`}
              onClick={() => select(tab.id)}
              onKeyDown={(e) => onKeyDown(e, i)}
            >
              {tab.label}
            </button>
          );
        })}
      </div>
      {tabs.map((tab) => (
        <div
          key={tab.id}
          role="tabpanel"
          id={panelId(tab.id)}
          aria-labelledby={tabId(tab.id)}
          hidden={tab.id !== active}
          tabIndex={0}
          className="tabs__panel"
        >
          {tab.id === active ? tab.panel : null}
        </div>
      ))}
    </div>
  );
}
