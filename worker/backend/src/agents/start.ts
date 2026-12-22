import { checkAddress } from "../../../shared/schema/address";
import { normalizeKey, readIntegrationFields, removeIntegrationKey, saveIntegrationFields } from "../integrations/key-store";
import { sendWebhook, webhookPhoneName } from "../integrations/webhook";
import { ownHost } from "../step-webhooks";

/**
 * Starting a personal agent, so that it joins a call. How an agent is started is its own setting, and nothing about the
 * call depends on it: today that is a webhook with a key, which Grok Bot's routines take. An agent that starts another
 * way needs another `kind` here, and nothing else.
 *
 * The address and the key are sealed like the keys on the Integrations page, because the Worker has to send them. They
 * are never shown again.
 */

type StartKind = "webhook";

const credentialId = (agentId: string) => `agent_start_${agentId}`;

/** False when the address or the key is not usable. Null when the Worker has no secret to seal them with. */
export async function saveStart(env: Env, agentId: string, input: { url: unknown; key: unknown }, savedBy: string): Promise<boolean | null> {
  const address = typeof input.url === "string" ? checkAddress(input.url.trim(), "https", ownHost(env)) : null;
  const key = normalizeKey(input.key);
  if (!address?.ok || key === null) return false;
  const kind: StartKind = "webhook";
  const saved = await saveIntegrationFields(env, credentialId(agentId), { url: address.url.href, key }, { kind }, savedBy);
  return saved ? true : null;
}

export async function removeStart(env: Env, agentId: string): Promise<void> {
  await removeIntegrationKey(env, credentialId(agentId));
}

/** The agents that have a way to be started. */
export async function startableAgents(env: Env): Promise<Set<string>> {
  const prefix = credentialId("");
  const rows = await env.CONFIG_DB.prepare("SELECT integration_id FROM integration_credential WHERE substr(integration_id, 1, ?) = ?")
    .bind(prefix.length, prefix)
    .all<{ integration_id: string }>();
  return new Set(rows.results.map((row) => row.integration_id.slice(prefix.length)));
}

/**
 * Asks an agent to join a call, once: a second try could start it twice. The message holds the call's id and the phone's
 * name, and nothing anyone said. False when the agent was certainly not started; a slow answer may still have started it.
 */
export async function startAgent(env: Env, agentId: string, call: { callId: string; phoneName: string | null }): Promise<boolean> {
  const saved = await readIntegrationFields(env, credentialId(agentId));
  if (saved.kind !== "fields" || saved.settings.kind !== "webhook") return false;
  const address = checkAddress(saved.secrets.url ?? "", "https", ownHost(env));
  if (!address.ok || !saved.secrets.key) return false;
  const sent = await sendWebhook(
    { url: address.url.href, bearer: saved.secrets.key },
    { event: "call.waiting", call_id: call.callId, phone_name: webhookPhoneName(call.phoneName) },
  );
  return sent.ok || sent.problem === "unreachable";
}
