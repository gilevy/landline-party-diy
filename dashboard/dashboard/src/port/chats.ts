/** Chats exist only when capture features are actually implemented. Both stay false in contract v0. */
export function chatsAvailableFromCapture(
  input: { recordingImplemented: boolean; transcriptsImplemented: boolean } | null,
): boolean {
  if (!input) return false;
  return input.recordingImplemented === true && input.transcriptsImplemented === true;
}

export interface CaptureFlags {
  chatsAvailable: boolean;
  recordingImplemented: boolean;
  transcriptsImplemented: boolean;
}

export function captureFlagsOf(snapshot: {
  chatsAvailable: boolean;
  readiness: { recording: { implemented: boolean }; transcripts: { implemented: boolean } };
}): CaptureFlags {
  return {
    chatsAvailable: snapshot.chatsAvailable === true,
    recordingImplemented: snapshot.readiness.recording.implemented === true,
    transcriptsImplemented: snapshot.readiness.transcripts.implemented === true,
  };
}

/** The nav and the route each require the adapter flag and implemented capture. Either one alone stays closed. */
export function chatsOpen(snapshot: {
  chatsAvailable: boolean;
  readiness: { recording: { implemented: boolean }; transcripts: { implemented: boolean } };
} | null): boolean {
  if (!snapshot) return false;
  const flags = captureFlagsOf(snapshot);
  return flags.chatsAvailable && chatsAvailableFromCapture({
    recordingImplemented: flags.recordingImplemented,
    transcriptsImplemented: flags.transcriptsImplemented,
  });
}

/** Denial copy names every failed prerequisite, not only the first. */
export function chatsDenialReason(input: CaptureFlags | null): string {
  if (!input) {
    return "Chats are unavailable because the dashboard did not load. No transcript is shown.";
  }
  const failed: string[] = [];
  if (!input.recordingImplemented) failed.push("recordings are not implemented");
  if (!input.transcriptsImplemented) failed.push("transcripts are not implemented");
  if (!input.chatsAvailable) failed.push("this view has not turned chats on");
  if (failed.length === 0) {
    return "Chats are unavailable. Direct access is denied. No transcript or recording is shown.";
  }
  const first = failed[0];
  if (!first) {
    return "Chats are unavailable. Direct access is denied. No transcript or recording is shown.";
  }
  const listed = [`${first.slice(0, 1).toUpperCase()}${first.slice(1)}`, ...failed.slice(1)].join("; ");
  return `Chats are unavailable. Direct access is denied. ${listed}. The public default is off. No transcript or recording is shown.`;
}
