import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { buildReadiness, type FlowStep } from "../../shared/contracts/index";
import { INTEGRATIONS, type IntegrationStatus } from "../../shared/contracts/integrations";
import { WorkerHttpAdapter, type WorkerDashboardBody } from "../live/http-adapter";
import { IntegrationKeyForm } from "../live/integration-key-form";
import { SamplePreviewAdapter } from "../preview/sample-adapter";
import { renderAt } from "./render";
import { readFlowTexts as readFlowTextsOf } from "../src/port/flow-texts";

/* Integrations: the catalog page, the write-only key form on the live entry, and the step list under a flow. */

const LIVE = { integrationKeyForm: (props: Parameters<typeof IntegrationKeyForm>[0]) => <IntegrationKeyForm {...props} /> };
const KEY = "AIzaMadeUpDashboardKey-0123456789abcdef";
const TWILIO_SID = "AC0123456789abcdef0123456789abcdef";
const TWILIO_TOKEN = "fedcba9876543210fedcba9876543210";
const AGENT: FlowStep = { id: "agent_entry", type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: null };

function row(id: string, state: IntegrationStatus["state"], extra: Partial<IntegrationStatus> = {}): IntegrationStatus {
  return { id, state, savedAt: null, checkedAt: null, problem: null, usable: state !== "not_available" && state !== "not_set_up", settings: null, ...extra };
}

function fakeWorker(initial: IntegrationStatus["state"] = "not_set_up", checkResult: IntegrationStatus["state"] = "working", options: { shared?: boolean; failApplyOnce?: boolean; oneSipLine?: boolean } = {}) {
  let gemini = row("gemini", initial);
  let twilio = row("twilio", "not_set_up");
  let webhook = row("webhook", "not_set_up");
  let google = row("google_calendar", "not_set_up");
  let xai = row("xai", "not_set_up");
  const calls: { method: string; path: string; body: unknown; csrf: string | null }[] = [];
  let sipLines: IntegrationStatus[] = [];
  let alarms: Record<string, unknown>[] = [];
  let timeZone = "UTC";
  let pending: Record<string, unknown> | null = null;
  let failApply = options.failApplyOnce === true;
  const forks: { kitId: string; body: Record<string, unknown> }[] = [];
  const dashboard: WorkerDashboardBody = {
    contractVersion: "v0.2",
    contractRevision: 7,
    groups: [{ groupId: "group_front_room", displayName: "Front Room", ringPolicy: "all_idle_kits", ringSeconds: 30, version: 1, kitCount: 1 }],
    kits: [
      {
        kitId: "kit_desk",
        displayName: "Desk Handset",
        groupId: "group_front_room",
        presence: { presence: "fresh", status: "idle" },
        deviceCredential: true,
        assignment: { flowId: "flow_agent_first_desk", revision: 1, entryStepId: "agent_entry", entryType: "agent" },
      },
    ],
    flows: [{ flowId: "flow_agent_first_desk", applied: { schemaVersion: "v0", flowId: "flow_agent_first_desk", name: "Agent first desk", revision: 1, entryStepId: "agent_entry", steps: [AGENT] }, draft: null }],
    prompts: [{ promptId: "prompt_adult_desk", text: "Operator-authored desk prompt." }],
    readiness: buildReadiness({ secretPresent: false, kitOptedIn: false, modelSetting: "gemini-3.8-live" }) as unknown as Record<string, unknown>,
  };
  if (options.shared) {
    dashboard.flowFork = true;
    dashboard.kits.push({ ...dashboard.kits[0]!, kitId: "kit_hall", displayName: "Hall Phone" });
  }
  const list = () => INTEGRATIONS.map((entry) => (entry.id === "gemini" ? gemini : entry.id === "twilio" ? twilio : entry.id === "webhook" ? webhook : entry.id === "google_calendar" ? google : entry.id === "xai" ? xai : entry.id === "openai" ? row("openai", "not_set_up") : row(entry.id, "not_available")));
  const fetchImpl: typeof fetch = async (input, init) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const reply = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
    if (method === "GET" && path === "/v0/dashboard") return reply(200, dashboard);
    calls.push({ method, path, body, csrf: new Headers(init?.headers).get("x-yy-request") });
    if (method === "GET" && path === "/v0/integrations") {
      // `oneSipLine` stands in for a Worker from before several SIP lines, which sends no instances.
      return reply(200, {
        integrations: list(),
        ...(options.oneSipLine ? {} : { instances: { sip: sipLines } }),
        keyStoreReady: true,
        returnAddresses: { google_calendar: "https://worker.example.com/v0/integrations/google_calendar/callback" },
      });
    }
    if (method === "POST" && path === "/v0/integrations/google_calendar/key") {
      const fields = body?.fields ?? {};
      google = row("google_calendar", "saved", {
        savedAt: "2026-12-08T05:00:00.000Z",
        usable: false,
        problem: "Saved. Now press Connect Google account and allow read-only access to your calendar.",
        settings: { clientId: fields.clientId },
      });
      return reply(200, { integration: google });
    }
    if (method === "POST" && path === "/v0/integrations/google_calendar/connect") {
      return reply(200, { url: "https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=signed" });
    }
    if (method === "POST" && path === "/v0/integrations/sip/add") {
      if (sipLines.length >= 5) return reply(409, { error: "limit_reached", max: 5 });
      const fields = (body as { fields: Record<string, string> }).fields;
      const id = sipLines.some((line) => line.id === "sip") ? `sip_${String(sipLines.length).padStart(8, "0")}` : "sip";
      const { gatewayToken: _token, sipPassword: _password, ...settings } = fields;
      const line = row(id, "working", { savedAt: "2026-11-25T15:00:00.000Z", checkedAt: "2026-11-25T15:00:01.000Z", usable: true, settings });
      sipLines = [...sipLines, line];
      return reply(200, { integration: line });
    }
    const sipRemove = /^\/v0\/integrations\/(sip(?:_[0-9a-f]{8})?)\/key\/delete$/.exec(path);
    if (method === "POST" && sipRemove) {
      sipLines = sipLines.filter((line) => line.id !== sipRemove[1]);
      return reply(200, { integration: row(sipRemove[1] ?? "sip", "not_set_up") });
    }
    if (method === "POST" && path === "/v0/integrations/xai/key") {
      xai = row("xai", "working", { savedAt: "2026-12-10T20:00:00.000Z", checkedAt: "2026-12-10T20:00:01.000Z", usable: true });
      return reply(200, { integration: xai });
    }
    if (method === "POST" && path === "/v0/integrations/gemini/key") {
      // Reads only the top-level key, as a Worker from before multi-field set-up does.
      if (typeof body?.apiKey !== "string" || body.apiKey.length < 20) return reply(400, { error: "invalid_key" });
      gemini = row("gemini", checkResult, {
        savedAt: "2026-11-24T20:00:00.000Z",
        checkedAt: "2026-11-24T20:00:01.000Z",
        problem: checkResult === "not_working" ? "Gemini refused the key." : null,
        usable: true,
      });
      return reply(200, { integration: gemini });
    }
    if (method === "POST" && path === "/v0/integrations/gemini/key/delete") {
      gemini = row("gemini", "not_set_up");
      return reply(200, { integration: gemini });
    }
    if (method === "POST" && path === "/v0/integrations/gemini/check") return reply(200, { integration: gemini });
    if (method === "POST" && path === "/v0/integrations/webhook/key") {
      const url = String(body?.fields?.url ?? "");
      if (url.includes("10.0.0.8")) return reply(400, { error: "invalid_address", field: "url", problem: "Use a host name, not an IP address." });
      webhook = row("webhook", "working", { savedAt: "2026-11-25T15:00:00.000Z", checkedAt: "2026-11-25T15:00:01.000Z", usable: true, settings: { urlHost: new URL(url).host } });
      return reply(200, { integration: webhook });
    }
    if (method === "POST" && path === "/v0/integrations/twilio/key") {
      const fields = body?.fields ?? {};
      twilio = row("twilio", "working", {
        savedAt: "2026-11-25T15:00:00.000Z",
        checkedAt: "2026-11-25T15:00:01.000Z",
        usable: true,
        settings: { accountSid: fields.accountSid, callerNumber: fields.callerNumber },
      });
      return reply(200, { integration: twilio });
    }
    if (method === "GET" && path === "/v0/companions") return reply(200, { devices: [], pinConfigured: false });
    if (method === "GET" && path === "/v0/agents") {
      return reply(200, {
        agents: [
          { agentId: "agt_00000000000000a1", name: "Robin's helper", state: "active", kitIds: ["kit_desk"], scopes: ["messages", "ring", "live"] },
          { agentId: "agt_00000000000000a2", name: "Sam's helper", state: "active", kitIds: ["kit_other"], scopes: ["messages"] },
        ],
        phones: [{ kitId: "kit_desk", access: "messages" }],
      });
    }
    if (method === "GET" && path === "/v0/alarms") return reply(200, { alarms, timeZone });
    if (method === "POST" && path === "/v0/household/time-zone") {
      timeZone = String((body as { timeZone: string }).timeZone);
      return reply(200, { timeZone, alarms });
    }
    if (method === "POST" && path === "/v0/alarms") {
      const alarm = { ...(body as Record<string, unknown>), alarmId: `alm_${String(alarms.length + 1).padStart(12, "0")}`, nextRingAt: "2026-11-26T12:00:00.000Z", lastRangAt: null, lastOutcome: null };
      alarms = [...alarms, alarm];
      return reply(201, { alarm });
    }
    const alarmPath = /^\/v0\/alarms\/(alm_[0-9a-f]{12})(\/delete)?$/.exec(path);
    if (method === "POST" && alarmPath) {
      const found = alarms.find((item) => item.alarmId === alarmPath[1]);
      if (!found) return reply(404, { error: "not_found" });
      if (alarmPath[2]) {
        alarms = alarms.filter((item) => item !== found);
        return reply(200, { removed: alarmPath[1] });
      }
      const changed = { ...found, ...(body as Record<string, unknown>), nextRingAt: (body as { enabled: boolean }).enabled ? found.nextRingAt : null };
      alarms = alarms.map((item) => (item === found ? changed : item));
      return reply(200, { alarm: changed });
    }
    if (method === "POST" && path === "/v0/flows") {
      const { baseRevision, ...definition } = body as Record<string, unknown>;
      const applied = dashboard.flows[0]!.applied as { revision: number };
      const head = (dashboard.flows[0]!.draft as { revision: number } | null)?.revision ?? applied.revision;
      if (baseRevision !== head) return reply(409, { error: "conflict" });
      pending = { ...definition, revision: head + 1 };
      dashboard.flows[0] = { ...dashboard.flows[0]!, draft: pending as never };
      return reply(201, { flowId: definition.flowId, revision: head + 1 });
    }
    if (method === "POST" && path === "/v0/flows/flow_agent_first_desk/apply" && failApply) {
      failApply = false;
      return reply(503, { error: "unavailable" });
    }
    if (method === "POST" && path === "/v0/kits/kit_desk/flow/fork") {
      forks.push({ kitId: "kit_desk", body: body as Record<string, unknown> });
      return reply(201, { flowId: "flow_desk_own", revision: 1, kitId: "kit_desk" });
    }
    if (method === "POST" && path === "/v0/flows/flow_agent_first_desk/apply" && pending) {
      dashboard.flows[0] = { ...dashboard.flows[0]!, applied: pending as never, draft: null };
      const steps = pending.steps as FlowStep[];
      dashboard.kits[0]!.assignment = { flowId: "flow_agent_first_desk", revision: pending.revision as number, entryStepId: String(pending.entryStepId), entryType: steps.find((step) => step.id === pending!.entryStepId)?.type ?? "agent" } as never;
      pending = null;
      return reply(200, { applied: true });
    }
    return reply(404, { error: "not_found" });
  };
  return { fetchImpl, calls, forks, sipLines: () => sipLines, alarms: () => alarms, timeZone: () => timeZone, flow: () => dashboard.flows[0]!.applied as unknown as { revision: number; entryStepId: string; steps: FlowStep[] } };
}

