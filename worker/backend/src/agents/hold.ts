import type { HoldKind } from "../../../shared/contracts/flow";
import type { LiveRoom, VoiceNotes } from "./live";

/**
 * What the caller hears while a personal agent is on its way to the call: a tune, jokes, or small talk. It is the
 * owner's choice on the step. All of it gives way to the caller, to the phone's AI voice and to the agent.
 *
 * The tune is made here, note by note, so there is no recording in the repository and nobody's rights to clear.
 */

const RATE = 24_000;
const TICK_MS = 100;
/** One piece of the tune. */
const PIECE_MS = 60;
/** How far the tune runs ahead of what is being heard. The phone cannot be told to drop sound it has, so this is also how long it goes on after a stop. */
const AHEAD_MS = 300;
/** How long the line is quiet before anything starts: once there is a question, before the caller has said what they want, and between two jokes. */
const QUIET_MS = { asked: 1_500, unasked: 6_000, between: 5_000 };
/** The caller has not made a sound for this long. */
const CALLER_QUIET_MS = 1_000;

const NUDGES: Record<Exclude<HoldKind, "music">, string> = {
  jokes: "The agent is still on its way. Tell the caller one short, clean joke, one you have not told on this call, and then be quiet.",
  chat: "The agent is still on its way. Make one or two sentences of friendly small talk with the caller, and then be quiet.",
};

const BEAT_S = 0.25;
/** Each bar is eight steps of a bass and a tune, as semitones from the C at 261.6 Hz. Null is a rest. */
const BARS: { bass: number; tune: (number | null)[] }[] = [
  { bass: -12, tune: [7, null, 12, 7, 4, null, 7, 9] },
  { bass: -15, tune: [9, null, 12, 9, 4, null, 0, null] },
  { bass: -7, tune: [5, null, 9, 12, 14, 12, 9, null] },
  { bass: -5, tune: [11, null, 7, 11, 14, null, 11, null] },
  { bass: -12, tune: [16, null, 12, 7, 4, 7, 12, null] },
  { bass: -15, tune: [12, 9, null, 4, 9, null, 12, 14] },
  { bass: -7, tune: [17, null, 14, 12, 9, null, 12, null] },
  { bass: -5, tune: [14, 11, 7, null, 11, 14, 7, null] },
];
export const TUNE_MS = BARS.length * 8 * BEAT_S * 1000;

/** A plucked note, `age` seconds after it was struck. */
function pluck(semitones: number, age: number, decay: number): number {
  const phase = 2 * Math.PI * 261.63 * 2 ** (semitones / 12) * age;
  return Math.min(1, age / 0.004) * Math.exp(-age * decay) * (Math.sin(phase) + 0.35 * Math.sin(2 * phase));
}

/** The tune from `atMs`, as 24 kHz 16-bit PCM. It goes round and round. `from` and `to` are its loudness at each end, 0 to 1. */
export function tune(atMs: number, ms: number, from = 1, to = 1): Uint8Array {
  const samples = Math.round((ms * RATE) / 1000);
  const pcm = new DataView(new ArrayBuffer(samples * 2));
  const steps = BARS.length * 8;
  for (let index = 0; index < samples; index += 1) {
    const time = ((atMs / 1000 + index / RATE) % (TUNE_MS / 1000)) / BEAT_S;
    const step = Math.min(steps - 1, Math.floor(time));
    let level = 0;
    // The note being struck, and the two before it as they fade.
    for (let back = 0; back < 3; back += 1) {
      const at = (step - back + steps) % steps;
      const bar = BARS[at >> 3];
      const age = (time - step + back) * BEAT_S;
      const note = bar?.tune[at & 7];
      if (note !== null && note !== undefined) level += 0.55 * pluck(note, age, 9);
      if (bar && at % 4 === 0) level += 0.6 * pluck(bar.bass + (at % 8 === 0 ? 0 : 7), age, 6);
    }
    pcm.setInt16(index * 2, Math.round(3_600 * level * (from + ((to - from) * index) / samples)), true);
  }
  return new Uint8Array(pcm.buffer);
}

interface HoldLink {
  /** The phone has everything it was sent. */
  heard: () => boolean;
  /** How long ago the caller last made a sound. */
  callerQuietMs: () => number;
  /** Sends sound to the phone. False when it cannot take more yet. */
  play: (pcm: Uint8Array) => boolean;
}

/** Fills the wait from when the AI voice is on the line until the agent joins, or the call goes on without it. */
export class Hold {
  private timer: ReturnType<typeof setInterval> | null = null;
  private link: HoldLink | null = null;
  private quietSince = 0;
  private nudged = false;
  /** Where the tune has got to, and since when it has been playing. Null while it is not. */
  private playing: { since: number; sentMs: number } | null = null;
  private at = 0;

  constructor(
    private readonly kind: HoldKind,
    private readonly room: LiveRoom,
    private readonly notes: VoiceNotes,
  ) {}

  start(link: HoldLink): void {
    this.link = link;
    this.quietSince = Date.now();
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  close(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.playing = null;
  }

  private tick(): void {
    const { link } = this;
    if (!link) return;
    const now = Date.now();
    if (this.room.joined) {
      this.fade(link);
      this.close();
      return;
    }
    const free = !this.notes.busy() && link.callerQuietMs() > CALLER_QUIET_MS;
    if (this.playing) {
      if (free) this.feed(link, this.playing, now);
      else this.fade(link);
      return;
    }
    if (!free || !link.heard()) {
      this.quietSince = now;
      return;
    }
    const wait = this.nudged ? QUIET_MS.between : this.room.asked ? QUIET_MS.asked : QUIET_MS.unasked;
    if (now - this.quietSince < wait) return;
    if (this.kind === "music") {
      this.playing = { since: now, sentMs: 0 };
      this.feed(link, this.playing, now);
    } else {
      this.nudged = true;
      this.notes.add(NUDGES[this.kind]);
    }
  }

  private feed(link: HoldLink, playing: { since: number; sentMs: number }, now: number): void {
    // After a stall the tune picks up from where it was, and does not hurry to catch up.
    playing.since = Math.max(playing.since, now - playing.sentMs);
    while (playing.sentMs < now - playing.since + AHEAD_MS) {
      if (!link.play(tune(this.at, PIECE_MS, playing.sentMs === 0 ? 0 : 1))) return;
      playing.sentMs += PIECE_MS;
      this.at = (this.at + PIECE_MS) % TUNE_MS;
    }
  }

  private fade(link: HoldLink): void {
    if (this.playing) link.play(tune(this.at, PIECE_MS, 1, 0));
    this.playing = null;
    this.quietSince = Date.now();
  }
}
