import { type ReactNode } from 'react';
import { useDocumentTitle } from '../lib/useDocumentTitle';

interface PageScaffoldProps {
  title: string;
  description?: string;
  children?: ReactNode;
}

/**
 * Thin, data-less page scaffold: a distinct heading + a placeholder panel.
 * Every stub page renders through this so pages stay one-liners until E4+
 * wires real data.
 */
export function PageScaffold({ title, description, children }: PageScaffoldProps) {
  useDocumentTitle(title);

  return (
    <section className="page">
      <h1 className="page__title">{title}</h1>
      {description ? <p className="page__desc">{description}</p> : null}
      <div className="panel panel--placeholder">
        {children ?? (
          <p className="panel__hint">Data wiring lands in a follow-up (E4+).</p>
        )}
      </div>
    </section>
  );
}
