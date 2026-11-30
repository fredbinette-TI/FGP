import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Heatmap, type HeatmapCell } from './Heatmap';

const labels = ['shop', 'blog', 'news'];
const cells: HeatmapCell[] = [
  { row: 'shop', col: 'blog', value: 42 },
  { row: 'blog', col: 'news', value: 7 },
];

describe('Heatmap', () => {
  it('renders an accessible SVG matrix with a full grid of cells', () => {
    render(<Heatmap labels={labels} cells={cells} ariaLabel="overlap" valueLabel="shared persons" />);
    const svg = screen.getByRole('img', { name: 'overlap' });
    // n × n cells (each a <rect> with a <title>).
    expect(svg.querySelectorAll('rect')).toHaveLength(labels.length * labels.length);
  });

  it('labels each axis tick and gives filled cells an accessible per-cell title', () => {
    render(<Heatmap labels={labels} cells={cells} ariaLabel="overlap" valueLabel="shared persons" />);
    // Row + column headers both render their domain label (2 occurrences each).
    expect(screen.getAllByText('shop')).toHaveLength(2);
    // A populated cell exposes its value + unit via <title> (symmetric lookup).
    expect(screen.getByText('shop × blog: 42 shared persons')).toBeInTheDocument();
    // The diagonal (a site with itself) is a self cell, never a value.
    expect(screen.getByText('shop (self)')).toBeInTheDocument();
    // A pair with no shared persons is blank, not fabricated.
    expect(screen.getByText('shop × news: no shared persons')).toBeInTheDocument();
  });

  it('renders nothing when there are no labels', () => {
    const { container } = render(<Heatmap labels={[]} cells={[]} ariaLabel="overlap" />);
    expect(container.querySelector('svg')).toBeNull();
  });
});
