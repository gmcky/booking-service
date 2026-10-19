import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import path from "path";

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    setupFiles: ["./src/tests/setup.ts"],
    globals: true,
    // Default 5s is too tight: on 2-4 core CI runners sharing CPU with other
    // jobs, PropertyForm's ~20-input typing test runs ~3s normally and stalls
    // well past 15s during CPU spikes, so the budget needs real headroom.
    testTimeout: 30000,
    exclude: ["**/e2e/**", "**/node_modules/**"],
  },
  resolve: {
    alias: { "@": path.resolve(__dirname, "./src") },
  },
});
