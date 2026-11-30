/// <reference types="vite/client" />

// `VITE_API_BASE_URL` is consumed by `src/lib/api.ts` (E6, cross-site value):
// unset ⇒ same-origin (`/api/...`), the production default. In local dev the
// Vite proxy (`VITE_API_PROXY`, see vite.config.ts) forwards `/api` to the API
// so the SPA stays same-origin and dodges the API's cross-origin denial.
interface ImportMetaEnv {
  readonly VITE_API_BASE_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
