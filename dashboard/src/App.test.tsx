import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AppRoutes } from './App';
import { ThemeProvider } from './theme/ThemeProvider';
import { routes, navRoutes } from './routes';

// The Overview + Domains pages fetch on mount; stub fetch to return empty rows
// so these shell/routing tests settle into empty states rather than attempting
// a real network request. Content assertions live in the per-page specs.
beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ window: { since: 's', until: 'u' }, rows: [] }),
    })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderAt(path: string) {
  return render(
    <ThemeProvider>
      <MemoryRouter initialEntries={[path]}>
        <AppRoutes />
      </MemoryRouter>
    </ThemeProvider>,
  );
}

describe('routing / shell', () => {
  it('renders each navigable route heading at its path', () => {
    for (const route of navRoutes) {
      const { unmount } = renderAt(route.path);
      expect(
        screen.getByRole('heading', { level: 1, name: route.title }),
      ).toBeInTheDocument();
      unmount();
    }
  });

  it('renders the Not-found route for an unknown path', () => {
    renderAt('/nope-does-not-exist');
    expect(
      screen.getByRole('heading', { level: 1, name: 'Not found' }),
    ).toBeInTheDocument();
  });

  it('exposes exactly one sidebar nav link per navigable route', () => {
    renderAt('/');
    const nav = screen.getByRole('navigation', { name: 'Primary' });
    const links = within(nav).getAllByRole('link');
    expect(links).toHaveLength(navRoutes.length);
    for (const route of navRoutes) {
      expect(within(nav).getByRole('link', { name: route.label })).toBeInTheDocument();
    }
  });

  it('navigating a nav link updates the active link and the outlet content', async () => {
    const user = userEvent.setup();
    renderAt('/');

    // Overview is active at the root.
    expect(screen.getByRole('heading', { level: 1, name: 'Overview' })).toBeInTheDocument();

    const nav = screen.getByRole('navigation', { name: 'Primary' });
    await user.click(within(nav).getByRole('link', { name: 'Consent & privacy' }));

    // Outlet swapped to the new page...
    expect(
      screen.getByRole('heading', { level: 1, name: 'Consent & privacy' }),
    ).toBeInTheDocument();
    // ...and the clicked link is marked active (NavLink sets aria-current).
    expect(within(nav).getByRole('link', { name: 'Consent & privacy' })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  it('keeps the AppShell (sidebar + top bar) mounted across route changes', async () => {
    const user = userEvent.setup();
    renderAt('/');

    expect(screen.getByRole('navigation', { name: 'Primary' })).toBeInTheDocument();
    expect(screen.getByText('First-party Graph Panel')).toBeInTheDocument();

    const nav = screen.getByRole('navigation', { name: 'Primary' });
    await user.click(within(nav).getByRole('link', { name: 'Domains' }));

    // Shell chrome persists after navigation.
    expect(screen.getByRole('navigation', { name: 'Primary' })).toBeInTheDocument();
    expect(screen.getByText('First-party Graph Panel')).toBeInTheDocument();
  });

  it('flips the theme from the top-bar toggle without unmounting the shell', async () => {
    const user = userEvent.setup();
    renderAt('/');

    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    await user.click(screen.getByRole('button', { name: 'Toggle theme' }));

    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    // Shell still present after the toggle.
    expect(screen.getByRole('navigation', { name: 'Primary' })).toBeInTheDocument();
  });

  it('covers all 13 routes in the table (12 navigable + 1 catch-all)', () => {
    expect(routes).toHaveLength(13);
  });
});
