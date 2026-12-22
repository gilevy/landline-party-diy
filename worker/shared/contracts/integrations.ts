/**
 * The integrations catalog: every outside service this DIY kit can connect to, declared in one place.
 *
 * The Worker builds its integrations status route from this list and the dashboard draws its Integrations page and
 * the flow builder's step list from it, so adding a provider starts here and nowhere else names one. An entry
 * that is `coming_soon` has no adapter yet: the Worker reports it as `not_available` and stores nothing for it.
 *
 * This file is kept identical in `worker/shared/contracts/` and `dashboard/shared/contracts/`.
 */

export const INTEGRATION_CATEGORIES = [
  { id: "ai_voice", title: "AI voices", note: "Talk to AI steps use one of these." },
  { id: "speech", title: "Voices for spoken messages", note: "How Say a message steps sound." },
  { id: "telephony", title: "Phone lines", note: "Call or text numbers outside your own phones." },
  { id: "smart_home", title: "Smart home", note: "Let something in your home ring a phone." },
  { id: "info", title: "Information", note: "Things a phone can read out to the caller." },
  { id: "automation", title: "Automation", note: "Connect flows to your own tools." },
] as const;

export type IntegrationCategory = (typeof INTEGRATION_CATEGORIES)[number]["id"];
export type IntegrationAvailability = "available" | "coming_soon";

/**
 * One thing the user types to set an integration up. A `secret` field is write-only: the Worker encrypts it and never
 * returns any part of it. Any other field is a setting, saved alongside and shown back on the card. Every save sends
 * every field, so a secret is never left paired with settings it was not entered with.
 */
export interface IntegrationField {
  /** Key in the save request's `fields` object. */
  id: string;
  label: string;
  secret: boolean;
  /**
   * How a value is tidied before `pattern` is tested: `trim` strips surrounding whitespace; `phone` also drops spaces,
   * dashes, dots and brackets, so "+1 (555) 010-0000" is saved as "+15550100000".
   */
  normalize: "trim" | "phone";
  /** Regular expression source the tidied value must match in full. Both the dashboard and the Worker test it. */
  pattern: string;
  /** Shown under the field, and as the reason when a value does not match. */
  hint: string;
  placeholder?: string;
  /** A fixed list to choose from. The form shows a menu, and `pattern` lists the same values. */
  options?: readonly string[];
  /** May be left empty. An empty optional field is not saved at all. */
  optional?: true;
  /**
   * The value is an address the Worker will connect to. The Worker's address rules apply on top of `pattern`:
   * the scheme named here, a public host name (no IP address, no local or reserved name), no user name or password.
   * `host` is a bare host name that something else connects to (a SIP server, reached by the gateway); the same host
   * rules apply.
   */
  address?: "https" | "wss" | "host";
  /**
   * For a secret address: the Worker also saves its host name as the setting `<id>Host`, so the card can say where it
   * sends without showing the address itself (an IFTTT address carries its key in the path).
   */
  showHost?: true;
}

/** The single API key field that Gemini (and later AI voice providers) use. */
const API_KEY_FIELD: IntegrationField = {
  id: "apiKey",
  label: "API key",
  secret: true,
  normalize: "trim",
  pattern: "[\\x21-\\x7e]{20,256}",
  hint: "Paste the whole key, with no spaces.",
};

export interface IntegrationEntry {
  /** Stable id used in routes and storage. Never shown to the user. */
  id: string;
  name: string;
  category: IntegrationCategory;
  availability: IntegrationAvailability;
  /** One plain sentence on what it does for a phone. */
  summary: string;
  /** What the user enters to set it up. Only `available` entries have a set-up form. */
  credential: "api_key" | "account" | "address" | "none";
  /** Under "Advanced": the user supplies an address, so the Worker's address rules apply. */
  advanced?: true;
  /** What it already does on today's Worker, beyond the steps it adds. Shown on the card in plain words. */
  today?: string;
  /** What the set-up form asks for. Every `available` entry has at least one secret field. */
  fields?: readonly IntegrationField[];
  /**
   * After its fields are saved, the account is connected by signing in with the provider (OAuth): the card shows a
   * Connect button, and the address to register with the provider as the sign-in's return address.
   */
  connect?: "google";
  /**
   * Several of these can be set up at once, at most this many, each told apart by its first field (a name). The first
   * one set up is stored under the entry's own id; each one added after it gets an instance id, `<id>_<8 hex>`.
   */
  multiple?: number;
}

