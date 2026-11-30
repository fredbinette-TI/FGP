import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import {
  ReportActions,
  toErasedSpec,
  type CsvSpec,
  type ReportActionsProps,
} from './ReportActions';

const WINDOW = { since: '2026-06-16T00:00:00.000Z', until: '2026-07-16T00:00:00.000Z' };

const CSV: CsvSpec<{ a: string }> = {
  filename: 'report.csv',
  columns: [{ header: 'a', value: (r) => r.a }],
  rows: [{ a: '1' }],
};

function renderBar(props: Partial<ReportActionsProps> = {}) {
  return render(
    <MemoryRouter initialEntries={['/cross-site']}>
      <ReportActions window={WINDOW} {...props} />
    </MemoryRouter>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL;
  delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL;
});

describe('ReportActions', () => {
  it('renders the three report actions (Copy link · Download CSV · Print)', () => {
    renderBar({ csv: toErasedSpec(CSV) });
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download CSV' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Print / Save as PDF' })).toBeInTheDocument();
  });

  it('omits the primary CSV button when no csv spec is given', () => {
    renderBar();
    expect(screen.queryByRole('button', { name: 'Download CSV' })).toBeNull();
  });

  it('Copy link writes a window-pinned absolute URL to a stubbed clipboard', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });

    renderBar({ event: 'purchase' });
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const url = writeText.mock.calls[0][0] as string;
    expect(url).toContain('/cross-site?since=2026-06-16');
    expect(url).toContain('event=purchase');
    // Button confirms the copy.
    expect(await screen.findByRole('button', { name: /Link copied/ })).toBeInTheDocument();
  });

  it('Download CSV triggers a client-side download', () => {
    const createObjectURL = vi.fn(() => 'blob:stub');
    (URL as unknown as { createObjectURL: unknown }).createObjectURL = createObjectURL;
    (URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = vi.fn();
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});

    renderBar({ csv: toErasedSpec(CSV) });
    fireEvent.click(screen.getByRole('button', { name: 'Download CSV' }));

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
  });

  it('Print calls a stubbed window.print', () => {
    const print = vi.fn();
    vi.stubGlobal('print', print);
    renderBar();
    fireEvent.click(screen.getByRole('button', { name: 'Print / Save as PDF' }));
    expect(print).toHaveBeenCalledTimes(1);
  });
});
