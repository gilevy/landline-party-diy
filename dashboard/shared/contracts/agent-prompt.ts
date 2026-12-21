/**
 * Agent prompt text the owner can edit. Keep this file byte-identical in
 * `worker/shared/contracts/agent-prompt.ts` and `dashboard/shared/contracts/agent-prompt.ts`.
 *
 * The text is stored on the agent step as `promptText` inside an unapplied flow revision.
 * It is not written to the `prompt` table. Apply publishes the revision; the next call reads
 * `promptText` from that pinned revision when the entry step has it.
 */

/**
 * Trimmed length in Unicode code points. Newlines and tabs count. The counter and the cap use the same count.
 * `maxChars` is the cap on new text. `storedMaxChars` is the cap on text a saved revision already holds, checked
 * when that revision is loaded for a call, applied, previewed, kept beside a newly saved prompt, or posted back
 * unchanged in a whole-flow save. It must never go down, and never below any `maxChars` that has shipped (30,000 so
 * far), so lowering `maxChars` cannot stop calls on a revision that is already applied, or edits to its flow.
 */
export const AGENT_PROMPT_LIMITS = { minChars: 1, maxChars: 30_000, storedMaxChars: 30_000 } as const;

// C0 and C1 controls, DEL, line/paragraph separators, bidi overrides/isolates,
// and other invisible format characters: Mongolian vowel separator (U+180E),
// Hangul fillers (U+115F, U+1160, U+3164, U+FFA0), annotation controls (U+FFF9–U+FFFB),
// shorthand format controls (U+1BCA0–U+1BCA3), and musical symbol format controls (U+1D173–U+1D17A).
// Newline (U+000A) and tab (U+0009) stay, so a prompt can be more than one line.
// U+200D (ZWJ) and U+200E/U+200F (LRM/RLM) stay. Invisible format characters do not.
const PROMPT_FORBIDDEN =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u115f\u1160\u180e\u200b\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u206f\u3164\ufeff\uffa0\ufff9-\ufffb\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}]/u;
const PROMPT_TAG_CHARS = /[\u{E0000}-\u{E007F}]/u;
// Invisible characters banned for new prompts that a revision saved earlier may still hold.
const PROMPT_LEGACY_INVISIBLE =
  /[\u115f\u1160\u180e\u3164\uffa0\ufff9-\ufffb\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}]/gu;

/** Lone surrogates. Same rule as String.prototype.isWellFormed, without calling it. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * Trimmed prompt text, or undefined when it is not `minChars` up to `max` code points of text.
 * A non-string, an unpaired surrogate, an empty string, or a forbidden character is rejected.
 * The text is not logged by this function.
 */
function promptTextChecked(value: unknown, legacy: boolean, max: number): string | undefined {
  if (typeof value !== "string" || LONE_SURROGATE.test(value)) return undefined;
  const trimmed = value.replace(/\r\n?/g, "\n").trim();
  // Trim and CRLF folding cannot create a lone surrogate, so the raw-value test above is enough.
  // A stored revision may still contain the characters this file later banned. Drop them only for the
  // check, and keep them in the text the call uses. New text does not get that pass.
  const checked = legacy ? trimmed.replace(new RegExp(PROMPT_LEGACY_INVISIBLE.source, "gu"), "") : trimmed;
  if (PROMPT_FORBIDDEN.test(checked) || PROMPT_TAG_CHARS.test(checked)) return undefined;
  const length = [...trimmed].length;
  if (length < AGENT_PROMPT_LIMITS.minChars || length > max) return undefined;
  return trimmed;
}

export function agentPromptText(value: unknown): string | undefined {
  return promptTextChecked(value, false, AGENT_PROMPT_LIMITS.maxChars);
}

/**
 * Prompt text a saved revision already holds. It may contain the invisible characters banned after it was saved,
 * and it is held to `storedMaxChars` instead of `maxChars`. It still rejects every older forbidden character.
 * New writes do not use this.
 */
export function storedAgentPromptText(value: unknown): string | undefined {
  return promptTextChecked(value, true, AGENT_PROMPT_LIMITS.storedMaxChars);
}

/**
 * Prompt text a whole-flow save posts back unchanged: `saved` is what the edited revision holds for that step.
 * It is held to `storedMaxChars`, so lowering `maxChars` does not stop label and branch edits on that flow. Its
 * characters are checked as new text, so a since-banned invisible character is still refused there.
 */
export function resavedAgentPromptText(value: unknown, saved: string): string | undefined {
  const text = promptTextChecked(value, false, AGENT_PROMPT_LIMITS.storedMaxChars);
  return text !== undefined && text === saved ? text : undefined;
}

/**
 * The prompt a call uses. A published step's `promptText` wins. Otherwise the `prompt` table body.
 * An in-flight call keeps whatever this returned when that call started.
 */
export function promptBodyForCall(
  step: { type?: string; promptText?: string } | undefined,
  tableBody: string | null | undefined,
): string {
  if (step?.type === "agent" && typeof step.promptText === "string" && step.promptText.length > 0) return step.promptText;
  return typeof tableBody === "string" ? tableBody : "";
}
