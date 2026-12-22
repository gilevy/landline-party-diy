import type { PersonalAgentsResult } from "@/port/types";
import { Label } from "./ui/label";

/** Which personal agent, and whether the caller dials the household PIN first. */
export interface AgentChoice {
  agentId: string;
  requirePin: boolean;
}

/** Why this phone could not take a message for the agent now, or null when it can or that is not known yet. */
export function messageBlocked(choice: AgentChoice, agents: PersonalAgentsResult | null, kitId: string): string | null {
  if (!agents?.ok) return null;
  const agent = agents.agents.find((item) => item.agentId === choice.agentId);
  if (!agent || agent.state === "revoked") return "That agent has been removed. Choose another.";
  if (agent.state !== "active") return `${agent.name} is ${agent.state}, so it can't take messages now.`;
  if (!agent.messages || !agent.kitIds.includes(kitId)) return `${agent.name} isn't allowed to take messages from this phone.`;
  if (!agents.openKitIds.includes(kitId)) return "This phone isn't open to agents yet.";
  if (choice.requirePin && agents.pinSet === false) return "No PIN is set yet. Set one under Computer Companion on the Integrations page.";
  return null;
}

/** Picks an agent and the PIN switch. Holds only the agent's id: its token never comes to the dashboard. */
export function AgentMessageFields({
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
  onChange: (patch: Partial<AgentChoice>) => void;
}) {
  const rows = agents?.ok ? agents.agents.filter((agent) => agent.state !== "revoked") : [];
  const known = rows.some((agent) => agent.agentId === value.agentId);
  const blocked = value.agentId ? messageBlocked(value, agents, kitId) : null;
  return (
    <>
      <Label htmlFor={`${ids}-id`}>Agent</Label>
      <select id={`${ids}-id`} className="field-control" value={value.agentId} onChange={(event) => onChange({ agentId: event.target.value })}>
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
          <input type="checkbox" checked={value.requirePin} onChange={(event) => onChange({ requirePin: event.target.checked })} /> Ask for the PIN first
        </label>
      </div>
      {agents && !agents.ok ? <p className="hint">Your agents could not be read. {agents.message}</p> : null}
      {agents?.ok && rows.length === 0 ? <p className="hint">No agents yet. Add one with worker/scripts/manage-agents.mjs.</p> : null}
      {blocked ? (
        <p className="hint" role="status">
          {blocked}
        </p>
      ) : null}
      <p className="hint">
        The phone says who the message is for, then listens for up to a minute. The agent gets the words, not the sound, and reads them when it next checks. The PIN
        is the Computer Companion one, and the agent never gets it.
      </p>
    </>
  );
}
