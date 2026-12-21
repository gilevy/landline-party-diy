import { TEST_CALL_LIMIT_MS, type TestCallEndReason } from "./types";

/** What the editor says when a test call ends, in plain words. */
export function testCallEndMessage(reason: TestCallEndReason): string {
  switch (reason) {
    case "hung_up":
      return "Test call ended. Nothing was recorded or saved.";
    case "time_limit":
      return "The test call reached its 5-minute limit and ended. Nothing was recorded or saved.";
    case "provider_error":
      return "The AI service ended the test call. Try again in a moment. If it keeps happening, check the Gemini API key on your Worker.";
    case "opt_in_required":
      return "Switch AI on for a phone first. Try it uses the AI provider terms you confirm there.";
    case "not_configured":
      return "This step's AI agent has no key on your Worker yet, so Try it cannot reach it. Add its key on the Integrations page, then try again.";
    case "rate_limited":
      return "That is a lot of test calls in the last 10 minutes. Wait a few minutes, then try again.";
    case "bad_request":
      return "The test call could not start with this prompt. Check that the prompt is not empty or too long.";
    case "busy":
      return "A test call is already running. Hang that one up first.";
    case "signed_out":
      return "You were signed out, so the test call ended.";
    case "connect_failed":
      return "The test call could not reach your Worker. Check that you are still signed in, then try again.";
    case "connection_lost":
      return "The connection to your Worker dropped, so the test call ended.";
    case "microphone_denied":
      return "The browser did not allow the microphone. Allow microphone access for this page, then try again.";
    case "microphone_unavailable":
      return "No microphone could be used. Check that one is connected, then try again.";
  }
}

/** Minutes and seconds, as "1:05". */
export function clockText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** "1:05 of 5:00". The elapsed part never passes the limit. */
export function testCallClock(elapsedMs: number): string {
  return `${clockText(Math.min(elapsedMs, TEST_CALL_LIMIT_MS))} of ${clockText(TEST_CALL_LIMIT_MS)}`;
}

export interface TestCallLine {
  who: "caller" | "agent";
  text: string;
}

/** At most this many lines are kept on screen. Older lines drop off the top. */
export const TEST_CALL_LINES_SHOWN = 40;

/**
 * Adds one piece of live words. Google sends words in pieces; a piece from the same speaker as the last line joins
 * that line. Kept in this page only, and gone when the editor closes.
 */
export function addTestCallWords(lines: readonly TestCallLine[], who: "caller" | "agent", text: string): TestCallLine[] {
  const last = lines[lines.length - 1];
  if (last && last.who === who) {
    return [...lines.slice(0, -1), { who, text: `${last.text}${text}` }];
  }
  const trimmed = text.replace(/^\s+/, "");
  if (trimmed.length === 0) return [...lines];
  return [...lines, { who, text: trimmed }].slice(-TEST_CALL_LINES_SHOWN);
}
