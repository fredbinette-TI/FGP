# FGP Dashboard SPA — a SELF-CONTAINED image built from the `dashboard/` context
# (NOT the repo root), mirroring dashboard-api/Dockerfile so it never disturbs
# the collector's root Dockerfile / build. A multi-stage build: Vite compiles the
# SPA to a static `dist/`, then nginx serves it with an SPA history fallback
# (try_files -> /index.html) bound to Cloud Run's $PORT.
#
# Built SAME-ORIGIN: VITE_BASE=/ and VITE_API_BASE_URL unset, so the SPA calls
# `/api/...` on its own origin — the shared external HTTPS load balancer routes
# `/api/*` to the dashboard-api backend and everything else to this SPA backend
# (see infra/terraform/dashboard.tf). No CORS, no runtime API-base config.
FROM node:20-slim AS build
WORKDIR /app

# Install all deps (incl. dev) to build. Prefer the lockfile; fall back to a
# plain install if it is ever absent (mirrors dashboard-api/Dockerfile).
COPY package*.json ./
RUN npm ci || npm install --no-audit --no-fund

# Only the inputs `npm run build` (tsc -b && vite build) needs.
COPY tsconfig*.json ./
COPY vite.config.ts index.html ./
COPY src ./src

# Same-origin production build: base at root, API base left unset => `/api/...`.
ENV VITE_BASE=/
RUN npm run build

# ---- runtime ----------------------------------------------------------------
FROM nginx:1.27-alpine AS runtime

# The official nginx image renders *.template files in /etc/nginx/templates into
# /etc/nginx/conf.d at startup, substituting ONLY defined environment variables —
# so ${PORT} is filled while nginx's own $uri/$host are left intact.
COPY nginx.conf /etc/nginx/templates/default.conf.template

COPY --from=build /app/dist /usr/share/nginx/html

# Cloud Run injects $PORT; nginx listens on it (default 8080 for local runs).
ENV PORT=8080
EXPOSE 8080
