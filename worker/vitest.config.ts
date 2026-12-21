import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Never reach a deployed resource from tests. The AI binding is replaced by a synthetic fake in the TTS tests;
      // R2 (TTS_CACHE, CALL_CAPTURE, FIRMWARE) and D1 are local miniflare simulators.
      remoteBindings: false,
      miniflare: {
        bindings: {
          // Pinned here so a developer's gitignored .dev.vars (which points OPERATOR_ORIGIN at the local dashboard)
          // cannot change what the suite tests.
          OPERATOR_ORIGIN: "https://operators.invalid",
          GEMINI_API_KEY: "local-test-api-key",
          GEMINI_EPHEMERAL_TOKEN: "local-test-ephemeral-token",
          // Synthetic placeholder, at least 32 bytes so setup and reset accept it.
          OPERATOR_BOOTSTRAP_TOKEN: "local-test-bootstrap-token-0123456789abcdef",
          // Publishes test-only probes from api.ts on a global symbol. No wrangler config sets this.
          YY_TEST_HOOKS: "1",
        },
      },
    }),
  ],
  test: {
    maxWorkers: 4,
    testTimeout: 50_000,
    setupFiles: ["./test/setup.ts"],
  },
});
