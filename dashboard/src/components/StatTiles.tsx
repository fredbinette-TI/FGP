import { type ReactNode } from 'react';

/**
 * A KPI tile row. Each tile is a labelled value with an optional caption; the
 * group is a `<dl>` so the label/value pairing is semantic and assertable.
 */
export interface StatTile {
  key: string;
  label: string;
  value: ReactNode;
  /** Small caption under the value (e.g. a caveat or unit). */
  caption?: string;
}

export interface StatTilesProps {
  tiles: StatTile[];
  ariaLabel?: string;
}

export function StatTiles({ tiles, ariaLabel = 'Key metrics' }: StatTilesProps) {
  return (
    <dl className="stat-tiles" aria-label={ariaLabel}>
      {tiles.map((tile) => (
        <div key={tile.key} className="stat-tile">
          <dt className="stat-tile__label">{tile.label}</dt>
          <dd className="stat-tile__value">{tile.value}</dd>
          {tile.caption ? (
            <p className="stat-tile__caption">{tile.caption}</p>
          ) : null}
        </div>
      ))}
    </dl>
  );
}
