import { HOLD_KINDS, type HoldKind } from "../../../shared/contracts/flow";
import type { MenuAction } from "@/port/flow-texts";
import type { PersonalAgentsResult } from "@/port/types";
import { Label } from "./ui/label";

/** What a key does with a personal agent, and whether the caller dials the household PIN first. */
export type AgentChoice = Extract<MenuAction, { agentId: string }>;

const HOLD_LABEL: Record<HoldKind, string> = {
  music: "Play some music",
  jokes: "Tell jokes",
  chat: "Make small talk",
};

/** Why this phone could not take a message for the agent, or connect to it, now, or null when it can or that is not known yet. */
export function agentBlocked(choice: AgentChoice, agents: PersonalAgentsResult | null, kitId: string): string | null {
  if (!agents?.ok) return null;
  const agent = agents.agents.find((item) => item.agentId === choice.agentId);
  if (!agent || agent.state === "revoked") return "That agent has been removed. Choose another.";
  if (agent.state !== "active") return `${agent.name} is ${agent.state}, so it can't ${choice.does === "connect" ? "join calls" : "take messages"} now.`;
  if (choice.does === "message" && (!agent.messages || !agent.kitIds.includes(kitId))) return `${agent.name} isn't allowed to take messages from this phone.`;
  if (choice.does === "connect" && (!agent.live || !agent.kitIds.includes(kitId))) return `${agent.name} isn't allowed to join calls on this phone.`;
  if (!agents.openKitIds.includes(kitId)) return "This phone isn't open to agents yet.";
  if (choice.does === "connect") {
    if (!agent.canStart) return `There is no way to start ${agent.name} yet. Add one with worker/scripts/manage-agents.mjs.`;
    if (!agent.sharesAnswers || !agents.sharingKitIds.includes(kitId)) return `What callers say isn't shared with ${agent.name} on this phone, so it can't join.`;
  }
  if (choice.requirePin && agents.pinSet === false) return "No PIN is set yet. Set one under Computer Companion on the Integrations page.";
  return null;
}

/** Picks an agent and the PIN switch, for either thing a key can do with one. Holds only the agent's id: its token never comes to the dashboard. */
export function AgentFields({
  ids,
  value,
  agents,
  kitId,
  onChange,
}: {
  ids: string;
  value: AgentChoice;
  agents: PersonalAgentsResult | null;
  kitId: string;
  onChange: (value: AgentChoice) => void;
}) {
  const rows = agents?.ok ? agents.agents.filter((agent) => agent.state !== "revoked") : [];
  const known = rows.some((agent) => agent.agentId === value.agentId);
  const blocked = value.agentId ? agentBlocked(value, agents, kitId) : null;
  return (
    <>
      <Label htmlFor={`${ids}-id`}>Agent</Label>
      <select id={`${ids}-id`} className="field-control" value={value.agentId} onChange={(event) => onChange({ ...value, agentId: event.target.value })}>
        <option value="">Choose an agent</option>
        {value.agentId && !known ? <option value={value.agentId}>{agents?.ok ? "A removed agent" : "The saved agent"}</option> : null}
        {rows.map((agent) => (
          <option key={agent.agentId} value={agent.agentId}>
            {agent.name}
          </option>
        ))}
      </select>
      <div className="cm-choices">
        <label>
          <input type="checkbox" checked={value.requirePin} onChange={(event) => onChange({ ...value, requirePin: event.target.checked })} /> Ask for the PIN first
        </label>
      </div>
      {value.does === "connect" ? (
        <>
          <Label htmlFor={`${ids}-hold`}>Until it joins</Label>
          <select id={`${ids}-hold`} className="field-control" value={value.whileWaiting} onChange={(event) => onChange({ ...value, whileWaiting: event.target.value as HoldKind })}>
            {HOLD_KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {HOLD_LABEL[kind]}
              </option>
            ))}
          </select>
        </>
      ) : null}
      {agents && !agents.ok ? <p className="hint">Your agents could not be read. {agents.message}</p> : null}
      {agents?.ok && rows.length === 0 ? <p className="hint">No agents yet. Add one with worker/scripts/manage-agents.mjs.</p> : null}
      {blocked ? (
        <p className="hint" role="status">
          {blocked}
        </p>
      ) : null}
      <p className="hint">
        {value.does === "connect"
          ? "The phone starts the agent, and the phone's AI voice asks the caller what they want. The agent gets what the caller asks it, as text, not the sound. If it doesn't join, the call carries on. "
          : "The phone says who the message is for, then listens for up to a minute. The agent gets the words, not the sound, and reads them when it next checks. "}
        The PIN is the Computer Companion one, and the agent never gets it.
      </p>
    </>
  );
}
