import { useEffect } from "react";
import { useLocation } from "react-router";
import { useDashboard } from "@/load-context";
import { pollPausesForEditor } from "./poll-pause";
import { LOCAL_OPERATOR } from "./sign-in";

/**
 * How often the kits and flows pages re-read the Worker, so presence, rings, and calls show without a manual reload.
 * Each read asks every kit's Durable Object for its state, so a deployed page polls less often, and never while hidden.
 */
export const LIVE_POLL_MS = LOCAL_OPERATOR ? 3_000 : 10_000;

/** Rendered inside the dashboard provider. A step editor is left alone so a refresh cannot race typed text. */
export function LivePoller() {
  const { reload } = useDashboard();
  const location = useLocation();
  const editing = pollPausesForEditor(location.pathname);
  useEffect(() => {
    if (editing) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void reload();
    }, LIVE_POLL_MS);
    return () => window.clearInterval(timer);
  }, [editing, reload]);
  return null;
}
