import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**", ".ossfix/**"],
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
