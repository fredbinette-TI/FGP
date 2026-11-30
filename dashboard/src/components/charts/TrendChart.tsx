import { formatCompact, formatDay, formatNumber } from '../../lib/format';

/**
 * A small, pure, dependency-free line chart drawn as inline SVG (no charting
 * library — keeps the bundle lean and renders/asserts cleanly under jsdom, which
 * has no canvas). Data in → marks out: one polyline per series, one `<circle>`
 * per point, themed via the CSS custom properties. The `<svg>` carries
 * `role="img"` + an `aria-label` summarising the series so it is both accessible
 * and assertable in tests.
 */
export interface TrendSeries {
  key: string;
  label: string;
  /** Stroke colour (a CSS value / custom-property reference). */
  color: string;
  values: number[];
}

export interface TrendChartProps {
  /** X-axis labels (one per point); typically day strings. */
  labels: string[];
  series: TrendSeries[];
  /** Accessible summary; falls back to a generated one. */
  ariaLabel?: string;
  height?: number;
  width?: number;
}

const PADDING = { top: 12, right: 12, bottom: 24, left: 40 };

export function TrendChart({
  labels,
  series,
  ariaLabel,
  height = 220,
  width = 640,
}: TrendChartProps) {
  const pointCount = labels.length;

  // Guard: nothing to plot (parent normally renders an empty state instead).
  if (pointCount === 0 || series.length === 0) {
    return null;
  }

  const innerW = width - PADDING.left - PADDING.right;
  const innerH = height - PADDING.top - PADDING.bottom;

  const maxValue = Math.max(
    1,
    ...series.flatMap((s) => s.values).filter((v) => Number.isFinite(v)),
  );

  // X for point index i; a single point sits at the left edge.
  const xFor = (i: number) =>
    PADDING.left + (pointCount === 1 ? 0 : (i / (pointCount - 1)) * innerW);
  const yFor = (v: number) => PADDING.top + innerH - (v / maxValue) * innerH;

  const label =
    ariaLabel ??
    `Trend of ${series.map((s) => s.label).join(', ')} over ${pointCount} days`;

  // Sparse x-axis ticks: first, middle, last (avoids overlap on wide windows).
  const tickIndices = Array.from(
    new Set([0, Math.floor((pointCount - 1) / 2), pointCount - 1]),
  );

  return (
    <svg
      className="trend-chart"
      role="img"
      aria-label={label}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
    >
      {/* Baseline + max gridlines. */}
      <line
        x1={PADDING.left}
        y1={PADDING.top}
        x2={PADDING.left}
        y2={PADDING.top + innerH}
        className="trend-chart__axis"
      />
      <line
        x1={PADDING.left}
        y1={PADDING.top + innerH}
        x2={width - PADDING.right}
        y2={PADDING.top + innerH}
        className="trend-chart__axis"
      />
      <text x={4} y={PADDING.top + 4} className="trend-chart__tick">
        {formatCompact(maxValue)}
      </text>
      <text x={4} y={PADDING.top + innerH} className="trend-chart__tick">
        0
      </text>

      {/* X ticks. */}
      {tickIndices.map((i) => (
        <text
          key={`tick-${i}`}
          x={xFor(i)}
          y={height - 6}
          className="trend-chart__tick"
          textAnchor={i === 0 ? 'start' : i === pointCount - 1 ? 'end' : 'middle'}
        >
          {formatDay(labels[i])}
        </text>
      ))}

      {series.map((s) => {
        const points = s.values.map((v, i) => `${xFor(i)},${yFor(v)}`).join(' ');
        return (
          <g key={s.key} data-series={s.key}>
            <polyline
              className="trend-chart__line"
              points={points}
              fill="none"
              stroke={s.color}
            />
            {s.values.map((v, i) => (
              <circle
                key={`${s.key}-${i}`}
                className="trend-chart__dot"
                cx={xFor(i)}
                cy={yFor(v)}
                r={2.5}
                fill={s.color}
              >
                <title>{`${s.label} · ${formatDay(labels[i])}: ${formatNumber(v)}`}</title>
              </circle>
            ))}
          </g>
        );
      })}
    </svg>
  );
}
