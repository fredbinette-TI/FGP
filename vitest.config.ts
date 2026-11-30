import { defineConfig } from "vitest/config";

// The collector's own suite lives in test/. The dashboard-api and dashboard
// subpackages run their own suites (via the root posttest fan-out) with their
// own configs/environments, so they must not be collected here.
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
  },
});
