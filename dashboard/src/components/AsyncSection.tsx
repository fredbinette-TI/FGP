import { type ReactNode } from 'react';
import { ApiError } from '../lib/api';

/**
 * Uniform loading / error / empty wrapper for a data section, so every section
 * on the page handles the same three non-happy states the same way (and a
 * failed heavy view never renders a blank card or an infinite spinner — see the
 * 502-degrade risk in the E6 plan).
 *
 *  - `loading` ⇒ a labelled spinner (`role="status"`).
 *  - `error`   ⇒ a message + Retry button (`role="alert"`); an {@link ApiError}
 *    502/503 is framed as "upstream unavailable", a 400 as a bad request.
 *  - `isEmpty` ⇒ the empty-state text.
 *  - otherwise ⇒ `children`.
 */
export interface AsyncSectionProps {
  loading: boolean;
  error: Error | null;
  /** True when the request succeeded but returned nothing to show. */
  isEmpty?: boolean;
  /** Retry handler (the section's `reload`). */
  onRetry?: () => void;
  /** Message shown on the empty path. */
  emptyMessage?: string;
  children: ReactNode;
}

/** Human-readable framing for an error, distinguishing upstream from client. */
function describeError(error: Error): string {
  if (error instanceof ApiError) {
    if (error.status === 0) {
      return 'Could not reach the API (network or CORS). Check that the dashboard API is running.';
    }
    if (error.status >= 500) {
      return `Upstream unavailable — ${error.message}`;
    }
    if (error.status === 400) {
      return `Bad request — ${error.message}`;
    }
    return error.message;
  }
  return error.message || 'Something went wrong.';
}

export function AsyncSection({
  loading,
  error,
  isEmpty = false,
  onRetry,
  emptyMessage = 'No data for this window.',
  children,
}: AsyncSectionProps) {
  if (loading) {
    return (
      <div className="async async--loading" role="status" aria-live="polite">
        <span className="async__spinner" aria-hidden="true" />
        <span>Loading…</span>
      </div>
    );
  }

  if (error) {
    return (
      <div className="async async--error" role="alert">
        <p className="async__message">{describeError(error)}</p>
        {onRetry ? (
          <button type="button" className="btn" onClick={onRetry}>
            Retry
          </button>
        ) : null}
      </div>
    );
  }

  if (isEmpty) {
    return (
      <div className="async async--empty">
        <p className="async__message">{emptyMessage}</p>
      </div>
    );
  }

  return <>{children}</>;
}