async function livePort(worker: ReturnType<typeof fakeWorker>) {
  const port = new WorkerHttpAdapter({ fetchImpl: worker.fetchImpl });
  return port;
}

async function fillSipLine(user: ReturnType<typeof userEvent.setup>, name: string | null, username: string): Promise<void> {
  if (name !== null) await user.type(screen.getByLabelText("Line name"), name);
  await user.type(screen.getByLabelText("Gateway address"), "wss://gateway.example.com/yada");
  await user.type(screen.getByLabelText("Gateway token"), "gateway-token-0123456789abcdef");
  await user.type(screen.getByLabelText("SIP server"), "sip.example.com");
  await user.type(screen.getByLabelText("SIP port"), "5060");
  await user.selectOptions(screen.getByLabelText("Transport"), "udp");
  await user.type(screen.getByLabelText("SIP user name"), username);
  await user.type(screen.getByLabelText("SIP password"), "sip-pass");
  await user.click(screen.getByRole("button", { name: "Save and check" }));
}

function card(name: string): HTMLElement {
  const heading = screen.getByRole("heading", { level: 3, name });
  const item = heading.closest("li");
  if (!item) throw new Error(`no card for ${name}`);
  return item;
}

describe("Integrations page", () => {
  it("is in the sidebar and lists every catalog entry, with Gemini and Twilio available", async () => {
    renderAt(new SamplePreviewAdapter(), "/integrations");
    expect(await screen.findByRole("heading", { level: 1, name: "Integrations" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Integrations" })).toHaveAttribute("aria-current", "page");
    for (const entry of INTEGRATIONS) expect(screen.getByRole("heading", { level: 3, name: entry.name })).toBeInTheDocument();
    await waitFor(() => expect(within(card("Gemini")).getByText("Not set up")).toBeInTheDocument());
    expect(within(card("Twilio")).getByText("Not set up")).toBeInTheDocument();
    expect(within(card("Twilio")).getByText(/The Call a number step does not run in calls yet/)).toBeInTheDocument();
    for (const name of ["Home Assistant", "Custom voice service"]) {
      expect(within(card(name)).getByText("Coming soon")).toBeInTheDocument();
      expect(within(card(name)).queryByRole("button")).toBeNull();
    }
    // What each integration adds to the builder.
    expect(within(card("Gemini")).getByText("Talk to AI")).toBeInTheDocument();
    expect(within(card("Twilio")).getByText("Send a text")).toBeInTheDocument();
    // The client-only entry has no key field and no set-up button.
    expect(document.querySelector('input[type="password"]')).toBeNull();
    expect(within(card("Gemini")).queryByRole("button", { name: "Set up" })).toBeNull();
    expect(screen.getByText(/never turns it on for a phone/)).toBeInTheDocument();
  });

  it("sets xAI up with a write-only key; the agent is chosen in the step, not here", async () => {
    const worker = fakeWorker("working");
    renderAt(await livePort(worker), "/integrations", 0, undefined, LIVE);
    const user = userEvent.setup();
    // No account-wide choice of AI voice: each Talk to AI step picks its agent and voice.
    await waitFor(() => card("xAI"));
    expect(screen.queryByLabelText("Talk to AI steps use")).toBeNull();
    // Every named AI voice adds Talk to AI.
    expect(within(card("xAI")).getByText("Talk to AI")).toBeInTheDocument();
    expect(within(card("ChatGPT")).getByText(/Not yet tried on a real phone call/)).toBeInTheDocument();

    await user.click(within(card("xAI")).getByRole("button", { name: "Set up" }));
    const field = screen.getByLabelText("API key");
    expect(field).toHaveAttribute("type", "password");
    await user.type(field, "xai-made-up-dashboard-key-0123456789");
    await user.click(screen.getByRole("button", { name: "Save and check" }));
    await waitFor(() => expect(within(card("xAI")).getByText("Working")).toBeInTheDocument());
    expect(document.body.innerHTML).not.toContain("xai-made-up-dashboard-key-0123456789");
    expect(worker.calls.some((call) => call.path === "/v0/integrations/ai-voice")).toBe(false);
  });

  it("saves a Gemini key once, write-only, and shows it working", async () => {
    const worker = fakeWorker();
    renderAt(await livePort(worker), "/integrations", 0, undefined, LIVE);
    const user = userEvent.setup();
    await user.click(await within(await waitFor(() => card("Gemini"))).findByRole("button", { name: "Set up" }));
    const field = screen.getByLabelText("API key");
    expect(field).toHaveAttribute("type", "password");
    await user.type(field, `  ${KEY} `);
    await user.click(screen.getByRole("button", { name: "Save and check" }));
    await waitFor(() => expect(within(card("Gemini")).getByText("Working")).toBeInTheDocument());
    const save = worker.calls.find((call) => call.path === "/v0/integrations/gemini/key");
    expect(save).toEqual(expect.objectContaining({ method: "POST", csrf: "1", body: { apiKey: KEY } }));
    expect(screen.queryByLabelText("API key")).toBeNull();
    expect(document.body.innerHTML).not.toContain(KEY);
    expect(within(card("Gemini")).getByText(/Key saved/)).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Gemini is working");

    await user.click(within(card("Gemini")).getByRole("button", { name: "Remove key" }));
    await waitFor(() => expect(within(card("Gemini")).getByText("Not set up")).toBeInTheDocument());
  });

  it("refuses an obviously partial key without sending it, and shows a refused key's reason", async () => {
    const worker = fakeWorker("not_set_up", "not_working");
    renderAt(await livePort(worker), "/integrations", 0, undefined, LIVE);
    const user = userEvent.setup();
    await user.click(await within(await waitFor(() => card("Gemini"))).findByRole("button", { name: "Set up" }));
    await user.type(screen.getByLabelText("API key"), "too-short");
    await user.click(screen.getByRole("button", { name: "Save and check" }));
    expect(screen.getByRole("alert")).toHaveTextContent("does not look like a whole key");
    expect(worker.calls.some((call) => call.path === "/v0/integrations/gemini/key")).toBe(false);
    await user.clear(screen.getByLabelText("API key"));
    await user.type(screen.getByLabelText("API key"), KEY);
    await user.click(screen.getByRole("button", { name: "Save and check" }));
    await waitFor(() => expect(within(card("Gemini")).getByText("Not working")).toBeInTheDocument());
    expect(within(card("Gemini")).getByText("Gemini refused the key.")).toBeInTheDocument();
  });

  it("sets Twilio up with three fields, keeps the token write-only, and shows the saved settings", async () => {
    const worker = fakeWorker();
    renderAt(await livePort(worker), "/integrations", 0, undefined, LIVE);
    const user = userEvent.setup();
    await user.click(await within(await waitFor(() => card("Twilio"))).findByRole("button", { name: "Set up" }));
    expect(screen.getByLabelText("Account SID")).toHaveAttribute("type", "text");
    expect(screen.getByLabelText("Auth token")).toHaveAttribute("type", "password");
    expect(screen.getByLabelText("Twilio phone number")).toHaveAttribute("type", "tel");
    await user.type(screen.getByLabelText("Account SID"), TWILIO_SID);
    await user.type(screen.getByLabelText("Auth token"), TWILIO_TOKEN);
    await user.type(screen.getByLabelText("Twilio phone number"), "555 010 0000");
    await user.click(screen.getByRole("button", { name: "Save and check" }));
    // A number without its country code is caught before anything is sent.
    expect(screen.getByRole("alert")).toHaveTextContent("Twilio phone number:");
    expect(worker.calls.some((call) => call.path === "/v0/integrations/twilio/key")).toBe(false);
    await user.clear(screen.getByLabelText("Twilio phone number"));
    await user.type(screen.getByLabelText("Twilio phone number"), "+1 (555) 010-0000");
    await user.click(screen.getByRole("button", { name: "Save and check" }));
    await waitFor(() => expect(within(card("Twilio")).getByText("Working")).toBeInTheDocument());
    const save = worker.calls.find((call) => call.path === "/v0/integrations/twilio/key");
    expect(save?.body).toEqual({ fields: { accountSid: TWILIO_SID, authToken: TWILIO_TOKEN, callerNumber: "+15550100000" } });
    expect(document.body.innerHTML).not.toContain(TWILIO_TOKEN);
    expect(within(card("Twilio")).getByText(TWILIO_SID)).toBeInTheDocument();
    expect(within(card("Twilio")).getByText("+15550100000")).toBeInTheDocument();

    // Changing details fills in the settings again, never the token.
    await user.click(within(card("Twilio")).getByRole("button", { name: "Change details" }));
    expect(screen.getByLabelText("Account SID")).toHaveValue(TWILIO_SID);
    expect(screen.getByLabelText("Twilio phone number")).toHaveValue("+15550100000");
    expect(screen.getByLabelText("Auth token")).toHaveValue("");
  });

  it("sets a webhook up with its address write-only, and shows only the host", async () => {
    const worker = fakeWorker();
    renderAt(await livePort(worker), "/integrations", 0, undefined, LIVE);
    const user = userEvent.setup();
    const hook = await waitFor(() => card("Webhook or IFTTT"));
    expect(within(hook).getByText(/Works today: after every call/)).toBeInTheDocument();
    await user.click(await within(hook).findByRole("button", { name: "Set up" }));
    expect(screen.getByLabelText("Webhook address")).toHaveAttribute("type", "password");
    await user.type(screen.getByLabelText("Webhook address"), "https://10.0.0.8/hook");
    await user.click(screen.getByRole("button", { name: "Save and check" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Use a host name, not an IP address. Nothing was saved."));
    expect(screen.getByLabelText("Webhook address")).toHaveValue("");
    const address = "https://maker.ifttt.com/trigger/call_ended/json/with/key/secretkey0123456";
    await user.type(screen.getByLabelText("Webhook address"), address);
    await user.click(screen.getByRole("button", { name: "Save and check" }));
    await waitFor(() => expect(within(card("Webhook or IFTTT")).getByText("Working")).toBeInTheDocument());
    const saves = worker.calls.filter((call) => call.path === "/v0/integrations/webhook/key");
    expect(saves.at(-1)?.body).toEqual({ fields: { url: address, signingSecret: "" } });
    expect(document.body.innerHTML).not.toContain("secretkey0123456");
    expect(within(card("Webhook or IFTTT")).getByText("Sends to")).toBeInTheDocument();
    expect(within(card("Webhook or IFTTT")).getByText("maker.ifttt.com")).toBeInTheDocument();
  });

  it("sets a SIP line up with a name, a transport menu, two write-only secrets and the rest as settings", async () => {
    const worker = fakeWorker();
    renderAt(await livePort(worker), "/integrations", 0, undefined, LIVE);
    const user = userEvent.setup();
    await user.click(await within(await waitFor(() => card("SIP line"))).findByRole("button", { name: "Set up" }));
    expect(screen.getByText("Add a SIP line")).toBeInTheDocument();
    expect(screen.getByLabelText("Transport")).toHaveValue("tls");
    expect(screen.getByLabelText("Gateway token")).toHaveAttribute("type", "password");
    expect(screen.getByLabelText("SIP password")).toHaveAttribute("type", "password");
    expect(screen.getByLabelText("Gateway address")).toHaveAttribute("type", "text");
    await fillSipLine(user, "Home line", "1001");
    await waitFor(() => expect(worker.calls.some((call) => call.path === "/v0/integrations/sip/add")).toBe(true));
    expect(worker.calls.find((call) => call.path === "/v0/integrations/sip/add")?.body).toEqual({
      fields: {
        lineName: "Home line",
        gatewayUrl: "wss://gateway.example.com/yada",
        gatewayToken: "gateway-token-0123456789abcdef",
        sipServer: "sip.example.com",
        sipPort: "5060",
        transport: "udp",
        sipUsername: "1001",
        sipPassword: "sip-pass",
        callerId: "",
      },
    });
    expect(await within(card("SIP line")).findByRole("heading", { level: 4, name: "Home line" })).toBeInTheDocument();
  });

  it("adds a second named SIP line, and removes one without touching the other", async () => {
    const worker = fakeWorker();
    renderAt(await livePort(worker), "/integrations", 0, undefined, LIVE);
    const user = userEvent.setup();
    await user.click(await within(await waitFor(() => card("SIP line"))).findByRole("button", { name: "Set up" }));
    await fillSipLine(user, "Home line", "1001");
    await user.click(await within(card("SIP line")).findByRole("button", { name: "Add another SIP line" }));
    await fillSipLine(user, "Office", "2002");
    const sip = card("SIP line");
    expect(await within(sip).findByRole("heading", { level: 4, name: "Office" })).toBeInTheDocument();
    expect(within(sip).getByText("2 lines")).toBeInTheDocument();
    expect(worker.sipLines().map((line) => line.settings?.lineName)).toEqual(["Home line", "Office"]);
    await user.click(within(sip).getByRole("button", { name: "Remove Home line" }));
    await waitFor(() => expect(within(card("SIP line")).queryByRole("heading", { level: 4, name: "Home line" })).toBeNull());
    expect(within(card("SIP line")).getByRole("heading", { level: 4, name: "Office" })).toBeInTheDocument();
    expect(worker.calls.some((call) => call.path === "/v0/integrations/sip/key/delete")).toBe(true);
    expect(worker.sipLines().map((line) => line.settings?.lineName)).toEqual(["Office"]);
  });

  it("still sets up the one SIP line on a Worker from before several lines", async () => {
    const worker = fakeWorker("not_set_up", "working", { oneSipLine: true });
    renderAt(await livePort(worker), "/integrations", 0, undefined, LIVE);
    const user = userEvent.setup();
    await user.click(await within(await waitFor(() => card("SIP line"))).findByRole("button", { name: "Set up" }));
    expect(screen.getByText("Set up SIP line")).toBeInTheDocument();
    // That Worker does not know the line name, and would refuse the save if it were sent.
    expect(screen.queryByLabelText("Line name")).toBeNull();
    await fillSipLine(user, null, "1001");
    await waitFor(() => expect(worker.calls.some((call) => call.path === "/v0/integrations/sip/key")).toBe(true));
    const sent = worker.calls.find((call) => call.path === "/v0/integrations/sip/key")?.body as { fields: Record<string, string> };
    expect(sent.fields).not.toHaveProperty("lineName");
    expect(worker.calls.some((call) => call.path === "/v0/integrations/sip/add")).toBe(false);
  });

  it("offers a server-secret Worker the choice to use its own key", async () => {
    renderAt(await livePort(fakeWorker("server_secret")), "/integrations", 0, undefined, LIVE);
    const gemini = await waitFor(() => card("Gemini"));
    await waitFor(() => expect(within(gemini).getByText("Set by the server owner")).toBeInTheDocument());
    expect(within(gemini).getByRole("button", { name: "Use my own key" })).toBeInTheDocument();
    expect(within(gemini).getByRole("button", { name: "Check" })).toBeInTheDocument();
  });
});

describe("Flow builder steps", () => {
  it("lists every step with the integration it needs, and links to set Gemini up", async () => {
    renderAt(await livePort(fakeWorker("not_set_up")), "/phones/kit_desk/flow", 0, undefined, LIVE);
    const summary = await screen.findByText("Steps and the integrations they need");
    await userEvent.setup().click(summary);
    const talk = document.querySelector('[data-step="talk_to_ai"]') as HTMLElement;
    await waitFor(() => expect(within(talk).getByText("Needs Gemini, which is not set up yet")).toBeInTheDocument());
    expect(within(talk).getByRole("link", { name: "Set up Gemini" })).toHaveAttribute("href", "/integrations");
    const text = document.querySelector('[data-step="send_text"]') as HTMLElement;
    expect(within(text).getByText("Needs Twilio, which is not set up yet")).toBeInTheDocument();
    expect(within(text).getByRole("link", { name: "Set up Twilio" })).toHaveAttribute("href", "/integrations");
    const call = document.querySelector('[data-step="call_number"]') as HTMLElement;
    expect(within(call).getByText("Coming soon · Twilio is not set up yet")).toBeInTheDocument();
    expect(within(call).queryByRole("link")).toBeNull();
    const calendar = document.querySelector('[data-step="read_calendar"]') as HTMLElement;
    expect(within(calendar).getByText("Needs Google Calendar, which is not set up yet")).toBeInTheDocument();
    expect(within(calendar).getByRole("link", { name: "Set up Google Calendar" })).toHaveAttribute("href", "/integrations");
    const briefing = document.querySelector('[data-step="briefing"]') as HTMLElement;
    expect(within(briefing).getByText("Coming soon · needs Weather and news")).toBeInTheDocument();
  });

  it("says Talk to AI is in use once Gemini works", async () => {
    renderAt(await livePort(fakeWorker("working")), "/phones/kit_desk/flow", 0, undefined, LIVE);
    await userEvent.setup().click(await screen.findByText("Steps and the integrations they need"));
    const talk = document.querySelector('[data-step="talk_to_ai"]') as HTMLElement;
    await waitFor(() => expect(within(talk).getByText("In this flow · uses Gemini")).toBeInTheDocument());
    expect(within(talk).queryByRole("link")).toBeNull();
  });
});


/** The Call Map on the phone's Flow tab: one picture of the call, edited in place and saved with one Save. */
async function callMap() {
  const map = await screen.findByRole("region", { name: "What happens on a call" });
  await waitFor(() => expect(within(map).getByRole("button", { name: "Add a step" })).toBeEnabled());
  return map;
}

async function addStep(user: ReturnType<typeof userEvent.setup>, map: HTMLElement, name: RegExp) {
  await user.click(within(map).getByRole("button", { name: "Add a step" }));
  await user.click(within(within(map).getByRole("group", { name: "Add a step" })).getByRole("button", { name }));
}

const saveButton = (map: HTMLElement) => within(map).getByRole("button", { name: /^(Save \d+ changes?|Saved|Saving…)$/ });

describe("Send a text steps", () => {
  it("keeps no list of saved numbers under Integrations", async () => {
    renderAt(await livePort(fakeWorker()), "/integrations", 0, undefined, LIVE);
    expect(await screen.findByRole("heading", { level: 1, name: "Integrations" })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Saved numbers" })).toBeNull();
    expect(screen.queryByText(/saved numbers?/i)).toBeNull();
  });

  it("says a spoken message and hangs up with no AI, then can turn the AI back on", async () => {
    const worker = fakeWorker();
    renderAt(await livePort(worker), "/phones/kit_desk/flow", 0, undefined, LIVE);
    const map = await callMap();
    const user = userEvent.setup();
    expect(within(map).getByRole("button", { name: /Talk to AI/, pressed: true })).toBeInTheDocument();
    expect(saveButton(map)).toHaveTextContent("Saved");
    expect(saveButton(map)).toBeDisabled();
    await user.click(within(map).getByRole("button", { name: "Say a message" }));
    expect(saveButton(map)).toHaveTextContent("Save 1 change");
    await user.click(saveButton(map));
    expect(await within(map).findByText("Message 1: write what the phone should say.")).toBeInTheDocument();
    await user.type(within(map).getByLabelText("What the phone says"), "Good morning! Time to get up.");
    await user.click(within(map).getByRole("button", { name: /Hang up/ }));
    expect(saveButton(map)).toHaveTextContent("Save 2 changes");
    await user.click(within(map).getByRole("button", { name: /^Hang up/, expanded: false }));
    expect(within(map).getByText(/kept, unused, so you can switch Talk to AI back on/)).toBeInTheDocument();
    await user.click(saveButton(map));
    expect(await within(map).findByText("Saved. It applies from the next call.")).toBeInTheDocument();
    const flow = worker.flow();
    expect(flow.revision).toBe(2);
    expect(flow.entryStepId).toBe("say_before_1");
    expect(flow.steps).toContainEqual({ id: "say_before_1", type: "play", text: "Good morning! Time to get up.", nextStepId: "hang_end_1" });
    expect(flow.steps).toContainEqual({ id: "hang_end_1", type: "hangup", reason: "completed" });
    expect(flow.steps.some((step) => step.type === "agent")).toBe(true);
    // With no AI there is nothing after the call ends, and Talk to AI can be switched back on.
    await waitFor(() => expect(saveButton(map)).toHaveTextContent("Saved"));
    expect(within(map).queryByRole("button", { name: "Add a text after the call" })).toBeNull();
    await user.click(within(map).getByRole("button", { name: /Talk to AI/, pressed: false }));
    expect(within(map).getByRole("button", { name: "Add a text after the call" })).toBeEnabled();
  });

  it("builds a keypad menu: one key sends a webhook, another takes a message for an agent, behind the PIN", async () => {
    const worker = fakeWorker();
    renderAt(await livePort(worker), "/phones/kit_desk/flow", 0, undefined, LIVE);
    const map = await callMap();
    const user = userEvent.setup();
    await addStep(user, map, /^Keypad menu/);
    const menu = within(within(map).getByRole("group", { name: "Change keypad menu" }));
    await user.type(menu.getByLabelText("What the phone says"), "Press 1 for my assistant, or 2 to leave it a message.");
    await user.type(menu.getByLabelText("Address"), "https://hooks.example.com/start");
    await user.click(menu.getByRole("button", { name: "Add a key" }));
    const second = within(menu.getByRole("group", { name: "Key 2" }));
    await user.selectOptions(second.getByLabelText("What it does"), "message");
    await user.click(saveButton(map));
    expect(await within(map).findByText("Key 2: choose which agent the message is for.")).toBeInTheDocument();
    // An agent this phone cannot use, and a PIN nobody has set, are pointed out before anyone picks up.
    await user.selectOptions(second.getByLabelText("Agent"), "Sam's helper");
    expect(second.getByText("Sam's helper isn't allowed to take messages from this phone.")).toBeInTheDocument();
    await user.selectOptions(second.getByLabelText("Agent"), "Robin's helper");
    expect(second.getByLabelText("Ask for the PIN first")).not.toBeChecked();
    await user.click(second.getByLabelText("Ask for the PIN first"));
    expect(second.getByText(/^No PIN is set yet/)).toBeInTheDocument();
    expect(within(map).getByText("1: webhook to hooks.example.com · 2: message for Robin's helper, with the PIN")).toBeInTheDocument();
    await user.click(saveButton(map));
    expect(await within(map).findByText("Saved. It applies from the next call.")).toBeInTheDocument();
    expect(worker.flow().steps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "menu_1", type: "gather", maxDigits: 1, nextStepId: "menu_pick_1" }),
        expect.objectContaining({ type: "branch", cases: [{ equals: "1", nextStepId: "menu_key_1_1" }, { equals: "2", nextStepId: "menu_key_2_1" }], defaultStepId: "agent_entry" }),
        { id: "menu_key_1_1", type: "webhook", address: "https://hooks.example.com/start", nextStepId: "agent_entry" },
        { id: "menu_key_2_1", type: "agent_message", agentId: "agt_00000000000000a1", requirePin: true, nextStepId: "agent_entry" },
      ]),
    );
    // Read back from the saved flow, not from what was typed.
    await waitFor(() => expect(saveButton(map)).toHaveTextContent("Saved"));
    expect(within(map).getByText("“Press 1 for my assistant, or 2 to leave it a message.”")).toBeInTheDocument();
  });

  it("connects a menu key to an agent, and says what is missing before anyone picks up", async () => {
    const worker = fakeWorker();
    renderAt(await livePort(worker), "/phones/kit_desk/flow", 0, undefined, LIVE);
    const map = await callMap();
    const user = userEvent.setup();
    await addStep(user, map, /^Keypad menu/);
    const menu = within(within(map).getByRole("group", { name: "Change keypad menu" }));
    await user.type(menu.getByLabelText("What the phone says"), "Press 1 for my assistant.");
    await user.selectOptions(menu.getByLabelText("What it does"), "connect");
    await user.selectOptions(menu.getByLabelText("Agent"), "Sam's helper");
    expect(menu.getByText("Sam's helper isn't allowed to join calls on this phone.")).toBeInTheDocument();
    await user.selectOptions(menu.getByLabelText("Agent"), "Robin's helper");
    expect(menu.getByLabelText("Until it joins")).toHaveValue("music");
    await user.selectOptions(menu.getByLabelText("Until it joins"), "Tell jokes");
    expect(menu.getByText(/^There is no way to start Robin's helper yet/)).toBeInTheDocument();
    expect(within(map).getByText("1: connects to Robin's helper")).toBeInTheDocument();
    await user.click(saveButton(map));
    expect(await within(map).findByText("Saved. It applies from the next call.")).toBeInTheDocument();
    expect(worker.flow().steps).toContainEqual({ id: "menu_key_1_1", type: "connect_agent", agentId: "agt_00000000000000a1", requirePin: false, whileWaiting: "jokes", nextStepId: "agent_entry" });
  });

  it("asks a keypad question, sends the answer to a typed webhook address, and thanks the caller", async () => {
    const worker = fakeWorker();
    renderAt(await livePort(worker), "/phones/kit_desk/flow", 0, undefined, LIVE);
    const map = await callMap();
    const user = userEvent.setup();
    await addStep(user, map, /^Ask a question/);
    await user.click(saveButton(map));
    expect(await within(map).findByText("Question: write what the phone should say.")).toBeInTheDocument();
    const ask = within(map).getByRole("group", { name: "Change ask a question" });
    await user.type(within(ask).getByLabelText("Question"), "How was the workout? Press 1 to 9.");
    await user.type(within(ask).getByLabelText("Name (sent with the answer)"), "Workout rating");
    await user.click(within(ask).getByRole("button", { name: "Say something after the answer" }));
    await user.type(within(ask).getByLabelText("After the answer, say"), "Thanks, logged.");
    expect(within(map).getByText("No answer? The call carries on.")).toBeInTheDocument();
    await addStep(user, map, /^Send to a webhook/);
    await user.type(within(map).getByLabelText("Address"), "https://192.168.1.5/hook");
    await user.click(within(map).getByRole("button", { name: /Hang up/ }));
    await user.click(saveButton(map));
    expect(await within(map).findByText("Webhook: Use a host name, not an IP address.")).toBeInTheDocument();
    await user.clear(within(map).getByLabelText("Address"));
    await user.type(within(map).getByLabelText("Address"), "https://maker.ifttt.com/trigger/workout/json/with/key/abc");
    await user.click(saveButton(map));
    expect(await within(map).findByText("Saved. It applies from the next call.")).toBeInTheDocument();
    const flow = worker.flow();
    expect(flow.entryStepId).toBe("ask_1");
    expect(flow.steps).toContainEqual({
      id: "ask_1",
      type: "gather",
      input: "dtmf",
      maxDigits: 1,
      timeoutMs: 15000,
      promptText: "How was the workout? Press 1 to 9.",
      label: "Workout rating",
      nextStepId: "hook_1",
    });
    expect(flow.steps).toContainEqual({ id: "hook_1", type: "webhook", address: "https://maker.ifttt.com/trigger/workout/json/with/key/abc", nextStepId: "say_after_1" });
    expect(flow.steps).toContainEqual({ id: "say_after_1", type: "play", text: "Thanks, logged.", nextStepId: "hang_end_1" });
  });

  it("adds a text before the AI and one after the call, and publishes them as the next revision", async () => {
    const worker = fakeWorker();
    const port = await livePort(worker);
    renderAt(port, "/phones/kit_desk/flow", 0, undefined, LIVE);
    const map = await callMap();
    const user = userEvent.setup();
    expect(saveButton(map)).toBeDisabled();
    await addStep(user, map, /^Send a text as the call connects/);
    await user.click(within(map).getByRole("button", { name: "Add a text after the call" }));
    expect(saveButton(map)).toHaveTextContent("Save 2 changes");
    await user.click(saveButton(map));
    expect(await within(map).findByText(/Text as the call connects: give the number with \+/)).toBeInTheDocument();
    const before = within(map).getByRole("group", { name: "Change text as the call connects" });
    await user.type(within(before).getByLabelText("To"), "+1911");
    await user.click(saveButton(map));
    expect(await within(map).findByText(/Text as the call connects: give the number/)).toBeInTheDocument();
    await user.clear(within(before).getByLabelText("To"));
    await user.type(within(before).getByLabelText("To"), "+44 999");
    await user.click(saveButton(map));
    expect(await within(map).findByText(/Text as the call connects: give the number/)).toBeInTheDocument();
    await user.clear(within(before).getByLabelText("To"));
    await user.type(within(before).getByLabelText("To"), "+15550100199");
    await user.click(saveButton(map));
    expect(await within(map).findByText("Text as the call connects: write the message.")).toBeInTheDocument();
    await user.type(within(before).getByLabelText("Message"), "Someone picked up the desk phone.");
    await user.click(saveButton(map));
    // Saving opens the next block that needs something.
    const after = await within(map).findByRole("group", { name: "Change text after the call" });
    expect(within(map).getByText(/Text after the call: give the number/)).toBeInTheDocument();
    await user.type(within(after).getByLabelText("To"), "+1 (555) 010-0199");
    await user.type(within(after).getByLabelText("Message"), "The desk phone call ended.");
    await user.click(saveButton(map));
    expect(await within(map).findByText("Saved. It applies from the next call.")).toBeInTheDocument();
    const flow = worker.flow();
    expect(flow.revision).toBe(2);
    expect(flow.entryStepId).toBe("text_before_1");
    expect(flow.steps).toEqual([
      { id: "text_before_1", type: "text", to: "+15550100199", text: "Someone picked up the desk phone.", nextStepId: "agent_entry" },
      { ...AGENT, nextStepId: "text_after_1" },
      { id: "text_after_1", type: "text", to: "+15550100199", text: "The desk phone call ended.", nextStepId: null },
    ]);
    // After the reload the map shows what was saved, with nothing left to save.
    await waitFor(() => expect(saveButton(map)).toHaveTextContent("Saved"));
    expect(within(map).getByText("“Someone picked up the desk phone.”")).toBeInTheDocument();
    expect(within(map).getByText("“The desk phone call ended.”")).toBeInTheDocument();
  });

  it("explains messages the Worker would refuse before sending anything", async () => {
    const worker = fakeWorker();
    const port = await livePort(worker);
    renderAt(port, "/phones/kit_desk/flow", 0, undefined, LIVE);
    const map = await callMap();
    const user = userEvent.setup();
    await user.click(within(map).getByRole("button", { name: "Add a text after the call" }));
    await user.type(within(map).getByLabelText("To"), "+15550100199");
    await user.type(within(map).getByLabelText("Message"), "Line one{Enter}line two");
    await user.click(saveButton(map));
    expect(await within(map).findByText("Text after the call: keep the message on one line.")).toBeInTheDocument();
    await user.clear(within(map).getByLabelText("Message"));
    await user.type(within(map).getByLabelText("Message"), "See https://example.com");
    await user.click(saveButton(map));
    expect(await within(map).findByText("Text after the call: a text cannot include a web link.")).toBeInTheDocument();
    expect(worker.calls.some((call) => call.method === "POST" && call.path === "/v0/flows")).toBe(false);
  });

  it("asks who gets texts on a shared flow, and gives just this phone its own copy", async () => {
    const worker = fakeWorker("not_set_up", "working", { shared: true });
    const port = await livePort(worker);
    renderAt(port, "/phones/kit_desk/flow", 0, undefined, LIVE);
    const map = await callMap();
    const user = userEvent.setup();
    expect(within(map).getByText(/Saving changes this flow for/)).toHaveTextContent(/Desk Handset and /);
    await user.click(within(map).getByRole("button", { name: "Add a text after the call" }));
    await user.type(within(map).getByLabelText("To"), "+15550100199");
    await user.type(within(map).getByLabelText("Message"), "Desk call ended.");
    await user.click(saveButton(map));
    const dialog = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    // Nothing is written until a choice is made.
    expect(worker.calls.some((call) => call.method === "POST" && call.path === "/v0/flows")).toBe(false);
    await user.click(within(dialog).getByRole("button", { name: "Just Desk Handset" }));
    await waitFor(() => expect(worker.forks).toHaveLength(1));
    const definition = worker.forks[0]!.body.definition as { name: string; entryStepId: string; steps: FlowStep[] };
    expect(definition.name).toBe("Agent first desk (Desk Handset)");
    expect(definition.steps).toEqual([
      expect.objectContaining({ ...AGENT, nextStepId: "text_after_1" }),
      { id: "text_after_1", type: "text", to: "+15550100199", text: "Desk call ended.", nextStepId: null },
    ]);
    // The shared flow itself was not revised.
    expect(worker.flow().revision).toBe(1);
    expect(worker.calls.some((call) => call.path === "/v0/flows/flow_agent_first_desk/apply")).toBe(false);
  });

  it("recovers when the texts were saved but publishing them failed", async () => {
    const worker = fakeWorker("not_set_up", "working", { failApplyOnce: true });
    const port = await livePort(worker);
    const input = { flowId: "flow_agent_first_desk", baseRevision: 1, before: [], after: [{ to: "+15550100199", text: "Ended." }] };
    const first = await port.saveFlowTexts(input);
    expect(first).toMatchObject({ ok: false, message: expect.stringMatching(/saved as revision 2, but not published.*Save again to publish them/) });
    expect(worker.flow().revision).toBe(1);
    // Saving again replaces the stranded revision and publishes.
    const second = await port.saveFlowTexts(input);
    expect(second).toMatchObject({ ok: true, revision: 3 });
    expect(worker.flow().revision).toBe(3);
    expect(readFlowTextsOf(worker.flow())).toEqual({
      agentId: "agent_entry",
      ai: true,
      says: [],
      question: null,
      webhooks: [],
      thanks: [],
      calendar: null, menu: null,
      before: [],
      after: [{ to: "+15550100199", text: "Ended." }],
    });
  });
});

describe("Call Map (live)", () => {
  it("shows the trigger as one sentence and saves the AI's instructions in the same revision as the rest", async () => {
    const worker = fakeWorker();
    renderAt(await livePort(worker), "/phones/kit_desk/flow", 0, undefined, LIVE);
    const map = await callMap();
    const user = userEvent.setup();
    expect(within(map).getByText(/This call starts when someone picks up/)).toHaveTextContent("This call starts when someone picks up Desk Handset.");
    expect(within(map).getByText("“Operator-authored desk prompt.”")).toBeInTheDocument();
    await user.click(within(map).getByRole("button", { name: /^Talk to AI/, expanded: false }));
    const prompt = within(map).getByLabelText("What the AI should do");
    await user.clear(prompt);
    await user.type(prompt, "Be a cheerful morning coach. Keep it short.");
    await user.click(within(map).getByRole("button", { name: "Say a message" }));
    await user.type(within(map).getByLabelText("What the phone says"), "Good morning!");
    expect(saveButton(map)).toHaveTextContent("Save 2 changes");
    await user.click(saveButton(map));
    expect(await within(map).findByText("Saved. It applies from the next call.")).toBeInTheDocument();
    const flows = worker.calls.filter((call) => call.method === "POST" && call.path === "/v0/flows");
    expect(flows).toHaveLength(1);
    const flow = worker.flow();
    expect(flow.revision).toBe(2);
    expect(flow.steps).toContainEqual({ ...AGENT, promptText: "Be a cheerful morning coach. Keep it short." });
    expect(flow.steps).toContainEqual({ id: "say_before_1", type: "play", text: "Good morning!", nextStepId: "agent_entry" });
  });

  it("numbers messages, moves them, marks edits, and discards them all", async () => {
    const worker = fakeWorker();
    renderAt(await livePort(worker), "/phones/kit_desk/flow", 0, undefined, LIVE);
    const map = await callMap();
    const user = userEvent.setup();
    await user.click(within(map).getByRole("button", { name: "Say a message" }));
    await user.type(within(map).getByLabelText("What the phone says"), "First words.");
    await user.click(within(map).getByRole("button", { name: "Add a message after message 1" }));
    await user.type(within(map).getByLabelText("What the phone says"), "Second words.");
    expect(within(map).getByRole("group", { name: "Change message 2" })).toBeInTheDocument();
    await user.click(within(map).getByRole("button", { name: "Move up" }));
    // The open editor follows the message it moved.
    expect(within(within(map).getByRole("group", { name: "Change message 1" })).getByLabelText("What the phone says")).toHaveValue("Second words.");
    // While there are unsaved changes, the flow can't be swapped or renamed under them.
    expect(screen.getByRole("button", { name: "Change flow" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Use a different flow" })).toBeDisabled();
    const blocks = within(map).getAllByRole("button", { name: /^Message \d/, expanded: true }).concat(within(map).getAllByRole("button", { name: /^Message \d/, expanded: false }));
    blocks.sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
    expect(blocks.map((item) => item.textContent)).toEqual([expect.stringContaining("Second words."), expect.stringContaining("First words.")]);
    expect(within(map).getAllByText("Edited")).toHaveLength(2);
    await user.click(within(map).getByRole("button", { name: "Discard changes" }));
    expect(saveButton(map)).toHaveTextContent("Saved");
    expect(within(map).queryByText("Edited")).toBeNull();
    expect(screen.getByRole("button", { name: "Change flow" })).toBeEnabled();
    expect(worker.calls.some((call) => call.method === "POST" && call.path === "/v0/flows")).toBe(false);
  });

  it("asks before leaving with unsaved changes", async () => {
    renderAt(await livePort(fakeWorker()), "/phones/kit_desk/flow", 0, undefined, LIVE);
    const map = await callMap();
    const user = userEvent.setup();
    await user.click(within(map).getByRole("button", { name: "Say a message" }));
    await user.click(screen.getByRole("link", { name: "Alarms" }));
    const dialog = await screen.findByRole("dialog", { name: "Leave without saving?" });
    await user.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    expect(screen.getByRole("region", { name: "What happens on a call" })).toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: "Alarms" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Leave without saving?" })).getByRole("button", { name: "Leave without saving" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "What happens on a call" })).toBeNull());
  });

  it("rings the phone with the saved flow and says unsaved changes are not in it", async () => {
    const worker = fakeWorker();
    renderAt(await livePort(worker), "/phones/kit_desk/flow", 0, undefined, LIVE);
    const map = await callMap();
    const user = userEvent.setup();
    await user.click(within(map).getByRole("button", { name: "Say a message" }));
    expect(within(map).getByText("Ringing uses the saved flow. Save first to hear your changes.")).toBeInTheDocument();
  });
});

describe("Rename flow (live)", () => {
  it("writes the new name as one revision and publishes it", async () => {
    const worker = fakeWorker();
    const port = await livePort(worker);
    const result = await port.renameFlow({ flowId: "flow_agent_first_desk", baseRevision: 1, name: "Front desk" });
    expect(result).toEqual({ ok: true, revision: 2, message: "Renamed to Front desk." });
    const posted = worker.calls.find((call) => call.method === "POST" && call.path === "/v0/flows");
    expect(posted?.body).toMatchObject({ flowId: "flow_agent_first_desk", name: "Front desk", baseRevision: 1, steps: [AGENT] });
    expect(worker.calls.some((call) => call.path === "/v0/flows/flow_agent_first_desk/apply")).toBe(true);
    expect((worker.flow() as unknown as { name: string }).name).toBe("Front desk");
  });

  it("refuses a stale page without writing", async () => {
    const worker = fakeWorker();
    const port = await livePort(worker);
    const result = await port.renameFlow({ flowId: "flow_agent_first_desk", baseRevision: 7, name: "Front desk" });
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("changed since the page loaded") });
    expect(worker.calls.some((call) => call.method === "POST" && call.path === "/v0/flows")).toBe(false);
  });

  it("says when the name was saved but not published", async () => {
    const worker = fakeWorker("not_set_up", "working", { failApplyOnce: true });
    const port = await livePort(worker);
    const first = await port.renameFlow({ flowId: "flow_agent_first_desk", baseRevision: 1, name: "Front desk" });
    expect(first).toMatchObject({ ok: false, message: expect.stringMatching(/saved as revision 2, but not published.*Rename again to publish it\./) });
    const second = await port.renameFlow({ flowId: "flow_agent_first_desk", baseRevision: 1, name: "Front desk" });
    expect(second).toMatchObject({ ok: true, revision: 3 });
  });
});

describe("Alarms", () => {
  it("adds a weekday alarm that runs a chosen flow, switches it off, and removes it", async () => {
    const worker = fakeWorker();
    renderAt(await livePort(worker), "/phones/kit_desk/alarms", 0, undefined, LIVE);
    const section = await screen.findByRole("region", { name: "Alarms" });
    expect(await within(section).findByText("No alarms on Desk Handset yet.")).toBeInTheDocument();
    expect(within(section).getByText("UTC")).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(within(section).getByRole("button", { name: "Add an alarm" }));
    const time = within(section).getByLabelText("Time");
    await user.clear(time);
    await user.type(time, "06:45");
    await user.click(within(section).getByLabelText("Saturday"));
    await user.type(within(section).getByLabelText("Name (optional)"), "School");
    await user.selectOptions(within(section).getByLabelText("When picked up, run"), "flow_agent_first_desk");
    await user.click(within(section).getByRole("button", { name: "Add alarm" }));
    expect(await within(section).findByText("Alarm added.")).toBeInTheDocument();
    expect(worker.calls.find((call) => call.path === "/v0/alarms" && call.method === "POST")?.body).toEqual({
      kitId: "kit_desk",
      label: "School",
      time: "06:45",
      days: [1, 2, 3, 4, 5, 6],
      flowId: "flow_agent_first_desk",
      enabled: true,
    });
    expect(within(section).getByText("School")).toBeInTheDocument();
    expect(within(section).getByText(/Mon, Tue, Wed, Thu, Fri and Sat · Agent first desk · Next:/)).toBeInTheDocument();
    await user.click(within(section).getByRole("checkbox", { name: /School at .* on/ }));
    expect(await within(section).findByText("Alarm switched off.")).toBeInTheDocument();
    expect(worker.alarms()[0]).toMatchObject({ enabled: false });
    await user.click(within(section).getByRole("button", { name: "Remove School" }));
    expect(await within(section).findByText("No alarms on Desk Handset yet.")).toBeInTheDocument();
  });

  it("sets the household time zone", async () => {
    const worker = fakeWorker();
    renderAt(await livePort(worker), "/phones/kit_desk/alarms", 0, undefined, LIVE);
    const section = await screen.findByRole("region", { name: "Alarms" });
    const user = userEvent.setup();
    await user.click(await within(section).findByRole("button", { name: "Change time zone" }));
    await user.selectOptions(within(section).getByLabelText("Time zone"), "Asia/Tokyo");
    await user.click(within(section).getByRole("button", { name: "Save time zone" }));
    expect(await within(section).findByText(/Time zone set to Asia\/Tokyo/)).toBeInTheDocument();
    expect(worker.timeZone()).toBe("Asia/Tokyo");
    expect(within(section).getByText("Asia/Tokyo")).toBeInTheDocument();
  });

  it("says where alarms are set on the client-only entry", async () => {
    renderAt(new SamplePreviewAdapter(), "/phones/kit_desk_handset/alarms");
    expect(await screen.findByText("Alarms are set from the dashboard that is connected to your Worker.")).toBeInTheDocument();
  });
});

describe("Google Calendar", () => {
  it("shows the return address, saves the OAuth client, then sends the browser to Google to connect", async () => {
    const worker = fakeWorker();
    renderAt(await livePort(worker), "/integrations", 0, undefined, LIVE);
    const user = userEvent.setup();
    await waitFor(() => expect(within(card("Google Calendar")).getByText("https://worker.example.com/v0/integrations/google_calendar/callback")).toBeInTheDocument());
    expect(within(card("Google Calendar")).queryByRole("button", { name: "Connect Google account" })).toBeNull();
    await user.click(within(card("Google Calendar")).getByRole("button", { name: "Set up" }));
    await user.type(screen.getByLabelText("OAuth client ID"), "123456789012-abcdefghijklmnop0123456789.apps.googleusercontent.com");
    await user.type(screen.getByLabelText("OAuth client secret"), "GOCSPX-made-up-secret-0123");
    await user.click(screen.getByRole("button", { name: "Save and check" }));
    const connect = await within(card("Google Calendar")).findByRole("button", { name: "Connect Google account" });
    expect(within(card("Google Calendar")).getByText(/Now press Connect Google account/)).toBeInTheDocument();
    const assigned: string[] = [];
    const original = window.location;
    Object.defineProperty(window, "location", { configurable: true, value: { ...original, href: original.href, assign: (url: string) => assigned.push(url) } });
    try {
      await user.click(connect);
      await waitFor(() => expect(assigned).toEqual(["https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=signed"]));
    } finally {
      Object.defineProperty(window, "location", { configurable: true, value: original });
    }
    const posted = worker.calls.find((call) => call.path === "/v0/integrations/google_calendar/connect");
    expect(posted?.csrf).toBe("1");
  });

  it("says how the Google sign-in went when Google sends the owner back", async () => {
    window.history.replaceState(null, "", "/integrations?google=connected");
    renderAt(await livePort(fakeWorker()), "/integrations", 0, undefined, LIVE);
    expect(await screen.findByText("Google Calendar is connected and working.")).toBeInTheDocument();
    expect(window.location.search).toBe("");
  });

  it("adds Read my calendar to the call: which events, what to read, and handed to the AI", async () => {
    const worker = fakeWorker();
    renderAt(await livePort(worker), "/phones/kit_desk/flow", 0, undefined, LIVE);
    const map = await callMap();
    const user = userEvent.setup();
    await addStep(user, map, /^Read my calendar/);
    const group = within(map).getByRole("group", { name: "Change read my calendar" });
    await user.selectOptions(within(group).getByLabelText("Days"), "2");
    await user.click(within(group).getByRole("radio", { name: "Only the next one" }));
    await user.click(within(group).getByRole("checkbox", { name: "Description (notes)" }));
    await user.click(within(group).getByRole("checkbox", { name: "Time" }));
    await user.click(within(group).getByRole("radio", { name: "Let the AI talk me through it" }));
    await user.click(saveButton(map));
    expect(await within(map).findByText("Saved. It applies from the next call.")).toBeInTheDocument();
    const flow = worker.flow();
    expect(flow.entryStepId).toBe("calendar_before_1");
    expect(flow.steps).toContainEqual({
      id: "calendar_before_1",
      type: "calendar",
      calendarId: "primary",
      days: 2,
      events: "next",
      details: ["title", "description"],
      deliver: "ai",
      nextStepId: "agent_entry",
    });
  });

  it("asks for at least one thing to read, and a real calendar", async () => {
    renderAt(await livePort(fakeWorker()), "/phones/kit_desk/flow", 0, undefined, LIVE);
    const map = await callMap();
    const user = userEvent.setup();
    await addStep(user, map, /^Read my calendar/);
    const group = within(map).getByRole("group", { name: "Change read my calendar" });
    await user.click(within(group).getByRole("checkbox", { name: "Time" }));
    await user.click(within(group).getByRole("checkbox", { name: "Title" }));
    await user.click(saveButton(map));
    expect(await within(map).findByText(/choose at least one thing to read/)).toBeInTheDocument();
    await user.click(within(group).getByRole("checkbox", { name: "Title" }));
    await user.clear(within(group).getByLabelText("Calendar"));
    await user.type(within(group).getByLabelText("Calendar"), "https://calendar.google.com");
    await user.click(saveButton(map));
    expect(await within(map).findByText(/use primary, or a calendar ID/)).toBeInTheDocument();
  });

});
