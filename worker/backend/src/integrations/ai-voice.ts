import { AI_VOICE_IDS, type AiVoiceId } from "../../../shared/contracts/integrations";
import { geminiReady } from "./gemini";
import { readIntegrationKey } from "./key-store";

/**
 * The named AI agents' keys. Which agent a call uses is the Talk to AI step's own choice (`AgentStep.provider`); this
 * file only says whether that agent has a key, and checks a key when the owner saves one.
 */

export const OPENAI_INTEGRATION_ID = "openai";
export const XAI_INTEGRATION_ID = "xai";

type Env0 = { CONFIG_DB: D1Database; OPERATOR_BOOTSTRAP_TOKEN?: string };

/** The saved key for OpenAI or xAI, or null. Sent only to that provider, only in a header. Never logged or returned. */
export async function realtimeKey(env: Env0, id: "openai" | "xai"): Promise<string | null> {
  const saved = await readIntegrationKey(env, id);
  return saved.kind === "key" ? saved.key : null;
}

/** True when this voice has a credential a call can use. */
export async function aiVoiceHasKey(env: Env0, id: AiVoiceId): Promise<boolean> {
  if (id === "gemini") return geminiReady(env);
  return (await realtimeKey(env, id)) !== null;
}

/** True when at least one AI agent has a key, so a Talk to AI step could open. */
export async function anyAiVoiceReady(env: Env0): Promise<boolean> {
  for (const id of AI_VOICE_IDS) if (await aiVoiceHasKey(env, id)) return true;
  return false;
}

export type RealtimeKeyCheck = { ok: true } | { ok: false; problem: "key_refused" | "model_missing" | "unreachable" | "rate_limited" };

/**
 * Asks the provider whether the key works: `GET /v1/models/{model}` with the key in the `Authorization` header. Nothing
 * else is sent and the response body is not kept. "Working" means only that this request succeeded, not that a call
 * has been carried.
 */
export async function checkRealtimeKey(
  id: "openai" | "xai",
  key: string,
  model: string,
  fetcher: typeof fetch = fetch,
): Promise<RealtimeKeyCheck> {
  const base = id === "openai" ? "https://api.openai.com/v1/models" : "https://api.x.ai/v1/models";
  const ask = async (url: string): Promise<Response | null> => {
    try {
      const answer = await fetcher(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${key}` },
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      await answer.body?.cancel().catch(() => undefined);
      return answer;
    } catch {
      return null;
    }
  };
  let response = await ask(`${base}/${encodeURIComponent(model)}`);
  // xAI may not list its voice models (or the -latest alias) under /v1/models. A 200 for the plain list still shows
  // the key works, and the call's own setup is the real check of the model.
  if (response?.status === 404 && id === "xai") response = await ask(base);
  if (!response) return { ok: false, problem: "unreachable" };
  if (response.ok) return { ok: true };
  if (response.status === 404) return { ok: false, problem: "model_missing" };
  if (response.status === 429) return { ok: false, problem: "rate_limited" };
  if (response.status === 400 || response.status === 401 || response.status === 403) return { ok: false, problem: "key_refused" };
  return { ok: false, problem: "unreachable" };
}
