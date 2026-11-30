import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider, useTheme } from './ThemeProvider';

function Probe() {
  const { theme, toggleTheme } = useTheme();
  return (
    <button type="button" onClick={toggleTheme}>
      theme:{theme}
    </button>
  );
}

describe('ThemeProvider', () => {
  it('defaults to dark and reflects it onto <html data-theme> on mount', () => {
    render(
      <ThemeProvider>
        <Probe />
      </ThemeProvider>,
    );
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(screen.getByRole('button')).toHaveTextContent('theme:dark');
  });

  it('toggle flips the data-theme attribute', async () => {
    const user = userEvent.setup();
    render(
      <ThemeProvider>
        <Probe />
      </ThemeProvider>,
    );

    await user.click(screen.getByRole('button'));

    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(screen.getByRole('button')).toHaveTextContent('theme:light');
  });

  it('throws if useTheme is used outside a provider', () => {
    // Rendering the bare probe without a provider should throw.
    expect(() => render(<Probe />)).toThrow(/ThemeProvider/);
  });
});