export const INTEGRATIONS: readonly IntegrationEntry[] = [
  {
    id: "gemini",
    name: "Gemini",
    category: "ai_voice",
    availability: "available",
    summary: "Google's live voice AI. A caller talks and Gemini talks back.",
    credential: "api_key",
    fields: [API_KEY_FIELD],
  },
  {
    id: "openai",
    name: "ChatGPT",
    category: "ai_voice",
    availability: "available",
    summary: "OpenAI's realtime voice (gpt-realtime), as an alternative AI voice.",
    credential: "api_key",
    today:
      "New: set-up and the key check. Choose ChatGPT and one of its voices in a Talk to AI step. Not yet tried on a real phone call.",
    fields: [{ ...API_KEY_FIELD, hint: "An OpenAI API key, from platform.openai.com, API keys. Paste the whole key, with no spaces." }],
  },
  {
    id: "xai",
    name: "xAI",
    category: "ai_voice",
    availability: "available",
    summary: "xAI's Grok voice agent, as an alternative AI voice.",
    credential: "api_key",
    today:
      "New: set-up and the key check. Choose xAI and one of its voices in a Talk to AI step. Not yet tried on a real phone call.",
    fields: [{ ...API_KEY_FIELD, hint: "An xAI API key, from console.x.ai, API keys. Paste the whole key, with no spaces." }],
  },
  {
    id: "elevenlabs",
    name: "ElevenLabs",
    category: "speech",
    availability: "coming_soon",
    summary: "Natural voices for the messages a phone says.",
    credential: "api_key",
  },
  {
    id: "twilio",
    name: "Twilio",
    category: "telephony",
    availability: "available",
    summary: "Your Twilio account and number, for calling and texting real phone numbers.",
    credential: "account",
    fields: [
      {
        id: "accountSid",
        label: "Account SID",
        secret: false,
        normalize: "trim",
        pattern: "AC[0-9a-fA-F]{32}",
        hint: "Starts with AC, then 32 letters and digits. It is on the Twilio Console's front page.",
        placeholder: "AC…",
      },
      {
        id: "authToken",
        label: "Auth token",
        secret: true,
        normalize: "trim",
        pattern: "[0-9a-fA-F]{32}",
        hint: "32 letters and digits, next to the Account SID. Click Show in the Console to copy it.",
      },
      {
        id: "callerNumber",
        label: "Twilio phone number",
        secret: false,
        normalize: "phone",
        pattern: "\\+[1-9][0-9]{7,14}",
        hint: "A number you bought in Twilio, with + and the country code, like +15550100000. Calls and texts come from it.",
        placeholder: "+1…",
      },
    ],
  },
  {
    id: "sip",
    name: "SIP line",
    category: "telephony",
    availability: "available",
    summary: "Connect your own SIP providers or PBX through a gateway you run. Add a line for each account.",
    credential: "address",
    advanced: true,
    multiple: 5,
    today:
      "Works today: set-up, and a check that your gateway answers and has signed in to your SIP server. A Worker cannot carry SIP call audio itself, so calls always go through the gateway.",
    fields: [
      {
        id: "lineName",
        label: "Line name",
        secret: false,
        normalize: "trim",
        pattern: "[^\\x00-\\x1f\\x7f]{1,40}",
        hint: "A name to tell this line apart from your others, like Home line or Office. Up to 40 characters.",
        placeholder: "Home line",
        // Left empty, the dashboard calls it SIP line 1, 2 and so on. Optional also lets an older dashboard save a line.
        optional: true,
      },
      {
        id: "gatewayUrl",
        label: "Gateway address",
        secret: false,
        normalize: "trim",
        pattern: "wss://[\\x21-\\x7e]{4,500}",
        hint: "The wss:// address of the SIP gateway you run. It must be reachable from the internet.",
        placeholder: "wss://",
        address: "wss",
      },
      {
        id: "gatewayToken",
        label: "Gateway token",
        secret: true,
        normalize: "trim",
        pattern: "[\\x21-\\x7e]{20,256}",
        hint: "The token your gateway expects, at least 20 characters. Sent only to the gateway address above.",
      },
      {
        id: "sipServer",
        label: "SIP server",
        secret: false,
        normalize: "trim",
        pattern: "[A-Za-z0-9.-]{3,253}",
        hint: "Your SIP provider's or PBX's host name, like sip.example.com. No IP addresses.",
        placeholder: "sip.example.com",
        address: "host",
      },
      {
        id: "sipPort",
        label: "SIP port",
        secret: false,
        normalize: "trim",
        pattern: "[1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5]",
        hint: "Usually 5061 for TLS, 5060 for TCP or UDP.",
        placeholder: "5061",
      },
      {
        id: "transport",
        label: "Transport",
        secret: false,
        normalize: "trim",
        pattern: "tls|tcp|udp",
        hint: "TLS if your provider offers it.",
        options: ["tls", "tcp", "udp"],
      },
      {
        id: "sipUsername",
        label: "SIP user name",
        secret: false,
        normalize: "trim",
        pattern: "[\\x21-\\x7e]{1,128}",
        hint: "The user name or extension your provider gave you.",
      },
      {
        id: "sipPassword",
        label: "SIP password",
        secret: true,
        normalize: "trim",
        pattern: "[\\x21-\\x7e]{1,128}",
        hint: "Sent only to your gateway, so it can sign in to the SIP server. Letters, digits and symbols, with no spaces.",
      },
      {
        id: "callerId",
        label: "Caller ID (optional)",
        secret: false,
        normalize: "phone",
        pattern: "\\+[1-9][0-9]{7,14}",
        hint: "The number people see when a phone calls out, with + and the country code. Your provider must allow it.",
        placeholder: "+1…",
        optional: true,
      },
    ],
  },
  {
    id: "home_assistant",
    name: "Home Assistant",
    category: "smart_home",
    availability: "coming_soon",
    summary: "Ring a phone when the doorbell rings or a button is pressed.",
    credential: "address",
  },
  {
    id: "google_calendar",
    name: "Google Calendar",
    category: "info",
    availability: "available",
    summary: "Read your day's events to whoever picks up, or let Talk to AI go through them with you.",
    credential: "account",
    connect: "google",
    today:
      "Works today: Read my calendar steps, read-only. Uses your own Google Cloud OAuth client; which calendar and what to read are set in each step.",
    fields: [
      {
        id: "clientId",
        label: "OAuth client ID",
        secret: false,
        normalize: "trim",
        pattern: "[0-9]{6,30}-[0-9a-z]{10,64}\\.apps\\.googleusercontent\\.com",
        hint: "From Google Cloud, APIs and Services, Credentials: a Web application client. It ends in .apps.googleusercontent.com.",
        placeholder: "1234…apps.googleusercontent.com",
      },
      {
        id: "clientSecret",
        label: "OAuth client secret",
        secret: true,
        normalize: "trim",
        pattern: "[\\x21-\\x7e]{16,128}",
        hint: "Shown next to the client ID. Sent only to Google.",
      },
    ],
  },
  {
    id: "weather_news",
    name: "Weather and news",
    category: "info",
    availability: "coming_soon",
    summary: "A short morning briefing of the weather and headlines.",
    credential: "none",
  },
  {
    id: "webhook",
    name: "Webhook or IFTTT",
    category: "automation",
    availability: "available",
    summary: "Tell another service, like IFTTT, Zapier or your own server, each time a call ends.",
    credential: "address",
    advanced: true,
    today:
      "Works today: after every call, the address gets a short message saying which phone, which way, how it ended and how long it took. No audio, words or phone numbers are sent. Send to a webhook steps in a flow use the address typed in the step, and are signed with this signing secret when one is set.",
    fields: [
      {
        id: "url",
        label: "Webhook address",
        secret: true,
        normalize: "trim",
        pattern: "https://[\\x21-\\x7e]{4,500}",
        hint: "Starts with https://. For IFTTT, it is the address on the Webhooks service's Documentation page.",
        placeholder: "https://",
        address: "https",
        showHost: true,
      },
      {
        id: "signingSecret",
        label: "Signing secret (optional)",
        secret: true,
        normalize: "trim",
        pattern: "[\\x21-\\x7e]{16,128}",
        hint: "If you set one, each request carries an X-Yada-Signature header your server can check, Send to a webhook steps' requests too. At least 16 characters.",
        optional: true,
      },
    ],
  },
  {
    id: "websocket",
    name: "Custom voice service",
    category: "ai_voice",
    availability: "coming_soon",
    summary: "Your own voice AI over a WebSocket, using this kit's documented protocol.",
    credential: "address",
    advanced: true,
  },
];

