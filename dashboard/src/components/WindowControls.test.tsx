import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { WindowControls, MAX_WINDOW_DAYS } from './WindowControls';

const DAY_MS = 24 * 60 * 60 * 1000;
const baseValue = {
  since: '2026-01-01T00:00:00.000Z',
  until: '2026-01-31T00:00:00.000Z',
};

describe('WindowControls', () => {
  it('a preset emits a window of that many days', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<WindowControls value={baseValue} onChange={onChange} />);

    await user.click(screen.getByRole('button', { name: '7d' }));

    expect(onChange).toHaveBeenCalledTimes(1);
    const next = onChange.mock.calls[0][0];
    const span = (new Date(next.until).getTime() - new Date(next.since).getTime()) / DAY_MS;
    expect(Math.round(span)).toBe(7);
  });

  it('applies an in-range custom window on Apply', async () => {
    const onChange = vi.fn();
    render(<WindowControls value={baseValue} onChange={onChange} />);

    fireEvent.change(screen.getByLabelText('Since'), { target: { value: '2026-02-01' } });
    fireEvent.change(screen.getByLabelText('Until'), { target: { value: '2026-02-10' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0].since).toBe('2026-02-01T00:00:00.000Z');
  });

  it('shows a message and does NOT fire onChange when the span exceeds the max', () => {
    const onChange = vi.fn();
    render(<WindowControls value={baseValue} onChange={onChange} />);

    // A span comfortably beyond MAX_WINDOW_DAYS.
    fireEvent.change(screen.getByLabelText('Since'), { target: { value: '2026-01-01' } });
    fireEvent.change(screen.getByLabelText('Until'), { target: { value: '2026-06-01' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));

    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(String(MAX_WINDOW_DAYS));
  });

  it('rejects an inverted range (since after until)', () => {
    const onChange = vi.fn();
    render(<WindowControls value={baseValue} onChange={onChange} />);

    fireEvent.change(screen.getByLabelText('Since'), { target: { value: '2026-02-10' } });
    fireEvent.change(screen.getByLabelText('Until'), { target: { value: '2026-02-01' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));

    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });
});
