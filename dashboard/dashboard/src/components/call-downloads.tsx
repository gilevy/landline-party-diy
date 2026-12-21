import { useCallback, useEffect, useRef } from "react";
import type { CallDownloadResult, DashboardPort } from "@/port/types";

export const ONE_CALL_SAVED = "Downloaded. The zip holds the call's audio and, when there is one, transcript.json.";

export function selectedSaved(count: number): string {
  return `Downloaded a zip of the ${count === 1 ? "1 selected call" : `${count} selected calls`}. Any that could not be included are listed in skipped.txt.`;
}

/**
 * Hands a downloaded zip to the browser to save, for the phone's call log. The live adapter revokes the object URL
 * about 10 seconds later (`releaseDownload`); the next save, or the call log going away, revokes it too. Answers the
 * note to show: the Worker's refusal, or `done`.
 */
export function useZipSaver(port: DashboardPort): (result: CallDownloadResult, done: string) => { ok: boolean; text: string } {
  const lastUrl = useRef<string | null>(null);
  useEffect(
    () => () => {
      if (lastUrl.current) URL.revokeObjectURL(lastUrl.current);
    },
    [],
  );
  return useCallback(
    (result: CallDownloadResult, done: string) => {
      if (!result.ok) return { ok: false, text: result.message };
      if (lastUrl.current) URL.revokeObjectURL(lastUrl.current);
      const url = URL.createObjectURL(result.file);
      lastUrl.current = url;
      const link = document.createElement("a");
      link.href = url;
      link.download = result.filename;
      link.rel = "noopener";
      document.body.append(link);
      link.click();
      link.remove();
      port.releaseDownload?.(url);
      return { ok: true, text: done };
    },
    [port],
  );
}
