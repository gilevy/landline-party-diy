/**
 * The pinned identity is the banner's first sentence, intact.
 * The editor also renders the full adapter string in normal flow.
 *
 * A sentence ends at the first period that is followed by JavaScript whitespace
 * (`\s`: space, tab, newline, no-break space, and repeated whitespace). A decimal
 * such as "3.8" has no whitespace after the period, so it stays in the sentence.
 * This is not a general sentence parser: "?" and "!" do not end a sentence, and
 * "e.g. " does.
 */
const SENTENCE_BREAK = /\.\s/;

export function compactBanner(banner: string): string {
  const trimmed = banner.trim();
  if (!trimmed) return "";
  const match = SENTENCE_BREAK.exec(trimmed);
  if (!match) return trimmed;
  return trimmed.slice(0, match.index + 1);
}
