/**
 * The speaker-labeled transcript of one recorded call.
 *
 * Only a recording session asks Gemini Live for transcription (`buildSetupMessage(..., { transcribe: true })`), and
 * only a recording session feeds frames to a collector. Text from Google arrives in
 * `serverContent.inputTranscription.text` (what the caller said) and `serverContent.outputTranscription.text` (what
 * the agent said), read from Google's Live API reference on 2026-11-17:
 * - the caller's text "is sent independently of the other server messages and there is no guaranteed ordering";
 * - the agent's last text for a turn comes before `generationComplete` or `interrupted`, which come before
 *   `turnComplete`;
 * - a single server event can carry audio and a transcript together, so this is read from every frame, audio or not.
 * The pages do not say whether text comes in fragments or whole lines. Fragments are joined as they come, which is
 * also right for whole lines.
 * `interimInputTranscription` is a low-latency draft that Google keeps rewriting. It is never kept.
 *
 * Agent text is what Gemini generated, not what the phone played. A barge-in (`interrupted`, which the call path
 * treats as `barge_in_stop_playback`) or audio dropped as `not_ready` can mean the phone never played some of it.
 * The stored turn is not cut down to match playback. `startMs` is when the first text of a turn arrived at this
 * Worker, not a position in the audio file.
 *
 * Nothing here logs. The text lives in the Durable Object's memory until hangup, when it is stored next to the
 * call's audio and under the same retention and delete rules.
 */

export type TranscriptSpeaker = "caller" | "agent";

export interface TranscriptTurn {
  speaker: TranscriptSpeaker;
  text: string;
  /**
   * Ms from the start of the call. In the live transcript, when the turn's first text arrived at this Worker (arrival
   * time, not a position in the audio). Once the post-call pass has replaced the transcript
   * (backend/src/post-call-transcript.ts), the model's estimate of where the turn starts in the recording.
   */
  startMs: number;
}

/**
 * Who made a stored transcript. A live transcript (Gemini Live's own transcription, collected during the call) has no
 * `source` field; one made after the call from the whole recording (backend/src/post-call-transcript.ts) says
 * `"post_call"`. Readers treat a missing field as `"live"`.
 */
export type TranscriptSource = "live" | "post_call";

/** `transcript.json`. Version 1. */
export interface TranscriptDocument {
  v: 1;
  /** Only `"post_call"` is ever written. Absent means live. */
  source?: "post_call";
  turns: TranscriptTurn[];
  /** Present and true only when later text was not kept because it would pass the character cap or keep()'s 256 KB byte cap. */
  truncated?: true;
}

export const TRANSCRIPT_OBJECT_NAME = "transcript.json";

/**
 * Text kept per call. A five-minute call (the default `maxDurationMs`) is a few thousand words; this is well above
 * that, and keeps a provider that repeats itself from growing the object's memory without bound.
 */
export const TRANSCRIPT_TEXT_CAP_CHARS = 200_000;

export interface TranscriptCollector {
  startedAt: number;
  turns: TranscriptTurn[];
  /** Index in `turns` of the turn each speaker is still adding to, or null. */
  open: Record<TranscriptSpeaker, number | null>;
  /** When the last caller fragment arrived, so a long gap during the agent's turn starts a new caller turn. */
  lastCallerMs: number | null;
  /** When the open agent turn's first text arrived, so a later barge-in starts a new caller turn. */
  agentStartedMs: number | null;
  /** The open agent turn already started one barge-in caller turn. Later fragments join that turn. */
  agentSplit: boolean;
  chars: number;
  truncated: boolean;
  /**
   * UTF-8 byte length of `{ v: 1, turns, truncated: true }` with each turn's text already collapsed. Updated as text
   * is added, so a long call does not re-serialize the whole document for every fragment.
   */
  bytes: number;
  /** Parallel to `turns`: whether that turn's raw text ends in whitespace. Not stored. */
  trailingWs: boolean[];
  /** Parallel to `turns`: whether the normalized text ends in a high surrogate, so the next fragment can complete it. */
  endsHigh: boolean[];
}

export function createTranscriptCollector(startedAt: number): TranscriptCollector {
  return {
    startedAt,
    turns: [],
    open: { caller: null, agent: null },
    lastCallerMs: null,
    agentStartedMs: null,
    agentSplit: false,
    chars: 0,
    truncated: false,
    bytes: EMPTY_TRUNCATED_BYTES,
    trailingWs: [],
    endsHigh: [],
  };
}

