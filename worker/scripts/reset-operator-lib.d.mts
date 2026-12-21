export function resetTargetAllowed(rawUrl: string): { ok: true; url: URL } | { ok: false; error: "invalid_url" | "https_required" };
export function requestOperatorReset(input: {
  token: string;
  url: string;
  origin: string;
  /** The operator to reset. Required by the Worker once it has more than one operator. */
  username?: string;
  fetchImpl?: (input: string, init: RequestInit) => Promise<Response>;
}): Promise<
  | { ok: true; password: string; username?: string }
  | {
      ok: false;
      error:
        | "missing_input"
        | "invalid_username"
        | "invalid_url"
        | "https_required"
        | "request_failed"
        | "redirect_refused"
        | "username_required"
        | "unknown_operator"
        | "rate_limited"
        | "reset_failed"
        | "reset_wrong_account";
    }
>;
