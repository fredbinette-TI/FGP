import '@testing-library/jest-dom/vitest';
import { afterEach } from 'vitest';
import { cleanup } from '@testing-library/react';

// Unmount React trees and reset the document between tests so theme attributes
// and rendered shells don't leak across cases.
afterEach(() => {
  cleanup();
});
