import { formatNumber } from '../../lib/format';

/**
 * A ranked horizontal bar list drawn as inline SVG bars behind a label/value
 * row — used for the co-visitation site pairs (A/B), the assisted-lead journeys,
 * and the cross-site reach distribution (confidence). Pure and dependency-free
 * (see TrendChart's rationale); each row is a labelled `<li>` and the list has an
 * `aria-label`, so it is accessible and assertable under jsdom.
 */
export interface BarItem {
  /** Stable React key. */
  key: string;
  /** Row label (e.g. a site pair, or "N sites"). */
  label: string;
  value: number;
  /** Optional secondary text shown under the label. */
  sublabel?: string;
}

export interface BarListProps {
  items: BarItem[];
  ariaLabel: string;
  /** Value-column heading (e.g. "shared persons"). */
  valueLabel?: string;
  /** Bar fill colour (CSS value / custom-property reference). */
  color?: string;
}

export function BarList({
  items,
  ariaLabel,
  valueLabel,
  color = 'var(--accent)',
}: BarListProps) {
  if (items.length === 0) return null;

  const max = Math.max(1, ...items.map((it) => (Number.isFinite(it.value) ? it.value : 0)));

  return (
    <ul className="bar-list" aria-label={ariaLabel}>
      {items.map((it) => {
        const pct = Math.max(0, Math.min(100, (it.value / max) * 100));
        return (
          <li key={it.key} className="bar-list__row">
            <div className="bar-list__head">
              <span className="bar-list__label">{it.label}</span>
              <span className="bar-list__value" title={valueLabel}>
                {formatNumber(it.value)}
              </span>
            </div>
            {it.sublabel ? (
              <span className="bar-list__sublabel">{it.sublabel}</span>
            ) : null}
            <div
              className="bar-list__track"
              role="meter"
              aria-valuenow={it.value}
              aria-valuemin={0}
              aria-valuemax={max}
              aria-label={`${it.label}${valueLabel ? ` — ${valueLabel}` : ''}`}
            >
              <div
                className="bar-list__fill"
                style={{ width: `${pct}%`, background: color }}
              />
            </div>
          </li>
        );
      })}
    </ul>
  );
}
