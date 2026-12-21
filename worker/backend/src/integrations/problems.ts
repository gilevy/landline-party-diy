import { integrationForInstance } from "../../../shared/contracts/integrations";

/**
 * Plain words for each integration's fixed check problem codes. A check stores only the code; these words are what the
 * dashboard shows. No text here ever comes from a provider's response.
 */
const PROBLEMS: Record<string, Record<string, string>> = {
  gemini: {
    key_refused: "Gemini refused the key. Check that it was copied in full and is enabled for the Gemini API.",
    model_missing: "The key works, but this Worker's Gemini model is not available to it.",
    unreachable: "Gemini could not be reached. Try the check again in a minute.",
    rate_limited: "Gemini says the key is over its quota right now.",
  },
  openai: {
    key_refused: "OpenAI refused the key. Check that it was copied in full and that the project has billing set up.",
    model_missing: "The key works, but this Worker's realtime model is not available to it.",
    unreachable: "OpenAI could not be reached. Try the check again in a minute.",
    rate_limited: "OpenAI says the key is over its quota right now.",
  },
  xai: {
    key_refused: "xAI refused the key. Check that it was copied in full and that the team has credits.",
    model_missing: "The key works, but this Worker's Grok voice model is not available to it.",
    unreachable: "xAI could not be reached. Try the check again in a minute.",
    rate_limited: "xAI says the key is over its quota right now.",
  },
  twilio: {
    key_refused: "Twilio refused the Account SID and auth token. Copy both again from the Twilio Console.",
    account_inactive: "Twilio says this account is suspended or closed.",
    number_missing: "The account works, but that phone number is not one of its Twilio numbers.",
    unreachable: "Twilio could not be reached. Try the check again in a minute.",
    rate_limited: "Twilio asked us to slow down. Try the check again in a minute.",
  },
  webhook: {
    refused: "The address answered, but refused the request (401 or 403). Check the address and any key in it.",
    not_found: "The address answered that there is nothing there (404). Copy it again.",
    redirect: "The address tried to send the request somewhere else. Use the final address instead.",
    bad_status: "The address answered with an error. Check that the service on it is running.",
    unreachable: "The address could not be reached. Check it, then try the check again.",
    rate_limited: "The address asked us to slow down. Try the check again in a minute.",
  },
  google_calendar: {
    not_connected: "Saved. Now press Connect Google account and allow read-only access to your calendar.",
    key_refused: "Google refused the OAuth client ID and secret. Copy both again from Google Cloud.",
    revoked: "Google no longer accepts this connection. It may have been removed, or it expired because the app is still in Testing. Connect again.",
    api_disabled: "The Google Calendar API is not turned on for this Google Cloud project. Turn it on, then check again.",
    calendar_missing: "That calendar was not found on the connected account.",
    unreachable: "Google could not be reached. Try the check again in a minute.",
    rate_limited: "Google asked us to slow down. Try the check again in a minute.",
  },
  sip: {
    token_refused: "The gateway answered, but refused the token.",
    not_a_gateway: "Something answered at that address, but it is not a SIP gateway for this kit.",
    gateway_silent: "The gateway connected, but did not report back. Check that it speaks this kit's gateway protocol.",
    not_registered: "The gateway answered, but could not sign in to the SIP server. Check the server, port, user name and password.",
    unreachable: "The gateway could not be reached. Check that it is running and reachable from the internet.",
  },
};

const FALLBACK = "The service could not be reached. Try the check again in a minute.";

export function problemText(integrationId: string, code: string): string {
  const own = PROBLEMS[integrationForInstance(integrationId)?.id ?? integrationId];
  return own?.[code] ?? own?.unreachable ?? FALLBACK;
}