/**
 * Things a flow can do, and the integration each one needs. The builder lists these; a step whose integration
 * is not available yet is shown as coming soon. `integrationId: null` needs nothing outside the kit.
 */
export interface BuilderStepEntry {
  id: string;
  name: string;
  summary: string;
  integrationId: string | null;
  /** True when today's Worker runs this step in a call. A step that does not run yet is shown as coming soon. */
  runs: boolean;
}

export const BUILDER_STEPS: readonly BuilderStepEntry[] = [
  { id: "say", name: "Say a message", summary: "The phone speaks words you type, then talks to the AI or hangs up.", integrationId: null, runs: true },
  { id: "ask", name: "Ask a question", summary: "The phone asks something and hears the answer: keys pressed on the keypad, or a spoken reply.", integrationId: null, runs: true },
  { id: "keypad_menu", name: "Keypad menu", summary: "Ask the caller to press a key. Each key sends a webhook, leaves a message for an agent, or says something.", integrationId: null, runs: true },
  { id: "talk_to_ai", name: "Talk to AI", summary: "The caller has a conversation with an AI voice.", integrationId: "gemini", runs: true },
  { id: "call_phone", name: "Call another phone", summary: "Ring one of your own phones and connect the call.", integrationId: null, runs: false },
  { id: "call_number", name: "Call a number", summary: "Ring a real phone number outside your phones.", integrationId: "twilio", runs: false },
  { id: "send_text", name: "Send a text", summary: "Send a text message to a number you choose.", integrationId: "twilio", runs: true },
  { id: "read_calendar", name: "Read my calendar", summary: "Read out your events, or hand them to Talk to AI.", integrationId: "google_calendar", runs: true },
  { id: "briefing", name: "Weather and news", summary: "Read a short briefing.", integrationId: "weather_news", runs: false },
  { id: "notify", name: "Send to a webhook", summary: "POST the call's answers to an address you type in the step, such as IFTTT or Zapier.", integrationId: null, runs: true },
];

