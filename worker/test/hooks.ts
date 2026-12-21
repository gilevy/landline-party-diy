import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import worker from "../backend/src/index";

/**
 * Test-only probes published by api.ts when the binding YY_TEST_HOOKS is "1" (set only in vitest.config.ts).
 * api.ts exports none of these, so the production module graph does not export them (R6-19).
 */
export interface ApiTestHooks {
  beginPasswordCheck(ip?: string): boolean;
  endPasswordCheck(ip?: string): void;
  deviceLookupAddressCount(): number;
  resetDeviceLookups(): void;
  passwordVerificationCount(): number;
  resetPasswordVerificationCount(): void;
}

const TEST_HOOKS = Symbol.for("yada-diy.api-test-hooks");

export async function apiTestHooks(): Promise<ApiTestHooks> {
  const registry = globalThis as unknown as Record<symbol, ApiTestHooks | undefined>;
  if (!registry[TEST_HOOKS]) {
    // Hooks are installed on the first request that sees YY_TEST_HOOKS.
    const ctx = createExecutionContext();
    await worker.fetch(new Request("https://operators.invalid/v0/hooks-probe"), env, ctx);
    await waitOnExecutionContext(ctx);
  }
  const hooks = registry[TEST_HOOKS];
  if (!hooks) throw new Error("api test hooks are not installed");
  return hooks;
}
