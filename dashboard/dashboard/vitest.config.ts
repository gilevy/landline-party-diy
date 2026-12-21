import { fileURLToPath, URL } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

/**
 * Dashboard checks use a `.check.ts` suffix so the Server-owned root Vitest
 * config, which collects `*.test.*` and `*.spec.*`, does not run this UI suite.
 */
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  server: {
    fs: {
      allow: [
        fileURLToPath(new URL(".", import.meta.url)),
        fileURLToPath(new URL("../shared", import.meta.url)),
        fileURLToPath(new URL("../fixtures", import.meta.url)),
      ],
    },
  },
  test: {
    environment: "jsdom",
    include: ["test/**/*.check.ts", "test/**/*.check.tsx"],
    setupFiles: ["./test/setup.ts"],
    css: false,
    testTimeout: 15_000,
  },
});
