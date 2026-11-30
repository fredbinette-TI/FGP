import { NavLink, Outlet } from 'react-router-dom';
import { navRoutes } from '../routes';
import { useTheme } from '../theme/ThemeProvider';

/**
 * Persistent layout: sidebar nav (one <NavLink> per navigable route with active
 * styling), a top bar (product mark + title + theme toggle), and a <main> that
 * renders the active route via <Outlet/>. Stays mounted across route changes.
 */
export function AppShell() {
  const { theme, toggleTheme } = useTheme();

  return (
    <div className="app-shell">
      <aside className="app-sidebar">
        <div className="app-brand">
          <span className="app-brand__mark" aria-hidden="true">
            FG
          </span>
          <span>FGP</span>
        </div>
        <nav className="app-nav" aria-label="Primary">
          {navRoutes.map((route) => (
            <NavLink
              key={route.path}
              to={route.path}
              // Without `end`, "/" would match every path and stay active.
              end={route.path === '/'}
              className={({ isActive }) =>
                isActive ? 'nav-link nav-link--active' : 'nav-link'
              }
            >
              {route.label}
            </NavLink>
          ))}
        </nav>
      </aside>

      <div className="app-main">
        <header className="app-topbar">
          <span className="app-topbar__title">First-party Graph Panel</span>
          <button
            type="button"
            className="btn"
            onClick={toggleTheme}
            aria-label="Toggle theme"
          >
            {theme === 'dark' ? 'Dark' : 'Light'} theme
          </button>
        </header>
        <main className="app-content">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
