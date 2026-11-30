import { PageScaffold } from '../components/PageScaffold';
import { useTheme } from '../theme/ThemeProvider';

export function Settings() {
  const { theme, toggleTheme } = useTheme();
  return (
    <PageScaffold
      title="Settings"
      description="Read-window defaults, API base, and theme toggle."
    >
      <div>
        <p className="panel__hint">
          Current theme: <strong>{theme}</strong>
        </p>
        <button type="button" className="btn" onClick={toggleTheme}>
          Toggle theme
        </button>
      </div>
    </PageScaffold>
  );
}
