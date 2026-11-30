import { describe, it, expect } from 'vitest';
import { routes, navRoutes } from './routes';

describe('route table integrity', () => {
  it('has exactly 13 entries', () => {
    expect(routes).toHaveLength(13);
  });

  it('has unique paths', () => {
    const paths = routes.map((r) => r.path);
    expect(new Set(paths).size).toBe(paths.length);
  });

  it('has unique labels', () => {
    const labels = routes.map((r) => r.label);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it('has exactly one catch-all (404) route', () => {
    expect(routes.filter((r) => r.path === '*')).toHaveLength(1);
  });

  it('exposes 12 navigable routes in the sidebar (404 excluded)', () => {
    expect(navRoutes).toHaveLength(12);
    expect(navRoutes.every((r) => r.path !== '*')).toBe(true);
  });
});
