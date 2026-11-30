import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { Tabs } from './Tabs';

const TABS = [
  { id: 'a', label: 'Alpha', panel: <p>Alpha panel</p> },
  { id: 'b', label: 'Beta', panel: <p>Beta panel</p> },
  { id: 'c', label: 'Gamma', panel: <p>Gamma panel</p> },
];

function renderTabs(initialEntries: string[] = ['/'], defaultTabId?: string) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <Tabs tabs={TABS} defaultTabId={defaultTabId} ariaLabel="Sections" />
    </MemoryRouter>,
  );
}

describe('Tabs', () => {
  it('renders an ARIA tablist with one tab per definition', () => {
    renderTabs();
    const list = screen.getByRole('tablist', { name: 'Sections' });
    expect(within(list).getAllByRole('tab')).toHaveLength(3);
  });

  it('selects the first tab by default and shows only its panel', () => {
    renderTabs();
    expect(screen.getByRole('tab', { name: 'Alpha' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel', { name: 'Alpha' })).toBeInTheDocument();
    // The inactive panels are hidden (their content not rendered).
    expect(screen.queryByText('Beta panel')).toBeNull();
  });

  it('honours a defaultTabId', () => {
    renderTabs(['/'], 'b');
    expect(screen.getByRole('tab', { name: 'Beta' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('Beta panel')).toBeInTheDocument();
  });

  it('reads the initial tab from the ?tab= query param', () => {
    renderTabs(['/?tab=c']);
    expect(screen.getByRole('tab', { name: 'Gamma' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('Gamma panel')).toBeInTheDocument();
  });

  it('switches the active tab and panel on click', async () => {
    const user = userEvent.setup();
    renderTabs();
    await user.click(screen.getByRole('tab', { name: 'Beta' }));
    expect(screen.getByRole('tab', { name: 'Beta' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('Beta panel')).toBeInTheDocument();
    expect(screen.queryByText('Alpha panel')).toBeNull();
  });

  it('wires roving tabindex (only the selected tab is in the tab order)', () => {
    renderTabs();
    expect(screen.getByRole('tab', { name: 'Alpha' })).toHaveAttribute('tabindex', '0');
    expect(screen.getByRole('tab', { name: 'Beta' })).toHaveAttribute('tabindex', '-1');
  });

  it('navigates with Arrow / Home / End keys', async () => {
    const user = userEvent.setup();
    renderTabs();
    const alpha = screen.getByRole('tab', { name: 'Alpha' });
    alpha.focus();

    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('tab', { name: 'Beta' })).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{ArrowLeft}');
    expect(screen.getByRole('tab', { name: 'Alpha' })).toHaveAttribute('aria-selected', 'true');

    // Wraps left from the first tab to the last.
    await user.keyboard('{ArrowLeft}');
    expect(screen.getByRole('tab', { name: 'Gamma' })).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{Home}');
    expect(screen.getByRole('tab', { name: 'Alpha' })).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{End}');
    expect(screen.getByRole('tab', { name: 'Gamma' })).toHaveAttribute('aria-selected', 'true');
  });

  it('links each tab to its panel via aria-controls / aria-labelledby', () => {
    renderTabs();
    const tab = screen.getByRole('tab', { name: 'Alpha' });
    const panel = screen.getByRole('tabpanel', { name: 'Alpha' });
    expect(tab.getAttribute('aria-controls')).toBe(panel.id);
    expect(panel.getAttribute('aria-labelledby')).toBe(tab.id);
  });
});
