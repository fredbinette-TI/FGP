import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { AppShell } from './components/AppShell';
import { routes } from './routes';
import { ThemeProvider } from './theme/ThemeProvider';

/**
 * The <Routes> tree only — no Router. Kept separate from <App> so tests can
 * mount it under a <MemoryRouter> while production uses <BrowserRouter>.
 */
export function AppRoutes() {
  return (
    <Routes>
      <Route element={<AppShell />}>
        {routes.map((route) => (
          <Route key={route.path} path={route.path} element={route.element} />
        ))}
      </Route>
    </Routes>
  );
}

/** Full app: theme + router + shell composition. */
export function App() {
  return (
    <ThemeProvider>
      <BrowserRouter basename={import.meta.env.BASE_URL}>
        <AppRoutes />
      </BrowserRouter>
    </ThemeProvider>
  );
}
