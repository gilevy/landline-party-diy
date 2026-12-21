import { integrationForInstance } from "../../../shared/contracts/integrations";
import { geminiApiKey } from "../provider/gemini-live";
import { GEMINI_INTEGRATION_ID, checkGeminiKey, geminiServerSecret } from "./gemini";
import { readIntegrationFields, readIntegrationKey } from "./key-store";
import { TWILIO_INTEGRATION_ID, checkTwilioAccount } from "./twilio";
import { WEBHOOK_INTEGRATION_ID, checkWebhook, webhookTarget } from "./webhook";
import { SIP_INTEGRATION_ID, checkSipLine, savedSipLine } from "./sip";
import { OPENAI_INTEGRATION_ID, XAI_INTEGRATION_ID, checkRealtimeKey } from "./ai-voice";
import { realtimeModel } from "../provider/realtime";
import { GOOGLE_CALENDAR_INTEGRATION_ID, checkGoogleCalendar, savedGoogle } from "./google-calendar";

/**
 * Each available integration's check, behind one shape, so the routes in `http/integrations.ts` name no provider.
 * A check runs against what is in use right now: the saved key or fields first, else a server secret where the
 * integration has one. It returns a fixed problem code, never a provider's own words.
 */

export type AdapterCheck = { ok: true } | { ok: false; problem: string };
/** `nothing` means there is nothing to check: no saved fields and no server secret, or saved fields that cannot be read. */
export type AdapterRun = { ran: false } | { ran: true; fromSaved: boolean; result: AdapterCheck };

interface AdapterEnv {
  CONFIG_DB: D1Database;
  OPERATOR_BOOTSTRAP_TOKEN?: string;
  GEMINI_LIVE_MODEL?: string;
}

export interface IntegrationAdapter {
  /** True when the Worker owner set a secret for it on the Worker itself. */
  serverSecret(env: unknown): boolean;
  /** `integrationId` is the entry's own id, or one of its instances for an entry that allows several. */
  check(env: AdapterEnv, integrationId: string): Promise<AdapterRun>;
}

const gemini: IntegrationAdapter = {
  serverSecret: geminiServerSecret,
  async check(env) {
    const saved = await readIntegrationKey(env, GEMINI_INTEGRATION_ID);
    const key = saved.kind === "key" ? saved.key : saved.kind === "none" ? geminiApiKey(env) : null;
    if (!key) return { ran: false };
    return { ran: true, fromSaved: saved.kind === "key", result: await checkGeminiKey(key, env.GEMINI_LIVE_MODEL) };
  },
};

/** OpenAI and xAI: a key saved in the dashboard, checked against the model this Worker would ask for. */
function realtimeAdapter(id: "openai" | "xai"): IntegrationAdapter {
  return {
    serverSecret: () => false,
    async check(env) {
      const saved = await readIntegrationKey(env, id);
      if (saved.kind !== "key") return { ran: false };
      return { ran: true, fromSaved: true, result: await checkRealtimeKey(id, saved.key, realtimeModel(id, env)) };
    },
  };
}

const twilio: IntegrationAdapter = {
  serverSecret: () => false,
  async check(env) {
    const saved = await readIntegrationFields(env, TWILIO_INTEGRATION_ID);
    if (saved.kind !== "fields") return { ran: false };
    const { accountSid, callerNumber } = saved.settings;
    const { authToken } = saved.secrets;
    if (!accountSid || !callerNumber || !authToken) return { ran: false };
    return { ran: true, fromSaved: true, result: await checkTwilioAccount({ accountSid, authToken, callerNumber }) };
  },
};

const webhook: IntegrationAdapter = {
  serverSecret: () => false,
  async check(env) {
    const target = await webhookTarget(env);
    if (!target) return { ran: false };
    return { ran: true, fromSaved: true, result: await checkWebhook(target) };
  },
};

const sip: IntegrationAdapter = {
  serverSecret: () => false,
  async check(env, lineId) {
    const line = await savedSipLine(env, lineId);
    if (!line) return { ran: false };
    return { ran: true, fromSaved: true, result: await checkSipLine(line) };
  },
};

const googleCalendar: IntegrationAdapter = {
  serverSecret: () => false,
  async check(env) {
    const saved = await savedGoogle(env);
    if (!saved) return { ran: false };
    // Saved but not signed in yet: nothing to ask Google, and the card says to connect.
    if (!saved.refreshToken) return { ran: true, fromSaved: true, result: { ok: false, problem: "not_connected" } };
    return { ran: true, fromSaved: true, result: await checkGoogleCalendar({ ...saved.client, refreshToken: saved.refreshToken }) };
  },
};

const ADAPTERS: Record<string, IntegrationAdapter> = {
  [GOOGLE_CALENDAR_INTEGRATION_ID]: googleCalendar,
  [SIP_INTEGRATION_ID]: sip,
  [GEMINI_INTEGRATION_ID]: gemini,
  [OPENAI_INTEGRATION_ID]: realtimeAdapter(OPENAI_INTEGRATION_ID),
  [XAI_INTEGRATION_ID]: realtimeAdapter(XAI_INTEGRATION_ID),
  [TWILIO_INTEGRATION_ID]: twilio,
  [WEBHOOK_INTEGRATION_ID]: webhook,
};

export function adapterFor(integrationId: string): IntegrationAdapter | undefined {
  const entry = integrationForInstance(integrationId);
  return entry ? ADAPTERS[entry.id] : undefined;
}
