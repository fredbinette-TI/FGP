import type { ReactElement } from 'react';
import { Overview } from './pages/Overview';
import { Realtime } from './pages/Realtime';
import { PersonExplorer } from './pages/PersonExplorer';
import { IdentityResolution } from './pages/IdentityResolution';
import { CrossSiteValue } from './pages/CrossSiteValue';
import { Leads } from './pages/Leads';
import { PixelHealth } from './pages/PixelHealth';
import { Sites } from './pages/Sites';
import { Consent } from './pages/Consent';
import { DataQuality } from './pages/DataQuality';
import { Methodology } from './pages/Methodology';
import { Settings } from './pages/Settings';
import { NotFound } from './pages/NotFound';

export interface AppRoute {
  /** React Router path (`*` is the catch-all 404). */
  path: string;
  /** Sidebar nav label. */
  label: string;
  /** Human title for the page/document. */
  title: string;
  /** Element rendered inside the shell's <Outlet/>. */
  element: ReactElement;
  /** Whether the route appears in the sidebar (the 404 does not). */
  nav: boolean;
}

/**
 * Single source of truth for the route table. Drives the sidebar nav, the
 * <Route> tree, and the tests, so navigation and routing can never drift.
 */
export const routes: AppRoute[] = [
  { path: '/', label: 'Overview', title: 'Overview', element: <Overview />, nav: true },
  {
    path: '/realtime',
    label: 'Realtime activity',
    title: 'Realtime activity',
    element: <Realtime />,
    nav: true,
  },
  {
    path: '/people',
    label: 'Person Explorer',
    title: 'Person Explorer',
    element: <PersonExplorer />,
    nav: true,
  },
  {
    path: '/identities',
    label: 'Identity resolution',
    title: 'Identity resolution',
    element: <IdentityResolution />,
    nav: true,
  },
  {
    path: '/cross-site',
    label: 'Cross-site value',
    title: 'Cross-site value',
    element: <CrossSiteValue />,
    nav: true,
  },
  {
    path: '/sites',
    label: 'Domains',
    title: 'Domains',
    element: <Sites />,
    nav: true,
  },
  {
    path: '/leads',
    label: 'Leads',
    title: 'Leads',
    element: <Leads />,
    nav: true,
  },
  {
    path: '/pixel-health',
    label: 'Pixel health',
    title: 'Pixel health',
    element: <PixelHealth />,
    nav: true,
  },
  {
    path: '/consent',
    label: 'Consent & privacy',
    title: 'Consent & privacy',
    element: <Consent />,
    nav: true,
  },
  {
    path: '/data-quality',
    label: 'Data quality',
    title: 'Data quality',
    element: <DataQuality />,
    nav: true,
  },
  {
    path: '/methodology',
    label: 'Methodology',
    title: 'Methodology',
    element: <Methodology />,
    nav: true,
  },
  {
    path: '/settings',
    label: 'Settings',
    title: 'Settings',
    element: <Settings />,
    nav: true,
  },
  { path: '*', label: 'Not found', title: 'Not found', element: <NotFound />, nav: false },
];

/** Routes shown in the sidebar (everything except the 404 catch-all). */
export const navRoutes: AppRoute[] = routes.filter((route) => route.nav);
