import { useEffect, useState, type ReactNode } from "react";
import type { CallDetail, DashboardPort } from "@/port/types";
import { CallPlayer, clock } from "./call-player";
import { Button } from "./ui/button";

const SPEAKER: Record<"caller" | "agent", string> = { caller: "Caller", agent: "Agent" };
/** Lines shown before the owner opens the full transcript. */
export const TRANSCRIPT_PREVIEW_TURNS = 3;

/**
 * One listed call, opened to play: the call player and, below it, the transcript as speaker-labeled lines with the
 * time each was said. The call is read again first, so a call that expired or was deleted since the list was read
 * shows no player. The waveform is read alongside; without it the player draws an even line.
 */
export function CallPlayback({
  callId,
  label,
  port,
  actions = null,
}: {
  callId: string;
  label: string;
  port: DashboardPort;
  /** The call's own buttons (Download, Delete), shown with the player and before the transcript. */
  actions?: ReactNode;
}) {
  const [call, setCall] = useState<CallDetail | null>(null);
  const [bars, setBars] = useState<number[] | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [unplayable, setUnplayable] = useState(false);
  const [fullTranscript, setFullTranscript] = useState(false);

  useEffect(() => {
    let live = true;
    const read = port.readCall?.bind(port);
    if (!read) return;
    read(callId).then(
      (result) => {
        if (!live) return;
        if (result.ok) setCall(result.call);
        else setNote(result.message);
      },
      () => {
        if (live) setNote("Could not read this recording. Try again.");
      },
    );
    port.readCallWaveform?.(callId).then(
      (result) => {
        if (live && result.ok) setBars(result.bars);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [callId, port]);

  const src = port.callAudioUrl?.(callId);
  if (!port.readCall || !src) return null;
  if (note)
    return (
      <div className="call-playback">
        <p role="status" className="hint">{note}</p>
        {actions}
      </div>
    );
  if (!call)
    return (
      <div className="call-playback">
        <p role="status">Loading the recording…</p>
        {actions}
      </div>
    );
  const turns = call.transcript?.turns ?? [];
  const longer = turns.length > TRANSCRIPT_PREVIEW_TURNS;
  const open = fullTranscript || !longer;
  const shown = open ? turns : turns.slice(0, TRANSCRIPT_PREVIEW_TURNS);
  const transcriptId = `call-transcript-${callId}`;
  const count = `${turns.length} ${turns.length === 1 ? "line" : "lines"}`;

  return (
    <div className="call-playback" role="group" aria-label={`Recording of ${label}`}>
      {unplayable ? (
        <p role="status" className="hint">
          This recording could not be played. It may have expired or been deleted. Close it and reload the page to see the call log as it is now.
        </p>
      ) : (
        <CallPlayer src={src} label={label} bars={bars} durationMs={call.durationMs} onUnplayable={() => setUnplayable(true)} />
      )}
      {actions}
      {turns.length > 0 ? (
        <section className="call-transcript-box" aria-labelledby={`${transcriptId}-title`}>
          <header className="call-transcript-head">
            <h4 id={`${transcriptId}-title`}>Transcript</h4>
            <span>{open ? `Full · ${count}` : `First ${TRANSCRIPT_PREVIEW_TURNS} of ${count}`}</span>
          </header>
          <dl id={transcriptId} className="call-transcript">
            {shown.map((turn, n) => (
              <div key={n} className="call-turn">
                <dt>{SPEAKER[turn.speaker]}</dt>
                {turn.startMs !== null ? (
                  <dd className="call-turn-at">
                    <span className="sr-only">at </span>
                    {clock(turn.startMs / 1000)}
                  </dd>
                ) : null}
                <dd className="call-turn-text">{turn.text}</dd>
              </div>
            ))}
          </dl>
          {longer ? (
            <Button variant="outline" aria-expanded={fullTranscript} aria-controls={transcriptId} onClick={() => setFullTranscript(!fullTranscript)}>
              {fullTranscript ? "Show less" : `Show full transcript (${count})`}
            </Button>
          ) : null}
          {call.transcript?.source === "post_call" ? <p className="hint call-transcript-source">Transcribed after the call</p> : null}
          {call.transcript?.truncated && open ? <p className="hint">The transcript stops here. Later text was not kept.</p> : null}
        </section>
      ) : (
        <p className="hint">No transcript for this call.</p>
      )}
    </div>
  );
}
