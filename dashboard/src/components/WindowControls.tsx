import { useMemo, useState } from 'react';
import { formatIsoDate } from '../lib/format';

/**
 * Shared read-window control driving every section on the page. Emits a
 * `{ since, until }` pair of ISO-8601 timestamps; the page fans it out to each
 * endpoint.
 *
 * `MAX_WINDOW_DAYS` mirrors the server's `maxWindowDays` (92). It is a
 * client-side, UX-only pre-check: a too-wide span shows a message and does NOT
 * fire `onChange`, so we avoid a guaranteed 400 round-trip — but the SERVER
 * stays the enforcement point (this constant is a convenience, never authority).
 */
export const MAX_WINDOW_DAYS = 92;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface Window {
  since: string;
  until: string;
}

export interface WindowControlsProps {
  value: Window;
  onChange: (next: Window) => void;
}

/** Preset window lengths (days) offered as one-click buttons. */
const PRESETS = [7, 30, 90] as const;

/** `<input type="date">` value (`YYYY-MM-DD`, UTC) for an ISO timestamp. */
function toDateInput(iso: string): string {
  return formatIsoDate(iso);
}

/** Start-of-UTC-day ISO timestamp for a `YYYY-MM-DD` date-input value. */
function fromDateInput(value: string): string {
  return new Date(`${value}T00:00:00.000Z`).toISOString();
}

/** Whole-day span between two ISO timestamps. */
function spanDays(since: string, until: string): number {
  return (new Date(until).getTime() - new Date(since).getTime()) / DAY_MS;
}

export function WindowControls({ value, onChange }: WindowControlsProps) {
  // Local draft for the date inputs so a partially-typed range doesn't fire a
  // request on every keystroke; committed via Apply.
  const [draft, setDraft] = useState<Window>(value);
  const [message, setMessage] = useState<string | null>(null);

  // Reset the draft if the parent window changes underneath us (e.g. a preset
  // click). React's supported "derive state during render" pattern: compare the
  // incoming prop to the last one we synced and adjust in-render, no effect.
  const [syncedValue, setSyncedValue] = useState<Window>(value);
  if (value.since !== syncedValue.since || value.until !== syncedValue.until) {
    setSyncedValue(value);
    setDraft(value);
    setMessage(null);
  }

  const applyPreset = (days: number) => {
    const until = new Date();
    const since = new Date(until.getTime() - days * DAY_MS);
    setMessage(null);
    onChange({ since: since.toISOString(), until: until.toISOString() });
  };

  const commit = () => {
    if (new Date(draft.since).getTime() >= new Date(draft.until).getTime()) {
      setMessage('“Since” must be before “until”.');
      return;
    }
    const span = spanDays(draft.since, draft.until);
    if (span > MAX_WINDOW_DAYS) {
      setMessage(
        `Window is ${span.toFixed(0)} days; the maximum is ${MAX_WINDOW_DAYS}. Narrow the range.`,
      );
      return;
    }
    setMessage(null);
    onChange(draft);
  };

  const activePreset = useMemo(() => {
    const span = Math.round(spanDays(value.since, value.until));
    return PRESETS.find((p) => p === span) ?? null;
  }, [value.since, value.until]);

  return (
    <section className="window-controls" aria-label="Read window">
      <div className="window-controls__presets" role="group" aria-label="Window presets">
        {PRESETS.map((days) => (
          <button
            key={days}
            type="button"
            className={`btn${activePreset === days ? ' btn--active' : ''}`}
            aria-pressed={activePreset === days}
            onClick={() => applyPreset(days)}
          >
            {days}d
          </button>
        ))}
      </div>

      <div className="window-controls__range">
        <label className="window-controls__field">
          <span>Since</span>
          <input
            type="date"
            value={toDateInput(draft.since)}
            onChange={(e) =>
              setDraft((d) => ({ ...d, since: fromDateInput(e.target.value) }))
            }
          />
        </label>
        <label className="window-controls__field">
          <span>Until</span>
          <input
            type="date"
            value={toDateInput(draft.until)}
            onChange={(e) =>
              setDraft((d) => ({ ...d, until: fromDateInput(e.target.value) }))
            }
          />
        </label>
        <button type="button" className="btn" onClick={commit}>
          Apply
        </button>
      </div>

      {message ? (
        <p className="window-controls__message" role="alert">
          {message}
        </p>
      ) : null}
    </section>
  );
}