/**
 * The named AI agents a Talk to AI step can use. Each step picks its own (`AgentStep.provider`, absent: Gemini) and one
 * of that agent's voices (ai-voices.ts); Integrations holds only each agent's key.
 */
export const AI_VOICE_IDS = ["gemini", "openai", "xai"] as const;
export type AiVoiceId = (typeof AI_VOICE_IDS)[number];

export function isAiVoiceId(value: unknown): value is AiVoiceId {
  return typeof value === "string" && (AI_VOICE_IDS as readonly string[]).includes(value);
}

export function integrationById(id: string): IntegrationEntry | undefined {
  return INTEGRATIONS.find((entry) => entry.id === id);
}

const INSTANCE_ID = /^([a-z][a-z0-9]{1,15})_([0-9a-f]{8})$/;

/**
 * The catalog entry an id belongs to: the entry itself, or, for an entry that allows `multiple`, one of its added
 * instances (`sip_0a1b2c3d`). Undefined for anything else.
 */
export function integrationForInstance(id: string): IntegrationEntry | undefined {
  const direct = integrationById(id);
  if (direct) return direct;
  const match = INSTANCE_ID.exec(id);
  const base = match ? integrationById(match[1] ?? "") : undefined;
  return base?.multiple ? base : undefined;
}

/** The tidied form of a typed value, before its pattern is tested. */
export function normalizeFieldValue(field: IntegrationField, raw: string): string {
  const trimmed = raw.trim();
  return field.normalize === "phone" ? trimmed.replace(/[\s\-.()]/g, "") : trimmed;
}

