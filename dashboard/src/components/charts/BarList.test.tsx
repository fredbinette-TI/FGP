import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { BarList } from './BarList';

const items = [
  { key: 'a', label: 'site1 × site2', value: 40 },
  { key: 'b', label: 'site1 × site3', value: 10 },
];

describe('BarList', () => {
  it('renders one row per item with formatted values', () => {
    render(<BarList items={items} ariaLabel="pairs" valueLabel="shared persons" />);
    const list = screen.getByRole('list', { name: 'pairs' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(screen.getByText('site1 × site2')).toBeInTheDocument();
    expect(screen.getByText('40')).toBeInTheDocument();
  });

  it('exposes each bar as an accessible meter with correct bounds', () => {
    render(<BarList items={items} ariaLabel="pairs" />);
    const meters = screen.getAllByRole('meter');
    expect(meters).toHaveLength(2);
    // The top bar's value scales against the max (itself).
    expect(meters[0]).toHaveAttribute('aria-valuenow', '40');
    expect(meters[0]).toHaveAttribute('aria-valuemax', '40');
  });

  it('renders nothing for empty data', () => {
    const { container } = render(<BarList items={[]} ariaLabel="pairs" />);
    expect(container.querySelector('ul')).toBeNull();
  });
});
