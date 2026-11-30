import { useEffect } from 'react';

/**
 * Set `document.title` to `<title> · FGP` for as long as a page is mounted.
 * Extracted from PageScaffold so content pages (e.g. Methodology) that render
 * their own layout still title themselves the same DRY way.
 */
export function useDocumentTitle(title: string): void {
  useEffect(() => {
    document.title = `${title} · FGP`;
  }, [title]);
}
