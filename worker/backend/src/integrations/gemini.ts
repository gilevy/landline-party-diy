import { GEMINI_LIVE_MODEL_ALLOWLIST, type GeminiLiveModelId } from "../../../shared/contracts/capability";
import { geminiApiKey, geminiConfigured, geminiEphemeralToken } from "../provider/gemini-live";
import { readIntegrationKey } from "./key-store";

export const GEMINI_INTEGRATION_ID = "gemini";

/** The two Gemini credential fields every provider function reads. Never logged and never returned to a browser. */
export interface GeminiCredentialEnv {
  GEMINI_API_KEY?: string;
  GEMINI_EPHEMERAL_TOKEN?: string;
}

type Env0 = { CONFIG_DB: D1Database; OPERATOR_BOOTSTRAP_TOKEN?: string };

/** True when the Worker owner set a Gemini secret on the Worker itself. */
export function geminiServerSecret(env: unknown): boolean {
  return geminiConfigured(env);
}

/**
 * Which Gemini credential this Worker uses right now. A key saved in the dashboard takes over from the server's
 * `GEMINI_API_KEY`; the test-only `GEMINI_EPHEMERAL_TOKEN` still comes first, exactly as `providerCredential` orders
 * it. Pass the result to `providerCredential`, `geminiConfigured`, `geminiApiKey` or `openProviderSocket`.
 */
export async function geminiCredentialEnv(env: Env0): Promise<GeminiCredentialEnv> {
  const out: GeminiCredentialEnv = {};
  const token = geminiEphemeralToken(env);
  if (token !== null) out.GEMINI_EPHEMERAL_TOKEN = token;
  const saved = await readIntegrationKey(env, GEMINI_INTEGRATION_ID);
  if (saved.kind === "key") out.GEMINI_API_KEY = saved.key;
  else {
    const server = geminiApiKey(env);
    if (server !== null) out.GEMINI_API_KEY = server;
  }
  return out;
}

export async function geminiReady(env: Env0): Promise<boolean> {
  return geminiConfigured(await geminiCredentialEnv(env));
}

function checkModel(setting: unknown): GeminiLiveModelId {
  const value = typeof setting === "string" ? setting.trim() : "";
  return (GEMINI_LIVE_MODEL_ALLOWLIST as readonly string[]).includes(value) ? (value as GeminiLiveModelId) : GEMINI_LIVE_MODEL_ALLOWLIST[0];
}

export type GeminiCheck = { ok: true } | { ok: false; problem: "key_refused" | "model_missing" | "unreachable" | "rate_limited" };

/**
 * Asks Google whether the key can see this Worker's model: `GET models/{model}` with the key in a header, never in
 * the URL. Nothing else is sent and the response body is not kept. "Working" means only that this request succeeded.
 */
export async function checkGeminiKey(key: string, modelSetting: unknown, fetcher: typeof fetch = fetch): Promise<GeminiCheck> {
  const model = checkModel(modelSetting);
  let response: Response;
  try {
    response = await fetcher(`https://generativelanguage.googleapis.com/v1beta/models/${model}`, {
      method: "GET",
      headers: { "x-goog-api-key": key },
      // A redirect would carry the key header somewhere else. Google does not redirect this request.
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return { ok: false, problem: "unreachable" };
  }
  await response.body?.cancel().catch(() => undefined);
  if (response.ok) return { ok: true };
  if (response.status === 404) return { ok: false, problem: "model_missing" };
  if (response.status === 429) return { ok: false, problem: "rate_limited" };
  if (response.status === 400 || response.status === 401 || response.status === 403) return { ok: false, problem: "key_refused" };
  return { ok: false, problem: "unreachable" };
}
