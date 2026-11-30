import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { TrendChart } from './TrendChart';

const labels = ['2026-01-01', '2026-01-02', '2026-01-03'];
const series = [
  { key: 'a', label: 'Series A', color: 'red', values: [1, 5, 3] },
  { key: 'b', label: 'Series B', color: 'blue', values: [2, 2, 2] },
];

describe('TrendChart', () => {
  it('renders one polyline per series with a point per value', () => {
    const { container } = render(<TrendChart labels={labels} series={series} />);
    const lines = container.querySelectorAll('polyline');
    expect(lines).toHaveLength(2);
    // 3 points per series → 6 dots.
    expect(container.querySelectorAll('circle')).toHaveLength(6);
  });

  it('exposes an accessible label (role=img)', () => {
    render(
      <TrendChart labels={labels} series={series} ariaLabel="daily persons" />,
    );
    expect(screen.getByRole('img', { name: 'daily persons' })).toBeInTheDocument();
  });

  it('renders nothing for empty data', () => {
    const { container } = render(<TrendChart labels={[]} series={[]} />);
    expect(container.querySelector('svg')).toBeNull();
  });
});
