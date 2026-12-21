import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";

/** Bars drawn when the Worker gave no waveform: an even line, so the player still shows progress. */
const FLAT_BARS: number[] = Array.from({ length: 100 }, () => 30);
const SKIP_SECONDS = 15;

/**
 * The one call player. It is the only file in `src/` allowed to hold an
 * audio element, and the production-boundary check asserts that by name.
 *
 * A round play/pause button, the call's loudness as bars that fill as it plays (click or arrow keys to move), the
 * elapsed and total time, and back/forward 15 seconds. It never starts on its own: sound begins only when the owner
 * presses play. There is no speed control. Nothing loads until then apart from the file's length. The address and
 * the bars come from the adapter, so this file names no route.
 */
export function CallPlayer({
  src,
  label,
  bars,
  durationMs,
  onUnplayable,
}: {
  src: string;
  label: string;
  /** Loudness levels 0 to 100 across the call, or null when there are none. */
  bars: number[] | null;
  /** The listed length, shown until the browser has read the file's own. */
  durationMs: number | null;
  onUnplayable?: () => void;
}) {
  const audio = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [at, setAt] = useState(0);
  const [length, setLength] = useState(durationMs ? durationMs / 1000 : 0);
  const levels = bars && bars.length > 0 ? bars : FLAT_BARS;
  const done = length > 0 ? Math.min(1, at / length) : 0;

  // Taking the element out of the page does not reliably stop it: a closed or replaced call could keep playing with
  // no controls. On unmount, stop it and let go of the file.
  useEffect(() => {
    const element = audio.current;
    return () => {
      if (!element) return;
      element.pause();
      element.removeAttribute("src");
      element.load();
    };
  }, []);

  function toggle() {
    const element = audio.current;
    if (!element) return;
    if (element.paused) {
      // A refused start (the browser's own policy) leaves the button on Play; the error event covers a bad file.
      void Promise.resolve(element.play()).catch(() => setPlaying(false));
    } else element.pause();
  }

  function seek(seconds: number) {
    const element = audio.current;
    if (!element) return;
    const end = Number.isFinite(element.duration) && element.duration > 0 ? element.duration : length;
    const next = Math.max(0, Math.min(end, seconds));
    element.currentTime = next;
    setAt(next);
  }

  function seekFromClick(event: MouseEvent<HTMLDivElement>) {
    const box = event.currentTarget.getBoundingClientRect();
    if (box.width <= 0 || length <= 0) return;
    seek(((event.clientX - box.left) / box.width) * length);
  }

  function seekFromKey(event: KeyboardEvent<HTMLDivElement>) {
    const moves: Record<string, number> = { ArrowLeft: at - 5, ArrowDown: at - 5, ArrowRight: at + 5, ArrowUp: at + 5, Home: 0, End: length };
    const next = moves[event.key];
    if (next === undefined) return;
    event.preventDefault();
    seek(next);
  }

  function readLength() {
    const value = audio.current?.duration;
    if (value !== undefined && Number.isFinite(value) && value > 0) setLength(value);
  }

  return (
    <div className="call-player" role="group" aria-label={label}>
      <audio
        ref={audio}
        preload="metadata"
        src={src}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onTimeUpdate={() => setAt(audio.current?.currentTime ?? 0)}
        onLoadedMetadata={readLength}
        onDurationChange={readLength}
        onError={() => onUnplayable?.()}
      />
      <div className="call-player-row">
        <button type="button" className="call-play" aria-label={playing ? `Pause ${label}` : `Play ${label}`} onClick={toggle}>
          <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            {playing ? <path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" /> : <path d="M8 5.5v13l10.5-6.5z" />}
          </svg>
        </button>
        <div
          className="call-wave"
          role="slider"
          tabIndex={0}
          aria-label="Position in the call"
          aria-valuemin={0}
          aria-valuemax={Math.round(length)}
          aria-valuenow={Math.round(at)}
          aria-valuetext={`${clock(at)} of ${clock(length)}`}
          onClick={seekFromClick}
          onKeyDown={seekFromKey}
        >
          {levels.map((level, n) => (
            <span
              key={n}
              className={(n + 0.5) / levels.length <= done ? "played" : undefined}
              style={{ height: `${Math.max(8, Math.min(100, level))}%` }}
            />
          ))}
        </div>
      </div>
      <div className="call-times" aria-hidden="true">
        <span>{clock(at)}</span>
        <span>{clock(length)}</span>
      </div>
      <div className="call-skip">
        <button type="button" aria-label={`Back ${SKIP_SECONDS} seconds`} onClick={() => seek(at - SKIP_SECONDS)}>
          −{SKIP_SECONDS}
        </button>
        <button type="button" aria-label={`Forward ${SKIP_SECONDS} seconds`} onClick={() => seek(at + SKIP_SECONDS)}>
          +{SKIP_SECONDS}
        </button>
      </div>
    </div>
  );
}

/** Seconds as m:ss. */
export function clock(seconds: number): string {
  const whole = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}