/** The transcript text and turn boundary in one provider frame. Empty when the frame has none. */
export function transcriptionInFrame(message: unknown): { caller: string | null; agent: string | null; agentTurnEnded: boolean } {
  const none = { caller: null, agent: null, agentTurnEnded: false };
  if (!isRecord(message) || !isRecord(message.serverContent)) return none;
  const content = message.serverContent;
  return {
    caller: textOf(content.inputTranscription),
    agent: textOf(content.outputTranscription),
    agentTurnEnded: content.turnComplete === true || content.generationComplete === true || content.interrupted === true,
  };
}

/** A caller fragment this long after the previous one, while the agent is still talking, starts a new caller turn. */
const CALLER_GAP_MS = 1_500;
/** A caller fragment this long after the agent turn's first text is a barge-in and starts a new caller turn. */
const BARGE_IN_MS = 1_000;
/** The stored JSON must fit `keep()`'s 256 KB cap, measured as UTF-8 bytes of the serialized document. */
const TRANSCRIPT_BYTE_CAP = 256 * 1024;

/**
 * Adds one frame's text. Turn rules:
 * - the caller's open turn stays open while the agent is talking, so a late caller fragment joins it instead of
 *   landing after the reply, unless it arrives more than about 1.5 s after the previous caller fragment or more than
 *   about 1 s after the agent turn's first text;
 * - `generationComplete`, `interrupted` or `turnComplete` ends the agent's turn, and ends the caller's only when an
 *   agent turn was open;
 * - the caller's text never ends the agent's turn, because the caller's text is not ordered against the agent's.
 * Text in the same frame as a boundary is added before the boundary is applied.
 */
export function collectTranscription(collector: TranscriptCollector, message: unknown, now: number): void {
  collectWords(collector, transcriptionInFrame(message), now);
}

/** `collectTranscription` for words any provider's reader has already taken out of a frame (provider/voice.ts). */
export function collectWords(
  collector: TranscriptCollector,
  found: { caller: string | null; agent: string | null; agentTurnEnded: boolean },
  now: number,
): void {
  if (found.caller !== null) {
    const gap = collector.lastCallerMs !== null && now - collector.lastCallerMs > CALLER_GAP_MS;
    const bargeIn = !collector.agentSplit && collector.agentStartedMs !== null && now - collector.agentStartedMs > BARGE_IN_MS;
    if ((gap || bargeIn) && collector.open.agent !== null) collector.open.caller = null;
    if (bargeIn && collector.open.agent !== null) collector.agentSplit = true;
    add(collector, "caller", found.caller, now);
    collector.lastCallerMs = now;
  }
  if (found.agent !== null) {
    if (collector.open.agent === null) {
      collector.agentStartedMs = now;
      collector.agentSplit = false;
    }
    add(collector, "agent", found.agent, now);
  }
  if (found.agentTurnEnded) {
    if (collector.open.agent !== null) collector.open.caller = null;
    collector.open.agent = null;
    collector.agentStartedMs = null;
    collector.agentSplit = false;
  }
}

/** The stored document, or null when nothing was said. A cap hit before any turn was kept is `{ v: 1, turns: [], truncated: true }`. */
export function transcriptDocument(collector: TranscriptCollector): TranscriptDocument | null {
  const turns = collector.turns
    .map((turn) => ({ ...turn, text: turn.text.replace(/\s+/g, " ").trim() }))
    .filter((turn) => turn.text.length > 0);
  if (turns.length === 0) return collector.truncated ? { v: 1, turns: [], truncated: true } : null;
  return collector.truncated ? { v: 1, turns, truncated: true } : { v: 1, turns };
}

export function serializeTranscript(document: TranscriptDocument): string {
  return JSON.stringify(document);
}

const SPEAKER_LABEL: Record<TranscriptSpeaker, string> = { caller: "Caller", agent: "Agent" };

/**
 * Used by step 7. The plain-text transcript a download carries next to `transcript.json`: one "Caller: ..." or
 * "Agent: ..." line per turn, in order, ending in a newline. Takes the stored object's text; anything that is not a
 * version-1 transcript gives null, and turns whose speaker or text is not as written above are skipped.
 */
export function transcriptPlainText(stored: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.v !== 1 || !Array.isArray(parsed.turns)) return null;
  const lines: string[] = [];
  for (const turn of parsed.turns) {
    if (!isRecord(turn) || typeof turn.text !== "string") continue;
    if (turn.speaker !== "caller" && turn.speaker !== "agent") continue;
    const text = turn.text.replace(/\s+/g, " ").trim();
    if (text.length > 0) lines.push(`${SPEAKER_LABEL[turn.speaker]}: ${text}`);
  }
  if (parsed.truncated === true) lines.push("[The rest of this call's transcript was not kept: it ran past the length limit.]");
  return lines.length > 0 ? `${lines.join("\n")}\n` : null;
}

