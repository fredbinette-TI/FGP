import { type ReactNode } from 'react';

/**
 * A tiny, semantic, dependency-free data table — a `<table>` with a `<caption>`
 * so it is accessible and assertable under jsdom (queryable by its accessible
 * name). Reuses the existing `.ref-table` styling from the Methodology page
 * rather than introducing a parallel style. Used for the Domains page's
 * volume-tier table; kept generic so a later page can reuse it.
 */
export interface DataTableColumn<T> {
  key: string;
  header: string;
  render: (row: T) => ReactNode;
  /** Right-align numeric columns. */
  align?: 'left' | 'right';
}

export interface DataTableProps<T> {
  /** Accessible caption / table name. */
  caption: string;
  columns: DataTableColumn<T>[];
  rows: T[];
  rowKey: (row: T) => string;
  /** When true, the caption is present for AT but visually hidden. */
  captionHidden?: boolean;
}

export function DataTable<T>({
  caption,
  columns,
  rows,
  rowKey,
  captionHidden = false,
}: DataTableProps<T>) {
  return (
    <table className="ref-table data-table">
      <caption className={captionHidden ? 'sr-only' : 'data-table__caption'}>
        {caption}
      </caption>
      <thead>
        <tr>
          {columns.map((col) => (
            <th
              key={col.key}
              scope="col"
              style={col.align === 'right' ? { textAlign: 'right' } : undefined}
            >
              {col.header}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={rowKey(row)}>
            {columns.map((col) => (
              <td
                key={col.key}
                style={col.align === 'right' ? { textAlign: 'right' } : undefined}
              >
                {col.render(row)}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
