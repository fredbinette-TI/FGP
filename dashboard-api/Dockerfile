# FGP Dashboard API — a SELF-CONTAINED image built from the `dashboard-api/`
# context (NOT the repo root), so it never disturbs the collector's root
# Dockerfile / build. There is no CD path wiring this image yet (a follow-up);
# `terraform apply` with enable_dashboard_api=true uses the placeholder image.
FROM node:20-slim AS build
WORKDIR /app

# Install all deps (incl. dev) to compile TypeScript. Prefer the lockfile;
# fall back to a plain install if it is ever absent.
COPY package*.json ./
RUN npm ci || npm install --no-audit --no-fund

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ---- runtime ----------------------------------------------------------------
FROM node:20-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app

# Production deps only.
COPY package*.json ./
RUN npm ci --omit=dev || npm install --omit=dev --no-audit --no-fund

COPY --from=build /app/dist ./dist

# Cloud Run sets $PORT; the app binds 0.0.0.0:$PORT.
ENV PORT=8080
EXPOSE 8080
CMD ["node", "dist/index.js"]