function add(collector: TranscriptCollector, speaker: TranscriptSpeaker, text: string, now: number): void {
  if (collector.truncated) return;
  if (collector.chars + text.length > TRANSCRIPT_TEXT_CAP_CHARS) {
    collector.truncated = true;
    return;
  }
  const index = collector.open[speaker];
  const turn = index === null ? undefined : collector.turns[index];
  const addition = normalizedAddition(turn ? (collector.trailingWs[index ?? 0] ?? false) : false, turn !== undefined, text);
  const startMs = Math.max(0, now - collector.startedAt);
  // A high surrogate at the end of this turn and a low surrogate at the start of this fragment are one character.
  // Counted apart, each is a 6-byte `\uXXXX`. Together they are 4 UTF-8 bytes, so the new tail is 8 bytes smaller.
  const mergePair = Boolean(turn && index !== null && collector.endsHigh[index] && isLowSurrogate(addition.added.charCodeAt(0)));
  const addedBytes = jsonStringContentBytes(addition.added) - (mergePair ? 8 : 0);
  const nextBytes = turn
    ? collector.bytes + addedBytes
    : collector.bytes + (collector.turns.length > 0 ? 1 : 0) + turnFrameBytes(speaker, startMs, addition.added);
  if (addition.added.length === 0 && !turn) return;
  if (nextBytes > TRANSCRIPT_BYTE_CAP) {
    collector.truncated = true;
    return;
  }
  collector.bytes = nextBytes;
  collector.chars += text.length;
  const endsHigh = addition.added.length > 0 ? isHighSurrogate(addition.added.charCodeAt(addition.added.length - 1)) : Boolean(turn && index !== null && collector.endsHigh[index]);
  if (turn && index !== null) {
    turn.text += text;
    collector.trailingWs[index] = addition.trailingWs;
    collector.endsHigh[index] = endsHigh;
    return;
  }
  // Arrival time at this Worker, not where the words sit in the audio.
  collector.turns.push({ speaker, text, startMs });
  collector.trailingWs.push(addition.trailingWs);
  collector.endsHigh.push(endsHigh);
  collector.open[speaker] = collector.turns.length - 1;
}

/**
 * The normalized text this fragment appends, and whether the raw text now ends in whitespace. Collapsing
 * `\s+` to one space only changes the boundary with the previous turn text, so the byte count can add the new
 * tail instead of encoding the whole document again.
 */
function normalizedAddition(trailingWs: boolean, hadText: boolean, fragment: string): { added: string; trailingWs: boolean } {
  const collapsed = fragment.replace(/\s+/g, " ").trim();
  const endsWithWs = /\s$/.test(fragment);
  if (collapsed.length === 0) return { added: "", trailingWs: endsWithWs || (fragment.length === 0 && trailingWs) };
  const needsSpace = hadText && (trailingWs || /^\s/.test(fragment));
  return { added: `${needsSpace ? " " : ""}${collapsed}`, trailingWs: endsWithWs };
}

/** UTF-8 byte length of one turn object inside the truncated document. */
function turnFrameBytes(speaker: TranscriptSpeaker, startMs: number, text: string): number {
  const prefix = `{"speaker":"${speaker}","text":"`;
  const middle = `","startMs":`;
  return prefix.length + jsonStringContentBytes(text) + middle.length + String(startMs).length + 1;
}

/** UTF-8 byte length of `text` as JSON.stringify would escape it inside a string, without the surrounding quotes. */
function jsonStringContentBytes(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x22 || code === 0x5c) {
      bytes += 2;
      continue;
    }
    if (code < 0x20) {
      bytes += code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d ? 2 : 6;
      continue;
    }
    if (code === 0x2028 || code === 0x2029) {
      bytes += 6;
      continue;
    }
    if (code < 0x80) {
      bytes += 1;
      continue;
    }
    if (code < 0x800) {
      bytes += 2;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else bytes += 6;
      continue;
    }
    bytes += code >= 0xdc00 && code <= 0xdfff ? 6 : 3;
  }
  return bytes;
}

const EMPTY_TRUNCATED_BYTES = new TextEncoder().encode(JSON.stringify({ v: 1, turns: [] as TranscriptTurn[], truncated: true })).byteLength;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function textOf(value: unknown): string | null {
  if (!isRecord(value) || typeof value.text !== "string" || value.text.length === 0) return null;
  return value.text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