/** True when a tidied value matches its field's pattern in full. An optional field may also be empty. */
export function fieldValueValid(field: IntegrationField, value: string): boolean {
  if (field.optional && value === "") return true;
  return new RegExp(`^(?:${field.pattern})$`).test(value);
}

/** The event a webhook integration sends when a call ends. No audio, transcript or phone number is ever in it. */
export interface WebhookCallEnded {
  event: "call.ended";
  /** ISO time the request was made. */
  sentAt: string;
  call: {
    callId: string;
    phoneId: string;
    phoneName: string | null;
    direction: "in" | "out";
    kind: "phone" | "ai" | "in_network" | "emergency";
    outcome: "answered" | "missed" | "rejected" | "failed";
    startedAt: string;
    endedAt: string;
    durationSeconds: number;
  };
}

/**
 * What a Send to a webhook step POSTs: the call's answers so far, newest last, and which phone and flow it came from.
 * `value1` to `value3` repeat the newest answer, the question's name and the phone's name, the shape IFTTT's Webhooks
 * service reads, so an IFTTT applet can use them directly. Keys pressed are sent as typed; a spoken answer is the words
 * heard, never audio. `value` is null when nothing was heard before the question timed out.
 */
export interface WebhookStepEvent {
  event: "flow.step";
  sentAt: string;
  phoneId: string;
  phoneName: string | null;
  flow: { flowId: string; name: string; revision: number };
  stepId: string;
  answer: WebhookAnswer | null;
  answers: WebhookAnswer[];
  value1: string;
  value2: string;
  value3: string;
}

export interface WebhookAnswer {
  stepId: string;
  /** The question's label, when it has one. */
  label: string | null;
  input: "keypad" | "voice";
  value: string | null;
}

/** The request a webhook check sends, so the receiver can tell it apart from a real call. */
export interface WebhookTest {
  event: "integration.test";
  sentAt: string;
}

/** Integration ids that have a working adapter on this Worker. */
export function availableIntegrationIds(): string[] {
  return INTEGRATIONS.filter((entry) => entry.availability === "available").map((entry) => entry.id);
}

/**
 * One integration's status as the Worker reports it. No field ever carries key material, not even a part of one.
 * - `not_available`: catalog entry with no adapter yet (coming soon).
 * - `not_set_up`: available, no key saved and no server secret.
 * - `server_secret`: the Worker owner set a secret (for Gemini, `GEMINI_API_KEY`); saving a key here takes over.
 * - `saved`: a key was saved from the dashboard and has not been checked since.
 * - `working` / `not_working`: the last check's result.
 * - `unreadable`: a saved key can no longer be decrypted (the Worker's encryption secret changed). Save it again.
 */
export type IntegrationState = "not_available" | "not_set_up" | "server_secret" | "saved" | "working" | "not_working" | "unreadable";

export interface IntegrationStatus {
  id: string;
  state: IntegrationState;
  /** ISO time the dashboard key was saved, or null. */
  savedAt: string | null;
  /** ISO time of the last check, or null. */
  checkedAt: string | null;
  /** Plain reason for `not_working`, else null. Never contains a provider's raw response. */
  problem: string | null;
  /** True when Talk to AI steps (or this integration's steps) would be able to use it on the next call. */
  usable: boolean;
  /**
   * The non-secret fields as saved (for Twilio, the Account SID and phone number), or null when nothing is saved.
   * Never holds a secret field.
   */
  settings: Record<string, string> | null;
}

export const INTEGRATION_KEY_LIMITS = { minLength: 20, maxLength: 256 } as const;
