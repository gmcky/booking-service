import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["src/tests/unit/**/*.test.ts"],
    setupFiles: ["./src/tests/setup.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/tests/**", "src/**/*.d.ts", "src/generated/**", "src/config/swagger.ts"],
      // Unit suite only; integration runs are not merged in. Measured
      // 58.72 / 56.17 / 50.49 / 59.07, floor set 5 points under.
      thresholds: { statements: 53, branches: 51, functions: 45, lines: 54 },
    },
  },
});
