import { agentPromptText } from "../../../shared/contracts/agent-prompt";

/**
 * Builds the next flow definition for one agent step's prompt. Pure: no logging and no database.
 * The caller stores the result as an unapplied revision and leaves the applied revision alone.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type PromptDraftBuild =
  | { ok: true; unchanged: boolean; definition: Record<string, unknown> }
  | { ok: false; error: "invalid_flow" | "not_found" | "not_agent_step" };

/**
 * `text` is already trimmed and accepted. `tableBody` is the `prompt` table row for the latest
 * step's `promptId`. The comparison is `agentPromptText(tableBody) ?? tableBody`, so trailing
 * whitespace or CRLF on the table row still matches; a body those rules reject is compared as-is.
 * `promptText` is removed only when the text is that body, so a call with no override reads the
 * table. Any other text, including the applied revision's own override, is stored as `promptText`.
 * A latest override that already equals `text` is left as it is.
 */
export function definitionWithAgentPrompt(
  definition: unknown,
  stepId: string,
  text: string,
  tableBody: string,
): PromptDraftBuild {
  if (!isRecord(definition) || !Array.isArray(definition.steps)) return { ok: false, error: "invalid_flow" };
  const index = definition.steps.findIndex((item) => isRecord(item) && item.id === stepId);
  const step = definition.steps[index];
  if (!isRecord(step)) return { ok: false, error: "not_found" };
  if (step.type !== "agent") return { ok: false, error: "not_agent_step" };
  const override = typeof step.promptText === "string" ? step.promptText : undefined;
  const comparable = agentPromptText(tableBody) ?? tableBody;
  if (text === comparable) {
    if (override === undefined) return { ok: true, unchanged: true, definition };
    const steps = definition.steps.map((item, itemIndex) => {
      if (itemIndex !== index || !isRecord(item)) return item;
      const { promptText: _drop, ...rest } = item;
      return rest;
    });
    return { ok: true, unchanged: false, definition: { ...definition, steps } };
  }
  if (override === text) return { ok: true, unchanged: true, definition };
  const steps = definition.steps.map((item, itemIndex) => (itemIndex === index ? { ...step, promptText: text } : item));
  return { ok: true, unchanged: false, definition: { ...definition, steps } };
}
