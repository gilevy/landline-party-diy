import { describe, expect, it } from "vitest";
import { buildReadiness, type FlowStep } from "../../shared/contracts/index";
import { COPY_TOO_LARGE, FORK_TOO_LARGE, NEW_FLOW_MINT_FAILED, NEW_FLOW_REFUSED, promptProblem, SHARED_FORK_TOO_LARGE, STARTER_TOO_LARGE } from "../src/port/flow-share";
import { composeDefinition, recordsFromWorker, snapshotFromWorker, stepDraftsBetween, WorkerHttpAdapter, type WorkerDashboardBody } from "../live/http-adapter";
import { checkSession, signIn } from "../live/session";

type Step = FlowStep & { label?: string };
type Flow = WorkerDashboardBody["flows"][number]["applied"];

const AGENT: Step = { id: "agent_entry", type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: null };

function menuFlow(revision: number, overrides: { label?: string; one?: string } = {}): Flow {
  return {
    schemaVersion: "v0",
    flowId: "flow_menu",
    name: "Menu",
    revision,
    entryStepId: "menu_gather",
    steps: [
      { id: "menu_gather", type: "gather", input: "dtmf", maxDigits: 1, timeoutMs: 5000, nextStepId: "menu_branch", ...(overrides.label ? { label: overrides.label } : {}) },
      { id: "menu_branch", type: "branch", on: "gather_result", cases: [{ equals: "1", nextStepId: overrides.one ?? "bye_one" }], defaultStepId: "bye_two" },
      { id: "bye_one", type: "hangup", reason: "completed" },
      { id: "bye_two", type: "hangup", reason: "completed" },
    ],
  };
}

/** A small in-memory stand-in for the Worker's operator routes, with the same statuses the real routes return. */
class FakeWorker {
  signedIn = true;
  calls: { method: string; path: string; body: unknown }[] = [];
  revisions = new Map<string, { flow: Flow; applied: boolean }[]>([
    ["flow_agent_first_desk", [{ flow: { schemaVersion: "v0", flowId: "flow_agent_first_desk", name: "Agent first desk", revision: 1, entryStepId: "agent_entry", steps: [AGENT] }, applied: true }]],
    ["flow_menu", [{ flow: menuFlow(1), applied: true }]],
  ]);
  assignments = new Map([["kit_desk_handset", "flow_agent_first_desk"]]);
  presence: Record<string, unknown> = { status: "unknown" };
  aiOptedIn = false;
  captureOn = false;
  reportAi = true;
  captureReply: { status: number; body: Record<string, unknown> } | null = null;
  reportCapture = true;
  aiOptInReply: { status: number; body: Record<string, unknown> } | null = null;
  ringOutcome: "ringing" | "no_answer" = "ringing";
  /** Undefined omits the flag, the same as a Worker that has no fork route. */
  flowFork?: boolean;
  rejectNextEdit: string[] | null = null;
  flowTooLarge = false;
  kitFlowErrors: string[] | null = null;
  assignNotFound = false;
  applyNotFound = false;
  forkTooLarge = false;
  /** When set with `forkTooLarge`, the 400 carries `part`. */
  forkTooLargePart?: "shared";
  kitTooLarge = false;
  /** When set, adding a phone is 400 invalid_prompt_text. Undefined step ids omit `stepIds`. */
  kitPromptSteps?: string[] | null;
  /** When set, the fork route returns this status instead of forking. */
  forkStatus?: number;
  /** Set to include `sharedDraftDiscarded` on a 201. Undefined omits it. */
  sharedDraftDiscarded?: boolean;
  /** `flow/new` refusals. `bare` is invalid_message with no flowErrors. `step` names a step. */
  newRefusal?: "too_large" | "bare" | "codes" | "step";
  /** Times `/flow/new` answers 409 with the same flow before it would succeed. The phone is not moved. */
  newSameConflictsLeft = 0;

  body(): WorkerDashboardBody {
    return {
      contractVersion: "v0.2",
      contractRevision: 7,
      groups: [{ groupId: "group_front_room", displayName: "Front Room", ringPolicy: "one_idle_kit", kitCount: 2 }],
      kits: [
        {
          kitId: "kit_desk_handset",
          displayName: "Desk Handset",
          groupId: "group_front_room",
          audience: "adult",
          ...(this.reportAi ? { publicAi: { configured: true, optedIn: this.aiOptedIn } } : {}),
          ...(this.reportCapture ? { capture: { enabled: this.captureOn, storesCalls: false as const } } : {}),
          assignment: this.assignmentOf("kit_desk_handset"),
          presence: this.presence,
        },
        { kitId: "kit_hall", displayName: "Hall", groupId: "group_front_room", assignment: this.assignmentOf("kit_hall"), presence: { status: "unknown" } },
      ],
      flows: [...this.revisions.entries()].map(([flowId, history]) => {
        const applied = history.filter((item) => item.applied).at(-1);
        const draft = history.filter((item) => !item.applied).at(-1);
        if (!applied) throw new Error("no applied revision");
        return { flowId, applied: applied.flow, draft: draft && draft.flow.revision > applied.flow.revision ? draft.flow : null };
      }),
      promptEditing: true,
      ...(this.flowFork === undefined ? {} : { flowFork: this.flowFork }),
      prompts: [{ promptId: "prompt_adult_desk", text: "Operator-authored desk prompt." }],
      readiness: buildReadiness({ secretPresent: false, kitOptedIn: false, modelSetting: "gemini-3.8-live" }) as unknown as Record<string, unknown>,
    };
  }

  private assignmentOf(kitId: string) {
    const flowId = this.assignments.get(kitId);
    const applied = flowId ? this.revisions.get(flowId)?.filter((item) => item.applied).at(-1)?.flow : undefined;
    if (!flowId || !applied) return null;
    const entry = applied.steps.find((step) => step.id === applied.entryStepId);
    return { flowId, revision: applied.revision, entryStepId: applied.entryStepId, entryType: entry?.type ?? null };
  }

  fetch: typeof fetch = async (input, init) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    this.calls.push({ method, path, body });
    const reply = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
    if (!this.signedIn) return reply(401, { error: "unauthorized" });
    if (method !== "GET" && new Headers(init?.headers).get("x-yy-request") !== "1") return reply(401, { error: "unauthorized" });
    if (method === "GET" && path === "/v0/dashboard") return reply(200, this.body());
    const promptEdit = /^\/v0\/flows\/([a-z_]+)\/steps\/([a-z_]+)\/prompt$/.exec(path);
    if (method === "POST" && promptEdit) {
      const history = this.revisions.get(promptEdit[1] ?? "");
      const latest = history?.at(-1);
      const step = latest?.flow.steps.find((item) => item.id === promptEdit[2]);
      if (!history || !latest || !step) return reply(404, { error: "not_found" });
      if (step.type !== "agent") return reply(400, { error: "not_agent_step" });
      const text = (body as { text?: unknown }).text;
      const requested = (body as { baseRevision?: unknown }).baseRevision;
      if (typeof requested === "number" && requested !== latest.flow.revision) {
        return reply(409, { error: "revision_conflict", currentRevision: latest.flow.revision });
      }
      if (typeof text !== "string" || text.trim() === "") return reply(400, { error: "invalid_prompt_text" });
      if (this.flowTooLarge) return reply(400, { error: "flow_too_large" });
      const revision = latest.flow.revision + 1;
      history.push({
        flow: {
          ...latest.flow,
          revision,
          steps: latest.flow.steps.map((item) => (item.id === step.id ? { ...item, promptText: text.trim() } : item)),
        },
        applied: false,
      });
      return reply(201, { flowId: promptEdit[1], stepId: step.id, revision, applied: false });
    }
    if (method === "POST" && path === "/v0/flows") {
      if (this.flowTooLarge) return reply(400, { error: "flow_too_large" });
      if (this.rejectNextEdit) {
        const flowErrors = this.rejectNextEdit;
        this.rejectNextEdit = null;
        return reply(400, { error: "invalid_message", flowErrors });
      }
      const { baseRevision, ...flow } = body as Flow & { baseRevision?: number };
      const history = this.revisions.get(flow.flowId);
      if (!history) return reply(404, { error: "not_found" });
      const latest = Math.max(...history.map((item) => item.flow.revision));
      if (baseRevision !== undefined && baseRevision !== latest) return reply(409, { error: "revision_conflict", currentRevision: latest });
      const revision = latest + 1;
      history.push({ flow: { ...flow, revision }, applied: false });
      return reply(201, { flowId: flow.flowId, revision, applied: false });
    }
    const apply = /^\/v0\/flows\/([a-z0-9_]+)\/apply$/.exec(path);
    if (method === "POST" && apply) {
      if (this.applyNotFound) return reply(404, { error: "not_found" });
      const target = this.revisions.get(apply[1] ?? "")?.find((item) => item.flow.revision === (body as { revision: number }).revision && !item.applied);
      if (!target) return reply(404, { error: "not_found" });
      target.applied = true;
      return reply(200, { applied: true });
    }
    if (method === "POST" && path === "/v0/kits") {
      if (this.kitTooLarge) return reply(400, { error: "flow_too_large" });
      if (this.kitPromptSteps !== undefined) {
        return reply(400, {
          error: "invalid_message",
          flowErrors: ["invalid_prompt_text"],
          ...(this.kitPromptSteps ? { stepIds: this.kitPromptSteps } : {}),
        });
      }
      if (this.kitFlowErrors) return reply(400, { error: "invalid_message", flowErrors: this.kitFlowErrors });
      const name = (body as { displayName?: string }).displayName ?? "Phone";
      return reply(201, { kit: { kitId: "kit_new", displayName: name } });
    }
    const fork = /^\/v0\/kits\/([a-z0-9_]+)\/flow\/fork$/.exec(path);
    if (method === "POST" && fork) {
      const kitId = fork[1] ?? "";
      const request = body as {
        sourceFlowId?: unknown;
        baseRevision?: unknown;
        sourceDraftRevision?: unknown;
        definition?: Flow & { steps: Step[] };
      };
      const keys = body && typeof body === "object" ? Object.keys(body as object) : [];
      const allowed = new Set(["sourceFlowId", "baseRevision", "definition", "sourceDraftRevision"]);
      const draftLock = request.sourceDraftRevision;
      const badLock = draftLock !== undefined && (typeof draftLock !== "number" || !Number.isInteger(draftLock) || draftLock < 1);
      if (keys.some((key) => !allowed.has(key)) || keys.length < 3 || typeof request.sourceFlowId !== "string" || typeof request.baseRevision !== "number" || badLock) {
        return reply(400, { contractVersion: "v0.2", contractRevision: 7, error: "invalid_message" });
      }
      if (kitId !== "kit_desk_handset" && kitId !== "kit_hall") {
        return reply(404, { contractVersion: "v0.2", contractRevision: 7, error: "not_found" });
      }
      if (this.forkStatus) return reply(this.forkStatus, { contractVersion: "v0.2", contractRevision: 7, error: "internal" });
      if (this.forkTooLarge) {
        return reply(400, {
          contractVersion: "v0.2",
          contractRevision: 7,
          error: "flow_too_large",
          ...(this.forkTooLargePart ? { part: this.forkTooLargePart } : {}),
        });
      }
      const history = this.revisions.get(request.sourceFlowId);
      const applied = history?.filter((item) => item.applied).at(-1);
      const newest = history && history.length > 0 ? Math.max(...history.map((item) => item.flow.revision)) : null;
      const pending = history?.filter((item) => !item.applied).at(-1);
      const pendingRevision = pending && applied && pending.flow.revision > applied.flow.revision ? pending.flow.revision : null;
      const assigned = this.assignments.get(kitId) ?? null;
      const conflict = () =>
        reply(409, {
          contractVersion: "v0.2",
          contractRevision: 7,
          error: "fork_conflict",
          currentFlowId: assigned,
          currentRevision: applied?.flow.revision ?? null,
          currentDraftRevision: newest,
        });
      if (!history || !applied || assigned !== request.sourceFlowId || applied.flow.revision !== request.baseRevision) return conflict();
      if (pendingRevision !== null && draftLock !== pendingRevision) return conflict();
      if (pendingRevision === null && typeof draftLock === "number" && draftLock !== applied.flow.revision) return conflict();
      const sharers = [...this.assignments.values()].filter((flowId) => flowId === request.sourceFlowId).length;
      if (sharers < 2) return reply(409, { contractVersion: "v0.2", contractRevision: 7, error: "not_shared" });
      const flowId = "flow_0123456789abcdef";
      const posted = request.definition;
      if (posted) {
        this.revisions.set(flowId, [{ flow: { ...posted, flowId, revision: 1 }, applied: true }]);
      }
      this.assignments.set(kitId, flowId);
      if (typeof draftLock === "number" && draftLock > applied.flow.revision && pending) {
        const placeholder = structuredClone(applied.flow);
        placeholder.revision = draftLock + 1;
        const keptHistory = history.filter((item) => item.applied || item.flow.revision > draftLock);
        keptHistory.push({ flow: placeholder, applied: false });
        this.revisions.set(request.sourceFlowId, keptHistory);
      }
      return reply(201, {
        contractVersion: "v0.2",
        contractRevision: 7,
        flowId,
        revision: 1,
        kitId,
        ...(this.sharedDraftDiscarded === undefined ? {} : { sharedDraftDiscarded: this.sharedDraftDiscarded }),
      });
    }
    const created = /^\/v0\/kits\/([a-z0-9_]+)\/flow\/new$/.exec(path);
    if (method === "POST" && created) {
      const kitId = created[1] ?? "";
      const request = body as { expectedFlowId?: unknown; definition?: Flow & { steps: Step[] } };
      const keys = body && typeof body === "object" ? Object.keys(body as object) : [];
      const allowed = new Set(["expectedFlowId", "definition"]);
      if (keys.some((key) => !allowed.has(key)) || keys.length !== 2 || typeof request.expectedFlowId !== "string" || !request.definition) {
        return reply(400, { contractVersion: "v0.2", contractRevision: 7, error: "invalid_message" });
      }
      if (this.newRefusal === "too_large") return reply(400, { contractVersion: "v0.2", contractRevision: 7, error: "flow_too_large" });
      if (this.newRefusal === "bare") return reply(400, { contractVersion: "v0.2", contractRevision: 7, error: "invalid_message" });
      if (this.newRefusal === "codes") {
        return reply(400, { contractVersion: "v0.2", contractRevision: 7, error: "invalid_message", flowErrors: ["emergency_not_configurable_in_flow"] });
      }
      if (this.newRefusal === "step") {
        return reply(400, {
          contractVersion: "v0.2",
          contractRevision: 7,
          error: "invalid_message",
          flowErrors: ["invalid_prompt_text"],
          stepIds: ["agent_entry"],
        });
      }
      if (kitId !== "kit_desk_handset" && kitId !== "kit_hall") {
        return reply(404, { contractVersion: "v0.2", contractRevision: 7, error: "not_found" });
      }
      const assigned = this.assignments.get(kitId) ?? null;
      if (assigned !== request.expectedFlowId) {
        return reply(409, { contractVersion: "v0.2", contractRevision: 7, error: "fork_conflict", currentFlowId: assigned });
      }
      if (this.newSameConflictsLeft > 0) {
        this.newSameConflictsLeft -= 1;
        return reply(409, { contractVersion: "v0.2", contractRevision: 7, error: "fork_conflict", currentFlowId: request.expectedFlowId });
      }
      const before = this.revisions.get(request.expectedFlowId);
      const flowId = "flow_newphoneflow";
      const posted = request.definition;
      this.revisions.set(flowId, [{ flow: { ...posted, flowId, revision: 1 }, applied: true }]);
      this.assignments.set(kitId, flowId);
      if (before) this.revisions.set(request.expectedFlowId, before);
      return reply(201, { contractVersion: "v0.2", contractRevision: 7, flowId, revision: 1, kitId });
    }
    const flowDelete = /^\/v0\/flows\/([a-z0-9_]+)\/delete$/.exec(path);
    if (method === "POST" && flowDelete) {
      const flowId = flowDelete[1] ?? "";
      const phoneCount = [...this.assignments.values()].filter((assigned) => assigned === flowId).length;
      if (phoneCount > 0) return reply(409, { contractVersion: "v0.2", contractRevision: 7, error: "flow_in_use", phoneCount });
      if (!this.revisions.has(flowId)) return reply(404, { contractVersion: "v0.2", contractRevision: 7, error: "not_found" });
      this.revisions.delete(flowId);
      return reply(200, { contractVersion: "v0.2", contractRevision: 7, flowId, deleted: true });
    }
    const assign = /^\/v0\/kits\/([a-z_]+)\/flow$/.exec(path);
    if (method === "POST" && assign) {
      if (this.assignNotFound) return reply(404, { error: "not_found" });
      this.assignments.set(assign[1] ?? "", (body as { flowId: string }).flowId);
      return reply(200, { copiedDefinition: false });
    }
    const optIn = path.match(/^\/v0\/kits\/([a-z_]+)\/ai-opt-in$/);
    if (method === "POST" && optIn) {
      if (this.aiOptInReply) return reply(this.aiOptInReply.status, this.aiOptInReply.body);
      const wanted = (body as { optedIn: boolean }).optedIn;
      if (wanted && (body as { providerTermsConfirmed?: boolean }).providerTermsConfirmed !== true) return reply(400, { error: "provider_terms_required" });
      this.aiOptedIn = wanted;
      return reply(200, { kitId: optIn[1], optedIn: wanted, configuredIsConsent: false });
    }
    const capture = path.match(/^\/v0\/kits\/([a-z_]+)\/capture$/);
    if (method === "POST" && capture) {
      if (this.captureReply) return reply(this.captureReply.status, this.captureReply.body);
      const wanted = body as { enabled: boolean; noticePosted?: boolean };
      if (wanted.enabled && wanted.noticePosted !== true) return reply(400, { error: "notice_required" });
      if (capture[1] === "kit_desk_handset") this.captureOn = wanted.enabled;
      return reply(200, { kitId: capture[1], capture: { enabled: wanted.enabled, storesCalls: false }, affects: "next_call_only" });
    }
    if (method === "POST" && /^\/v0\/kits\/[a-z_]+\/ring$/.test(path)) {
      return reply(200, this.ringOutcome === "ringing" ? { outcome: "ringing", retry: false, kitId: "kit_desk_handset", ringId: "ring_1" } : { outcome: "no_answer", retry: false, kitId: null });
    }
    return reply(404, { error: "not_found" });
  };
}

describe("worker http adapter", () => {
  it("maps the Worker read to a snapshot and lists an unassigned phone", async () => {
    const worker = new FakeWorker();
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    const read = await port.read();
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    const { snapshot } = read;
    expect(snapshot.mode).toBe("local_worker");
    expect(snapshot.persistence).toBe("worker_draft");
    expect(snapshot.ringAvailable).toBe(true);
    expect(snapshot.kits.map((kit) => kit.kitId)).toEqual(["kit_desk_handset", "kit_hall"]);
    expect(snapshot.kits[1]).toMatchObject({ flowId: "", revision: 0 });
    expect(snapshot.kits[0]).toMatchObject({ flowId: "flow_agent_first_desk", revision: 1, entryType: "agent", menuOrGreetingBeforeAgent: false, groupDisplayName: "Front Room" });
    const history = worker.revisions.get("flow_agent_first_desk");
    const applied = history?.[0]?.flow;
    if (!history || !applied) throw new Error("fixture");
    history[0] = {
      flow: {
        ...applied,
        steps: [{ id: "say_hi", type: "play", assetId: "asset_notice", nextStepId: "agent_entry" }, AGENT],
      },
      applied: true,
    };
    const later = await new WorkerHttpAdapter({ fetchImpl: worker.fetch }).read();
    expect(later.ok && later.snapshot.kits[0]).toMatchObject({ entryType: "agent", menuOrGreetingBeforeAgent: false });
    expect(snapshot.banner).not.toContain("not listed");
    expect(snapshot.flows.map((flow) => flow.flowId).sort()).toEqual(["flow_agent_first_desk", "flow_menu"]);
    expect(snapshot.prompts[0]).toMatchObject({ promptId: "prompt_adult_desk", sourcePath: null });
    expect(snapshot.promptEditing).toBe(true);
    expect(snapshot.presenceByKitId.kit_desk_handset?.presence).toBe("never_observed");
    expect(snapshot.chatsAvailable).toBe(false);
  });

  it("shows a connected kit, a ring the Worker sent, and a live call", async () => {
    const worker = new FakeWorker();
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    worker.presence = { status: "idle", presence: "fresh", generation: 0, session: null, ring: "offered", lastClosedGeneration: 0, ignoredLateProviderFrames: 0 };
    let read = await port.read();
    expect(read.ok && read.snapshot.presenceByKitId.kit_desk_handset?.ring?.acknowledged).toBe(true);
    worker.presence = {
      status: "in_call",
      presence: "fresh",
      generation: 3,
      session: { sessionId: "s", generation: 3, agentReady: false, providerReady: false, optedIn: false, pinnedFlow: { flowId: "flow_agent_first_desk", revision: 1, entryStepId: "agent_entry", entryType: "agent" }, execution: "not_run" },
      ring: "none",
      lastClosedGeneration: 2,
      ignoredLateProviderFrames: 0,
    };
    read = await port.read();
    expect(read.ok && read.snapshot.presenceByKitId.kit_desk_handset?.session?.generation).toBe(3);
  });

  it("reports a 401 as a failed read and tells the entry the session ended", async () => {
    const worker = new FakeWorker();
    let signedOut = 0;
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch, onSignedOut: () => (signedOut += 1) });
    worker.signedIn = false;
    const read = await port.read();
    expect(read).toMatchObject({ ok: false, error: "adapter_failed" });
    expect(signedOut).toBe(1);
    const saved = await port.saveStepDraft({ flowId: "flow_menu", baseRevision: 1, stepId: "menu_gather", changes: { label: "Menu" } });
    expect(saved).toMatchObject({ ok: false, error: "adapter_failed", applied: false });
    expect(worker.calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("saves step drafts as one unapplied Worker revision, reads them back, and applies them", async () => {
    const worker = new FakeWorker();
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    const label = await port.saveStepDraft({ flowId: "flow_menu", baseRevision: 1, stepId: "menu_gather", changes: { label: " Main menu " } });
    expect(label).toMatchObject({ ok: true, stored: true, persistence: "worker_draft", applied: false });
    const branch = await port.saveStepDraft({
      flowId: "flow_menu",
      baseRevision: 1,
      stepId: "menu_branch",
      changes: { branch: { cases: [{ equals: "1", nextStepId: "bye_two" }], defaultStepId: "bye_two" } },
    });
    expect(branch.ok).toBe(true);
    let read = await port.read();
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    // The applied revision is untouched, and both drafts come back keyed on it.
    expect(read.snapshot.flows.find((flow) => flow.flowId === "flow_menu")?.revision).toBe(1);
    expect(read.snapshot.stepDrafts).toEqual([
      { flowId: "flow_menu", baseRevision: 1, stepId: "menu_gather", changes: { label: "Main menu" } },
      { flowId: "flow_menu", baseRevision: 1, stepId: "menu_branch", changes: { branch: { cases: [{ equals: "1", nextStepId: "bye_two" }], defaultStepId: "bye_two" } } },
    ]);
    const applied = await port.applyFlowDrafts({ flowId: "flow_menu", baseRevision: 1 });
    expect(applied).toMatchObject({ ok: true, flowId: "flow_menu", revision: 3, affects: "next_call_only", reachedKit: false });
    read = await port.read();
    if (!read.ok) throw new Error("read failed");
    expect(read.snapshot.flows.find((flow) => flow.flowId === "flow_menu")?.revision).toBe(3);
    expect(read.snapshot.stepDrafts).toEqual([]);
    expect(read.snapshot.stepAnnotations.find((item) => item.flowId === "flow_menu")).toEqual({ flowId: "flow_menu", revision: 3, steps: { menu_gather: { label: "Main menu" } } });
    // A label never leaks into the flow steps the pure draft rules compare.
    expect(JSON.stringify(read.snapshot.flows)).not.toContain("Main menu");
  });

  it("refuses a save or apply on a moved base, and an apply with no drafts, without writing", async () => {
    const worker = new FakeWorker();
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    const stale = await port.saveStepDraft({ flowId: "flow_menu", baseRevision: 9, stepId: "menu_gather", changes: { label: "x" } });
    expect(stale).toMatchObject({ ok: false, error: "conflict", currentRevision: 1 });
    expect(await port.applyFlowDrafts({ flowId: "flow_menu", baseRevision: 9 })).toMatchObject({ ok: false, error: "conflict", overwritten: false, merged: false });
    expect(await port.applyFlowDrafts({ flowId: "flow_menu", baseRevision: 1 })).toMatchObject({ ok: false, error: "no_drafts" });
    const invalid = await port.saveStepDraft({ flowId: "flow_menu", baseRevision: 1, stepId: "menu_gather", changes: { label: "x".repeat(41) } });
    expect(invalid).toMatchObject({ ok: false, error: "validation_failed" });
    const same = await port.saveStepDraft({ flowId: "flow_menu", baseRevision: 1, stepId: "menu_gather", changes: { label: null } });
    expect(same).toMatchObject({ ok: true, stored: false, removedEarlierDraft: false });
    expect(worker.calls.filter((call) => call.method === "POST")).toEqual([]);
  });

  it("says a draft that would make the flow too large was not saved, and what to shorten", async () => {
    const worker = new FakeWorker();
    worker.flowTooLarge = true;
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    const saved = await port.saveStepDraft({ flowId: "flow_menu", baseRevision: 1, stepId: "menu_gather", changes: { label: "Menu" } });
    expect(saved).toMatchObject({ ok: false, error: "validation_failed", applied: false });
    const message = saved.ok ? "" : saved.message;
    expect(message).toContain("The draft was not saved.");
    expect(message).toContain("larger than the Worker stores");
    expect(message).not.toContain("invalid_message");
    expect(worker.revisions.get("flow_menu")).toHaveLength(1);
  });

  it("surfaces the Worker's flow error codes and keeps nothing", async () => {
    const worker = new FakeWorker();
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    worker.rejectNextEdit = ["invalid_label"];
    const saved = await port.saveStepDraft({ flowId: "flow_menu", baseRevision: 1, stepId: "menu_gather", changes: { label: "Menu" } });
    expect(saved).toMatchObject({ ok: false, error: "validation_failed" });
    expect(!saved.ok && saved.message).toContain("invalid_label");
    const read = await port.read();
    expect(read.ok && read.snapshot.stepDrafts).toEqual([]);
  });

  it("does not lose a draft when two operators save, and applies only the drafts that were on screen", async () => {
    const worker = new FakeWorker();
    const first = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    const second = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    await first.read();
    await second.read();
    // Every write names the newest revision it was built on.
    expect((await first.saveStepDraft({ flowId: "flow_menu", baseRevision: 1, stepId: "menu_gather", changes: { label: "Menu" } })).ok).toBe(true);
    expect((worker.calls.at(-1)?.body as { baseRevision?: number }).baseRevision).toBe(1);
    expect((await second.saveStepDraft({ flowId: "flow_menu", baseRevision: 1, stepId: "bye_one", changes: { label: "Bye" } })).ok).toBe(true);
    expect((worker.calls.at(-1)?.body as { baseRevision?: number }).baseRevision).toBe(2);
    // The second save was built on the first one, so both drafts are there.
    const both = await second.read();
    expect(both.ok && both.snapshot.stepDrafts.map((draft) => draft.stepId)).toEqual(["menu_gather", "bye_one"]);
    // The first operator's page still shows only their own draft. Apply refuses to publish the one they have not seen.
    const blind = await first.applyFlowDrafts({ flowId: "flow_menu", baseRevision: 1 });
    expect(blind).toMatchObject({ ok: false, error: "conflict", overwritten: false, merged: false });
    expect(worker.calls.some((call) => call.path.endsWith("/apply"))).toBe(false);
    await first.read();
    expect(await first.applyFlowDrafts({ flowId: "flow_menu", baseRevision: 1 })).toMatchObject({ ok: true, revision: 3 });
  });

  it("reports a save that loses a race as a conflict and writes nothing", async () => {
    const worker = new FakeWorker();
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    const racing: typeof fetch = async (input, init) => {
      // Another operator's save lands between this adapter's read and its write.
      if (init?.method === "POST" && String(input) === "/v0/flows") {
        worker.revisions.get("flow_menu")?.push({ flow: menuFlow(2, { label: "Theirs" }), applied: false });
      }
      return worker.fetch(input, init);
    };
    const raced = new WorkerHttpAdapter({ fetchImpl: racing });
    const saved = await raced.saveStepDraft({ flowId: "flow_menu", baseRevision: 1, stepId: "bye_one", changes: { label: "Mine" } });
    expect(saved).toMatchObject({ ok: false, error: "conflict", applied: false });
    const read = await port.read();
    expect(read.ok && read.snapshot.stepDrafts).toEqual([{ flowId: "flow_menu", baseRevision: 1, stepId: "menu_gather", changes: { label: "Theirs" } }]);
  });

  it("will not apply an unapplied revision that renames the flow", async () => {
    const worker = new FakeWorker();
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    worker.revisions.get("flow_menu")?.push({ flow: { ...menuFlow(2, { label: "Menu" }), name: "Renamed" }, applied: false });
    const read = await port.read();
    expect(read.ok && read.snapshot.stepDrafts).toEqual([]);
    expect(read.ok && read.snapshot.banner).toContain("flow_menu");
    expect(await port.applyFlowDrafts({ flowId: "flow_menu", baseRevision: 1 })).toMatchObject({ ok: false, error: "validation_failed" });
    expect(worker.calls.some((call) => call.path.endsWith("/apply"))).toBe(false);
  });

  it("discards one step draft and keeps the others", async () => {
    const worker = new FakeWorker();
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    await port.saveStepDraft({ flowId: "flow_menu", baseRevision: 1, stepId: "menu_gather", changes: { label: "Menu" } });
    await port.saveStepDraft({ flowId: "flow_menu", baseRevision: 1, stepId: "bye_one", changes: { label: "Bye" } });
    expect(await port.discardStepDraft({ flowId: "flow_menu", baseRevision: 1, stepId: "menu_gather" })).toMatchObject({ ok: true, removed: true });
    expect(await port.discardStepDraft({ flowId: "flow_menu", baseRevision: 1, stepId: "menu_gather" })).toMatchObject({ ok: true, removed: false });
    const read = await port.read();
    expect(read.ok && read.snapshot.stepDrafts.map((draft) => draft.stepId)).toEqual(["bye_one"]);
  });

  it("assigns a shared flow, reports an unchanged assignment without a write, and rings", async () => {
    const worker = new FakeWorker();
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    expect(await port.assignFlowToKit({ kitId: "kit_hall", flowId: "flow_menu" })).toMatchObject({ ok: true, unchanged: false, forked: false, revision: 1 });
    const writes = worker.calls.filter((call) => call.method === "POST").length;
    expect(await port.assignFlowToKit({ kitId: "kit_hall", flowId: "flow_menu" })).toMatchObject({ ok: true, unchanged: true });
    expect(worker.calls.filter((call) => call.method === "POST").length).toBe(writes);
    expect(await port.assignFlowToKit({ kitId: "kit_nope", flowId: "flow_menu" })).toMatchObject({ ok: false, error: "unknown_kit" });
    expect(await port.assignFlowToKit({ kitId: "kit_hall", flowId: "flow_nope" })).toMatchObject({ ok: false, error: "unknown_flow" });
    expect(await port.ring("kit_desk_handset")).toMatchObject({ ok: true, outcome: "ringing", kitId: "kit_desk_handset", retry: false });
    worker.ringOutcome = "no_answer";
    expect(await port.ring("kit_desk_handset")).toMatchObject({ ok: true, outcome: "no_answer", kitId: null });
    expect(await port.hangup("kit_desk_handset", 1)).toMatchObject({ ok: false, error: "unsupported", resurrected: false });
  });

  it("reports and changes a kit's AI switch, and says plainly when the Worker refuses", async () => {
    const worker = new FakeWorker();
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    const first = await port.read();
    const desk = first.ok ? first.snapshot.kits.find((kit) => kit.kitId === "kit_desk_handset") : undefined;
    expect(desk?.ai).toEqual({ optedIn: false, configured: true });
    // A kit the Worker says nothing about is treated as off and unconfigured, never as on.
    const silent = new FakeWorker();
    silent.reportAi = false;
    const silentRead = await new WorkerHttpAdapter({ fetchImpl: silent.fetch }).read();
    if (!silentRead.ok) throw new Error("silent Worker read failed");
    const silentDesk = silentRead.snapshot.kits.find((kit) => kit.kitId === "kit_desk_handset");
    expect(silentDesk).toBeDefined();
    expect(silentDesk?.ai).toEqual({ optedIn: false, configured: false });

    expect(await port.setAiOptIn("kit_desk_handset", true, true)).toMatchObject({ ok: true, optedIn: true });
    expect(worker.calls.at(-1)).toMatchObject({
      method: "POST",
      path: "/v0/kits/kit_desk_handset/ai-opt-in",
      body: { optedIn: true, providerTermsConfirmed: true },
    });
    const second = await port.read();
    expect(second.ok && second.snapshot.kits.find((kit) => kit.kitId === "kit_desk_handset")?.ai?.optedIn).toBe(true);
    // Off carries no tick.
    expect(await port.setAiOptIn("kit_desk_handset", false, true)).toMatchObject({ ok: true, optedIn: false });
    expect(worker.calls.at(-1)?.body).toEqual({ optedIn: false });

    // Without the provider-terms tick it is refused, and the message says why. No phone is refused for its audience.
    const refused = await port.setAiOptIn("kit_desk_handset", true);
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain("provider's terms");
    // Switching off while the Worker cannot confirm the call ended is not reported as a clean success.
    worker.aiOptInReply = { status: 503, body: { error: "revocation_pending" } };
    const pending = await port.setAiOptIn("kit_desk_handset", false);
    expect(pending.ok).toBe(false);
    expect(pending.message).toContain("could not confirm");
    // A reply that does not echo the requested state is not treated as a change.
    worker.aiOptInReply = { status: 200, body: { optedIn: false } };
    expect((await port.setAiOptIn("kit_desk_handset", true, true)).ok).toBe(false);
    worker.aiOptInReply = { status: 401, body: { error: "unauthorized" } };
    expect((await port.setAiOptIn("kit_desk_handset", true, true)).ok).toBe(false);
  });

  it("reads and changes a kit's recording switch, sending only the notice tick", async () => {
    const worker = new FakeWorker();
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    const first = await port.read();
    const desk = first.ok ? first.snapshot.kits.find((kit) => kit.kitId === "kit_desk_handset") : undefined;
    expect(desk?.capture).toEqual({ enabled: false, storesCalls: false });

    const switchedOn = await port.setCapture("kit_desk_handset", { enabled: true, noticePosted: true });
    expect(switchedOn).toMatchObject({ ok: true, enabled: true });
    // The Worker stores nothing yet, so the message must not claim recording has started.
    expect(switchedOn.message).toBe("Saved. Nothing is recorded yet: recording is still being built.");
    expect(switchedOn.message).not.toMatch(/Recording is on/);
    expect(worker.calls.at(-1)).toMatchObject({
      method: "POST",
      path: "/v0/kits/kit_desk_handset/capture",
      body: { enabled: true, noticePosted: true },
    });
    const second = await port.read();
    expect(second.ok && second.snapshot.kits.find((kit) => kit.kitId === "kit_desk_handset")?.capture?.enabled).toBe(true);

    // Off carries no ticks.
    expect(await port.setCapture("kit_desk_handset", { enabled: false, noticePosted: true })).toMatchObject({ ok: true, enabled: false });
    expect(worker.calls.at(-1)?.body).toEqual({ enabled: false });

    const noNotice = await port.setCapture("kit_desk_handset", { enabled: true, noticePosted: false });
    expect(noNotice.ok).toBe(false);
    expect(noNotice.message).toContain("notice");
    // A Worker whose database has not had the migration answers 503, and the message says the switch did not change.
    worker.captureReply = { status: 503, body: { error: "capture_unavailable" } };
    const notReady = await port.setCapture("kit_desk_handset", { enabled: true, noticePosted: true });
    expect(notReady.ok).toBe(false);
    expect(notReady.message).toBe("Not changed. This Worker's database is not ready for the recording switch yet.");
    worker.captureReply = null;
    worker.signedIn = false;
    expect((await port.setCapture("kit_desk_handset", { enabled: true, noticePosted: true })).ok).toBe(false);

    // An older Worker with no capture block: the kit is listed and has no switch.
    const old = new FakeWorker();
    old.reportCapture = false;
    const oldRead = await new WorkerHttpAdapter({ fetchImpl: old.fetch }).read();
    if (!oldRead.ok) throw new Error("old Worker read failed");
    const oldDesk = oldRead.snapshot.kits.find((kit) => kit.kitId === "kit_desk_handset");
    expect(oldDesk).toBeDefined();
    expect(oldDesk?.capture).toBeUndefined();
  });

  it("does not present a Worker revision with a changed step set as step drafts", () => {
    const applied = menuFlow(1);
    const reshaped = { ...menuFlow(2), steps: menuFlow(2).steps.slice(0, 3) };
    expect(stepDraftsBetween(applied, reshaped)).toBeNull();
    expect(stepDraftsBetween(applied, menuFlow(2, { label: "Menu", one: "bye_two" }))).toHaveLength(2);
    const body = new FakeWorker().body();
    const menu = body.flows.find((flow) => flow.flowId === "flow_menu");
    if (!menu) throw new Error("fixture");
    menu.draft = reshaped;
    const records = recordsFromWorker(body);
    expect(records.get("flow_menu")).toMatchObject({ draftUnreadable: true, drafts: [] });
    const shown = snapshotFromWorker(body, records);
    expect(shown.banner).toContain("flow_menu");
    expect(shown.unreadableDraftFlowIds).toEqual(["flow_menu"]);
    const record = records.get("flow_menu");
    if (!record) throw new Error("fixture");
    expect(composeDefinition(record, []).steps).toEqual(applied.steps);
  });
});

describe("agent language drafts", () => {
  it("saves a language as an unapplied Worker revision and reads it back as the step's draft", async () => {
    const worker = new FakeWorker();
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    expect((await port.read()).ok).toBe(true);
    const saved = await port.saveStepDraft({
      flowId: "flow_agent_first_desk",
      baseRevision: 1,
      stepId: "agent_entry",
      changes: { language: "es-US" },
    });
    expect(saved).toMatchObject({ ok: true, stored: true, applied: false, persistence: "worker_draft" });
    const latest = worker.revisions.get("flow_agent_first_desk")?.at(-1);
    expect(latest?.applied).toBe(false);
    expect(latest?.flow.steps[0]).toMatchObject({ id: "agent_entry", type: "agent", language: "es-US" });
    const read = await port.read();
    if (!read.ok) throw new Error("read failed");
    expect(read.snapshot.flows.find((flow) => flow.flowId === "flow_agent_first_desk")?.steps[0]).not.toHaveProperty("language");
    expect(read.snapshot.stepDrafts).toEqual([
      { flowId: "flow_agent_first_desk", baseRevision: 1, stepId: "agent_entry", changes: { language: "es-US" } },
    ]);
  });

  it("keeps no draft for English on a step with no language, and refuses an unlisted code without writing", async () => {
    const worker = new FakeWorker();
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    expect((await port.read()).ok).toBe(true);
    const unchanged = await port.saveStepDraft({ flowId: "flow_agent_first_desk", baseRevision: 1, stepId: "agent_entry", changes: { language: "en-US" } });
    expect(unchanged).toMatchObject({ ok: true, stored: false });
    const writes = () => worker.calls.filter((call) => call.method !== "GET").length;
    const before = writes();
    const refused = await port.saveStepDraft({
      flowId: "flow_agent_first_desk",
      baseRevision: 1,
      stepId: "agent_entry",
      changes: { language: "sv-SE" as never },
    });
    expect(refused).toMatchObject({ ok: false, error: "validation_failed", applied: false });
    expect(writes()).toBe(before);
  });
});

describe("agent prompt drafts", () => {
  it("keeps a prompt change as an unapplied revision and leaves the published step unchanged", async () => {
    const worker = new FakeWorker();
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    const saved = await port.saveAgentPrompt({
      flowId: "flow_agent_first_desk",
      baseRevision: 1,
      stepId: "agent_entry",
      text: "  New desk prompt.  ",
    });
    expect(saved).toMatchObject({ ok: true, stored: true, applied: false, persistence: "worker_draft" });
    expect(worker.calls.at(-1)).toMatchObject({
      method: "POST",
      path: "/v0/flows/flow_agent_first_desk/steps/agent_entry/prompt",
      body: { text: "  New desk prompt.  ", baseRevision: 1 },
    });
    const read = await port.read();
    if (!read.ok) throw new Error("read failed");
    const applied = read.snapshot.flows.find((flow) => flow.flowId === "flow_agent_first_desk");
    expect(applied?.revision).toBe(1);
    expect(JSON.stringify(applied?.steps)).not.toContain("New desk prompt.");
    expect(read.snapshot.prompts[0]?.text).toBe("Operator-authored desk prompt.");
    expect(read.snapshot.stepDrafts).toEqual([
      { flowId: "flow_agent_first_desk", baseRevision: 1, stepId: "agent_entry", changes: { promptText: "New desk prompt." } },
    ]);
    const refused = await port.saveAgentPrompt({ flowId: "flow_menu", baseRevision: 1, stepId: "menu_gather", text: "No." });
    expect(refused).toMatchObject({ ok: false, error: "not_agent_step", applied: false });
  });

  it("says why a prompt that makes the flow too large was not saved, and what to shorten", async () => {
    const worker = new FakeWorker();
    worker.flowTooLarge = true;
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    const text = "字".repeat(30_000);
    const saved = await port.saveAgentPrompt({ flowId: "flow_agent_first_desk", baseRevision: 1, stepId: "agent_entry", text });
    expect(saved).toMatchObject({ ok: false, error: "validation_failed", applied: false });
    const message = saved.ok ? "" : saved.message;
    expect(message).toContain("The agent prompt was not saved.");
    expect(message).toContain("larger than the Worker stores");
    expect(message).toContain("Shorten this prompt, or the prompts and spoken lines on other steps.");
    expect(message).not.toContain("字");
    expect(worker.revisions.get("flow_agent_first_desk")).toHaveLength(1);
  });

  it("sends the revision the page showed, so another tab's draft is a conflict", async () => {
    const worker = new FakeWorker();
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    const read = await port.read();
    expect(read.ok).toBe(true);
    const history = worker.revisions.get("flow_agent_first_desk");
    const latest = history?.at(-1);
    if (!history || !latest) throw new Error("fixture");
    history.push({ flow: { ...latest.flow, revision: latest.flow.revision + 1 }, applied: false });
    const conflict = await port.saveAgentPrompt({
      flowId: "flow_agent_first_desk",
      baseRevision: 1,
      stepId: "agent_entry",
      text: "From this tab.",
    });
    expect(conflict).toMatchObject({ ok: false, error: "conflict", applied: false });
    expect(worker.calls.at(-1)?.body).toMatchObject({ baseRevision: 1 });
  });

  it("uses the revision from a prompt save for the next one, so a partial save is not a false conflict", async () => {
    const worker = new FakeWorker();
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    expect((await port.read()).ok).toBe(true);
    const first = await port.saveAgentPrompt({
      flowId: "flow_agent_first_desk",
      baseRevision: 1,
      stepId: "agent_entry",
      text: "First draft.",
    });
    expect(first).toMatchObject({ ok: true, stored: true, revision: 2 });
    const second = await port.saveAgentPrompt({
      flowId: "flow_agent_first_desk",
      baseRevision: 1,
      stepId: "agent_entry",
      text: "Second draft.",
    });
    expect(second).toMatchObject({ ok: true, stored: true, revision: 3 });
    expect(worker.calls.at(-1)?.body).toMatchObject({ baseRevision: 2, text: "Second draft." });
  });

  it("treats a prompt-only draft as readable and writes it back onto the agent step", () => {
    const applied = {
      schemaVersion: "v0" as const,
      flowId: "flow_agent_first_desk",
      name: "Agent first desk",
      revision: 1,
      entryStepId: "agent_entry",
      steps: [AGENT],
    };
    const draft = { ...applied, revision: 2, steps: [{ ...AGENT, promptText: "New desk prompt." }] };
    const drafts = stepDraftsBetween(applied, draft);
    expect(drafts).toEqual([
      { flowId: "flow_agent_first_desk", baseRevision: 1, stepId: "agent_entry", changes: { promptText: "New desk prompt." } },
    ]);
    const body = new FakeWorker().body();
    const flow = body.flows.find((item) => item.flowId === "flow_agent_first_desk");
    if (!flow || !drafts) throw new Error("fixture");
    flow.draft = draft;
    const record = recordsFromWorker(body).get("flow_agent_first_desk");
    if (!record) throw new Error("record");
    expect(record.draftUnreadable).toBe(false);
    const composed = composeDefinition(record, drafts);
    expect(composed.steps[0]).toMatchObject({ type: "agent", promptText: "New desk prompt." });
    expect(record.applied.steps[0]).not.toHaveProperty("promptText");
    const cleared = { ...applied, revision: 3, steps: [AGENT] };
    expect(stepDraftsBetween(draft, cleared)).toEqual([
      { flowId: "flow_agent_first_desk", baseRevision: 2, stepId: "agent_entry", changes: { promptText: null } },
    ]);
  });

  it("reads a voice change as a step draft and writes it back, and a cleared voice as null", () => {
    const applied = {
      schemaVersion: "v0" as const,
      flowId: "flow_agent_first_desk",
      name: "Agent first desk",
      revision: 1,
      entryStepId: "agent_entry",
      steps: [AGENT],
    };
    const draft = { ...applied, revision: 2, steps: [{ ...AGENT, voice: "Gacrux" as const }] };
    const drafts = stepDraftsBetween(applied, draft);
    expect(drafts).toEqual([{ flowId: "flow_agent_first_desk", baseRevision: 1, stepId: "agent_entry", changes: { voice: "Gacrux" } }]);
    const body = new FakeWorker().body();
    const flow = body.flows.find((item) => item.flowId === "flow_agent_first_desk");
    if (!flow || !drafts) throw new Error("fixture");
    flow.draft = draft;
    const record = recordsFromWorker(body).get("flow_agent_first_desk");
    if (!record) throw new Error("record");
    expect(record.draftUnreadable).toBe(false);
    expect(composeDefinition(record, drafts).steps[0]).toMatchObject({ type: "agent", voice: "Gacrux" });
    expect(stepDraftsBetween(draft, { ...applied, revision: 3 })).toEqual([
      { flowId: "flow_agent_first_desk", baseRevision: 2, stepId: "agent_entry", changes: { voice: null } },
    ]);
  });

  it("shows no step draft after saving the applied prompt over a later draft, so Apply has nothing", async () => {
    const worker = new FakeWorker();
    const history = worker.revisions.get("flow_agent_first_desk");
    const applied = history?.[0]?.flow;
    if (!history || !applied) throw new Error("fixture");
    const appliedText = "Applied wording A.";
    const draftText = "Draft wording B.";
    history[0] = { flow: { ...applied, steps: [{ ...AGENT, promptText: appliedText }] }, applied: true };
    history.push({ flow: { ...applied, revision: 2, steps: [{ ...AGENT, promptText: draftText }] }, applied: false });
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    const before = await port.read();
    if (!before.ok) throw new Error("read failed");
    expect(before.snapshot.stepDrafts).toEqual([
      { flowId: "flow_agent_first_desk", baseRevision: 1, stepId: "agent_entry", changes: { promptText: draftText } },
    ]);
    const saved = await port.saveAgentPrompt({
      flowId: "flow_agent_first_desk",
      baseRevision: 1,
      stepId: "agent_entry",
      text: appliedText,
    });
    expect(saved).toMatchObject({ ok: true, stored: true, applied: false });
    const after = await port.read();
    if (!after.ok) throw new Error("read failed");
    expect(after.snapshot.stepDrafts.filter((item) => item.flowId === "flow_agent_first_desk")).toEqual([]);
    expect(await port.applyFlowDrafts({ flowId: "flow_agent_first_desk", baseRevision: 1 })).toMatchObject({ ok: false, error: "no_drafts" });
  });
});

describe("editor poll and draft revision", () => {
  it("keeps the draft revision from the last read until something reads again", async () => {
    const worker = new FakeWorker();
    const history = worker.revisions.get("flow_agent_first_desk");
    const applied = history?.[0]?.flow;
    if (!history || !applied) throw new Error("fixture");
    history.push({ flow: { ...applied, revision: 2, steps: [{ ...AGENT, promptText: "MINE" }] }, applied: false });
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    expect((await port.read()).ok).toBe(true);
    history.push({ flow: { ...applied, revision: 3, steps: [{ ...AGENT, promptText: "THEIRS" }] }, applied: false });
    const blocked = await port.saveAgentPrompt({
      flowId: "flow_agent_first_desk",
      baseRevision: 1,
      stepId: "agent_entry",
      text: "From this tab.",
    });
    expect(blocked).toMatchObject({ ok: false, error: "conflict" });
    expect((worker.calls.at(-1)?.body as { baseRevision?: number }).baseRevision).toBe(2);
    expect((await port.read()).ok).toBe(true);
    const afterPoll = await port.saveAgentPrompt({
      flowId: "flow_agent_first_desk",
      baseRevision: 1,
      stepId: "agent_entry",
      text: "From this tab.",
    });
    expect(afterPoll.ok).toBe(true);
    expect((worker.calls.at(-1)?.body as { baseRevision?: number }).baseRevision).toBe(3);
  });
});

describe("flow fork and delete (PR 73)", () => {
  const definition = {
    schemaVersion: "v0" as const,
    flowId: "flow_agent_first_desk",
    name: "Agent first desk (Desk Handset)",
    revision: 1,
    entryStepId: "agent_entry",
    steps: [AGENT],
  };

  it("does not call the Worker when flowFork is absent or false", async () => {
    const absent = new FakeWorker();
    const port = new WorkerHttpAdapter({ fetchImpl: absent.fetch });
    expect(await port.forkFlow({ kitId: "kit_desk_handset", sourceFlowId: "flow_agent_first_desk", baseRevision: 1, definition })).toMatchObject({
      ok: false,
      error: "not_available",
    });
    expect(absent.calls).toEqual([]);
    absent.flowFork = false;
    const read = await port.read();
    expect(read.ok && read.snapshot.flowFork).toBe(false);
    absent.calls.length = 0;
    expect(await port.forkFlow({ kitId: "kit_desk_handset", sourceFlowId: "flow_agent_first_desk", baseRevision: 1, definition })).toMatchObject({
      ok: false,
      error: "not_available",
    });
    expect(absent.calls.every((call) => !call.path.endsWith("/flow/fork"))).toBe(true);
    expect(absent.calls.some((call) => call.path.endsWith("/flow") && !call.path.endsWith("/flow/fork"))).toBe(false);
  });

  it("posts one fork and reads revision 1, and a 409 fork_conflict changes nothing further", async () => {
    const worker = new FakeWorker();
    worker.flowFork = true;
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    worker.assignments.set("kit_hall", "flow_agent_first_desk");
    const read = await port.read();
    expect(read.ok && read.snapshot.flowFork).toBe(true);
    worker.calls.length = 0;
    const forked = await port.forkFlow({ kitId: "kit_desk_handset", sourceFlowId: "flow_agent_first_desk", baseRevision: 1, definition });
    expect(forked).toMatchObject({ ok: true, flowId: "flow_0123456789abcdef", revision: 1, kitId: "kit_desk_handset" });
    expect(worker.calls).toHaveLength(1);
    expect(worker.calls[0]).toMatchObject({
      method: "POST",
      path: "/v0/kits/kit_desk_handset/flow/fork",
      body: { sourceFlowId: "flow_agent_first_desk", baseRevision: 1, definition },
    });
    const again = await port.forkFlow({ kitId: "kit_desk_handset", sourceFlowId: "flow_agent_first_desk", baseRevision: 1, definition });
    expect(again).toMatchObject({
      ok: false,
      error: "fork_conflict",
      message: "This phone is on another flow now.",
      currentFlowId: "flow_0123456789abcdef",
      currentRevision: 1,
      currentDraftRevision: 1,
    });
    expect(worker.assignments.get("kit_desk_handset")).toBe("flow_0123456789abcdef");
    expect(worker.calls.filter((call) => call.path === "/v0/kits/kit_desk_handset/flow")).toEqual([]);
  });

  it("reports flow_in_use with phoneCount and deletes nothing", async () => {
    const worker = new FakeWorker();
    worker.flowFork = true;
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    await port.read();
    const refused = await port.deleteFlow("flow_agent_first_desk");
    expect(refused).toMatchObject({ ok: false, error: "flow_in_use", phoneCount: 1 });
    expect(worker.revisions.has("flow_agent_first_desk")).toBe(true);
    worker.assignments.set("kit_desk_handset", "flow_menu");
    const removed = await port.deleteFlow("flow_agent_first_desk");
    expect(removed).toMatchObject({ ok: true, flowId: "flow_agent_first_desk", deleted: true });
    expect(worker.revisions.has("flow_agent_first_desk")).toBe(false);
  });

  it("says deleting is not available when flowFork is absent and does not call", async () => {
    const worker = new FakeWorker();
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    await port.read();
    worker.calls.length = 0;
    expect(await port.deleteFlow("flow_menu")).toMatchObject({
      ok: false,
      error: "not_available",
      message: "Deleting a flow isn't available on this server yet. Nothing was deleted.",
    });
    expect(worker.calls.filter((call) => call.path.endsWith("/delete"))).toEqual([]);
  });

  it("keeps the shared label, moves the draft revision, and refuses a deleted revision", async () => {
    const worker = new FakeWorker();
    worker.flowFork = true;
    worker.assignments.set("kit_hall", "flow_agent_first_desk");
    const history = worker.revisions.get("flow_agent_first_desk");
    const applied = history?.[0]?.flow;
    if (!history || !applied) throw new Error("fixture");
    history.push({
      flow: { ...applied, revision: 2, steps: [{ ...AGENT, label: "Front desk v2" }] },
      applied: false,
    });
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    await port.read();
    const definition = {
      ...applied,
      name: "Hallway",
      steps: [{ ...AGENT, promptText: "ONLY-THIS-PHONE" }],
    };
    const forked = await port.forkFlow({
      kitId: "kit_hall",
      sourceFlowId: "flow_agent_first_desk",
      baseRevision: 1,
      sourceDraftRevision: 2,
      definition,
    });
    expect(forked).toMatchObject({ ok: true, revision: 1 });
    const source = worker.revisions.get("flow_agent_first_desk") ?? [];
    expect(source.map((item) => ({ revision: item.flow.revision, applied: item.applied }))).toEqual([
      { revision: 1, applied: true },
      { revision: 3, applied: false },
    ]);
    expect(source[1]?.flow.steps[0]).not.toHaveProperty("label");
    expect(source[1]?.flow.steps[0]).not.toHaveProperty("promptText");
    expect(JSON.stringify(source)).not.toContain("ONLY-THIS-PHONE");
    const stalePrompt = await port.saveAgentPrompt({
      flowId: "flow_agent_first_desk",
      baseRevision: 1,
      stepId: "agent_entry",
      text: "LATER",
    });
    expect(stalePrompt).toMatchObject({
      ok: false,
      error: "conflict",
      message: "The drafts changed on the Worker. Nothing was saved. Reload to see the drafts.",
    });
    const beforeReload = await port.applyFlowDrafts({ flowId: "flow_agent_first_desk", baseRevision: 1 });
    expect(beforeReload).toMatchObject({ ok: false, error: "no_drafts" });
    source.push({
      flow: { ...applied, revision: 4, steps: [{ ...AGENT, label: "After the fork" }] },
      applied: false,
    });
    await port.read();
    worker.applyNotFound = true;
    const appliedGone = await port.applyFlowDrafts({ flowId: "flow_agent_first_desk", baseRevision: 1 });
    expect(appliedGone).toMatchObject({ ok: false, message: "That draft revision is gone. Nothing was applied. Reload to see the drafts." });
  });

  it("maps a starter's flowErrors and a deleted flow on assign", async () => {
    const worker = new FakeWorker();
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    worker.kitFlowErrors = ["invalid_flow", "emergency_not_configurable_in_flow"];
    expect(
      await port.createKit({ displayName: "Porch", groupId: "group_front_room", flowId: "flow_agent_first_desk", adultsOnly: false }),
    ).toEqual({
      ok: false,
      error: "invalid_message",
      message: "That starter no longer passes today's checks (invalid_flow, emergency_not_configurable_in_flow). Choose another. No phone was added.",
    });
    worker.kitFlowErrors = null;
    await port.read();
    worker.assignNotFound = true;
    expect(await port.assignFlowToKit({ kitId: "kit_desk_handset", flowId: "flow_menu" })).toMatchObject({
      ok: false,
      message: "That flow was deleted. Reload.",
    });
  });

  it("reads sharedDraftDiscarded and treats a missing value as false", async () => {
    const worker = new FakeWorker();
    worker.flowFork = true;
    worker.assignments.set("kit_hall", "flow_agent_first_desk");
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    await port.read();
    const again = async () => {
      worker.assignments.set("kit_desk_handset", "flow_agent_first_desk");
      return port.forkFlow({ kitId: "kit_desk_handset", sourceFlowId: "flow_agent_first_desk", baseRevision: 1, definition });
    };
    expect(await again()).toMatchObject({ ok: true, sharedDraftDiscarded: false });
    worker.sharedDraftDiscarded = false;
    expect(await again()).toMatchObject({ ok: true, sharedDraftDiscarded: false });
    worker.sharedDraftDiscarded = true;
    expect(await again()).toMatchObject({
      ok: true,
      sharedDraftDiscarded: true,
      message: "This phone now has its own flow. Draft changes to the shared flow moved to This phone.",
    });
  });

  it("refuses an oversize fork with flow_too_large and writes nothing", async () => {
    const worker = new FakeWorker();
    worker.flowFork = true;
    worker.forkTooLarge = true;
    worker.assignments.set("kit_hall", "flow_agent_first_desk");
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    await port.read();
    const before = worker.assignments.get("kit_desk_handset");
    const result = await port.forkFlow({
      kitId: "kit_desk_handset",
      sourceFlowId: "flow_agent_first_desk",
      baseRevision: 1,
      definition,
    });
    expect(result).toEqual({ ok: false, error: "flow_too_large", message: FORK_TOO_LARGE });
    expect(worker.assignments.get("kit_desk_handset")).toBe(before);
    expect(worker.revisions.has("flow_0123456789abcdef")).toBe(false);
    worker.forkTooLargePart = "shared";
    const shared = await port.forkFlow({
      kitId: "kit_desk_handset",
      sourceFlowId: "flow_agent_first_desk",
      baseRevision: 1,
      definition,
    });
    expect(shared).toEqual({
      ok: false,
      error: "flow_too_large",
      message: "The shared flow is too large to split. Shorten it first. Nothing was changed.",
    });
    expect(SHARED_FORK_TOO_LARGE).toBe("The shared flow is too large to split. Shorten it first. Nothing was changed.");
    expect(worker.assignments.get("kit_desk_handset")).toBe(before);
  });

  it("refuses an oversize starter with flow_too_large and adds no phone", async () => {
    const worker = new FakeWorker();
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    await port.read();
    const before = worker.assignments.size;
    worker.kitTooLarge = true;
    expect(await port.createKit({ displayName: "Porch", groupId: "group_front_room", flowId: "flow_agent_first_desk", adultsOnly: false })).toEqual({
      ok: false,
      error: "flow_too_large",
      message: STARTER_TOO_LARGE,
    });
    expect(worker.assignments.size).toBe(before);
    expect(worker.calls.some((call) => call.path === "/v0/kits" && call.method === "POST")).toBe(true);
    worker.kitTooLarge = false;
    worker.kitPromptSteps = ["agent_entry"];
    const banned = await port.createKit({ displayName: "Porch", groupId: "group_front_room", flowId: "flow_agent_first_desk", adultsOnly: false });
    expect(banned).toMatchObject({
      ok: false,
      error: "invalid_message",
      stepIds: ["agent_entry"],
      message: expect.stringContaining("Agent step 1"),
    });
    expect(banned.ok ? "" : banned.message).not.toContain("\u3164");
    expect(banned.ok ? "" : banned.message).toContain("No phone was added.");
    expect(worker.assignments.size).toBe(before);
    worker.kitPromptSteps = null;
    const unnamed = await port.createKit({ displayName: "Porch", groupId: "group_front_room", flowId: "flow_agent_first_desk", adultsOnly: false });
    expect(unnamed).toMatchObject({
      ok: false,
      message: "That starter no longer passes today's checks (invalid_prompt_text). Choose another. No phone was added.",
    });
    expect(worker.assignments.size).toBe(before);
  });

  it("does not repeat Nothing was changed on a fork failure", async () => {
    const worker = new FakeWorker();
    worker.flowFork = true;
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    await port.read();
    const result = await port.forkFlow({
      kitId: "kit_desk_handset",
      sourceFlowId: "flow_agent_first_desk",
      baseRevision: 1,
      definition: {
        schemaVersion: "v0",
        flowId: "flow_agent_first_desk",
        name: "Alone",
        revision: 1,
        entryStepId: "agent_entry",
        steps: [AGENT],
      },
    });
    expect(result).toMatchObject({ ok: false, error: "not_shared" });
    expect(result.ok ? "" : result.message.match(/Nothing was changed/g)?.length ?? 0).toBeLessThan(2);
    worker.forkStatus = 500;
    const failed = await port.forkFlow({
      kitId: "kit_desk_handset",
      sourceFlowId: "flow_agent_first_desk",
      baseRevision: 1,
      definition,
    });
    expect(failed).toMatchObject({ ok: false, error: "adapter_failed" });
    expect(failed.ok ? "" : failed.message.match(/Nothing was changed/g)?.length ?? 0).toBe(1);
    expect(failed.ok ? "" : failed.message).toContain("500");
  });

  it("posts one new flow and leaves the old flow's drafts", async () => {
    const worker = new FakeWorker();
    worker.flowFork = true;
    worker.assignments.set("kit_hall", "flow_agent_first_desk");
    const history = worker.revisions.get("flow_agent_first_desk");
    const applied = history?.[0]?.flow;
    if (!history || !applied) throw new Error("fixture");
    history.push({ flow: { ...applied, revision: 2, steps: [{ ...AGENT, label: "Front desk v2" }] }, applied: false });
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    await port.read();
    const created = await port.newPhoneFlow({
      kitId: "kit_hall",
      expectedFlowId: "flow_agent_first_desk",
      definition: { ...applied, name: "Hallway copy" },
    });
    expect(created).toMatchObject({ ok: true, flowId: "flow_newphoneflow", revision: 1, kitId: "kit_hall" });
    expect(worker.calls.at(-1)?.path).toBe("/v0/kits/kit_hall/flow/new");
    expect(worker.calls.at(-1)?.body).toEqual({ expectedFlowId: "flow_agent_first_desk", definition: { ...applied, name: "Hallway copy" } });
    expect(worker.revisions.get("flow_agent_first_desk")?.map((item) => item.flow.revision)).toEqual([1, 2]);
    expect(worker.assignments.get("kit_desk_handset")).toBe("flow_agent_first_desk");
    expect(worker.assignments.get("kit_hall")).toBe("flow_newphoneflow");
  });

  it("maps fork_conflict, a phone with no flow, not_found, flowErrors, and flow_too_large", async () => {
    const worker = new FakeWorker();
    worker.flowFork = true;
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    await port.read();
    worker.assignments.set("kit_hall", "flow_menu");
    const moved = await port.newPhoneFlow({ kitId: "kit_hall", expectedFlowId: "flow_agent_first_desk", definition });
    expect(moved).toMatchObject({ ok: false, error: "fork_conflict", currentFlowId: "flow_menu", message: "This phone is on another flow now." });
    worker.assignments.delete("kit_desk_handset");
    const none = await port.newPhoneFlow({ kitId: "kit_desk_handset", expectedFlowId: "flow_agent_first_desk", definition });
    expect(none).toMatchObject({
      ok: false,
      error: "fork_conflict",
      currentFlowId: null,
      message: "This phone has no flow now. Reload to see the phones.",
    });
    const missing = await port.newPhoneFlow({ kitId: "kit_missing", expectedFlowId: "flow_agent_first_desk", definition });
    expect(missing).toMatchObject({ ok: false, error: "not_found", message: "That phone is gone. Reload to see the phones." });
    worker.newRefusal = "codes";
    const coded = await port.newPhoneFlow({ kitId: "kit_hall", expectedFlowId: "flow_menu", definition });
    expect(coded).toMatchObject({ ok: false, error: "invalid_message", message: NEW_FLOW_REFUSED });
    expect(coded.ok ? "" : coded.message).not.toContain("emergency_not_configurable_in_flow");
    worker.newRefusal = "step";
    const labeled = { ...definition, steps: [{ ...AGENT, label: "Front desk", promptText: "Desk \u3164 line" }] };
    const stepped = await port.newPhoneFlow({ kitId: "kit_hall", expectedFlowId: "flow_menu", definition: labeled });
    expect(stepped).toMatchObject({
      ok: false,
      error: "invalid_message",
      stepIds: ["agent_entry"],
      message: "The prompt in Front desk has a character that isn't allowed. Open it, remove it, and try again.",
    });
    expect(stepped.ok ? "" : stepped.message).not.toContain("\u3164");
    expect(stepped.ok ? "" : stepped.message).not.toContain("Desk line");
    worker.newRefusal = "bare";
    expect(await port.newPhoneFlow({ kitId: "kit_hall", expectedFlowId: "flow_menu", definition })).toEqual({
      ok: false,
      error: "invalid_message",
      message: NEW_FLOW_REFUSED,
    });
    worker.newRefusal = "too_large";
    expect(await port.newPhoneFlow({ kitId: "kit_hall", expectedFlowId: "flow_menu", definition })).toEqual({
      ok: false,
      error: "flow_too_large",
      message: COPY_TOO_LARGE,
    });
    worker.newRefusal = undefined;
    worker.flowFork = false;
    await port.read();
    worker.calls.length = 0;
    expect(await port.newPhoneFlow({ kitId: "kit_hall", expectedFlowId: "flow_menu", definition })).toMatchObject({ ok: false, error: "not_available" });
    expect(worker.calls.some((call) => call.path.endsWith("/flow/new"))).toBe(false);
  });

  it("retries one same-flow conflict and shows no conflict when the retry succeeds", async () => {
    const worker = new FakeWorker();
    worker.flowFork = true;
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    await port.read();
    worker.calls.length = 0;
    worker.newSameConflictsLeft = 1;
    const created = await port.newPhoneFlow({ kitId: "kit_desk_handset", expectedFlowId: "flow_agent_first_desk", definition });
    expect(created).toMatchObject({ ok: true, revision: 1, kitId: "kit_desk_handset" });
    expect(created.ok ? created.message : "").not.toContain("another flow");
    expect(worker.calls.filter((call) => call.path.endsWith("/flow/new"))).toHaveLength(2);
    expect(worker.calls.filter((call) => call.path.endsWith("/flow/new")).map((call) => call.body)).toEqual([
      { expectedFlowId: "flow_agent_first_desk", definition },
      { expectedFlowId: "flow_agent_first_desk", definition },
    ]);
  });

  it("retries one same-flow conflict and says nothing was minted when it conflicts again", async () => {
    const worker = new FakeWorker();
    worker.flowFork = true;
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    await port.read();
    worker.calls.length = 0;
    worker.newSameConflictsLeft = 2;
    const again = await port.newPhoneFlow({ kitId: "kit_desk_handset", expectedFlowId: "flow_agent_first_desk", definition });
    expect(again).toEqual({ ok: false, error: "mint_failed", message: NEW_FLOW_MINT_FAILED });
    expect(worker.calls.filter((call) => call.path.endsWith("/flow/new"))).toHaveLength(2);
    expect(worker.assignments.get("kit_desk_handset")).toBe("flow_agent_first_desk");
  });

  it("does not retry a conflict whose flow is different", async () => {
    const worker = new FakeWorker();
    worker.flowFork = true;
    worker.assignments.set("kit_hall", "flow_menu");
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    await port.read();
    worker.calls.length = 0;
    worker.newSameConflictsLeft = 5;
    const moved = await port.newPhoneFlow({ kitId: "kit_hall", expectedFlowId: "flow_agent_first_desk", definition });
    expect(moved).toMatchObject({ ok: false, error: "fork_conflict", currentFlowId: "flow_menu", message: "This phone is on another flow now." });
    expect(worker.calls.filter((call) => call.path.endsWith("/flow/new"))).toHaveLength(1);
    worker.assignments.delete("kit_desk_handset");
    worker.calls.length = 0;
    const none = await port.newPhoneFlow({ kitId: "kit_desk_handset", expectedFlowId: "flow_agent_first_desk", definition });
    expect(none).toMatchObject({ ok: false, currentFlowId: null, message: "This phone has no flow now. Reload to see the phones." });
    expect(worker.calls.filter((call) => call.path.endsWith("/flow/new"))).toHaveLength(1);
  });

  it("keeps the shown draft head on a peek", async () => {
    const worker = new FakeWorker();
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    expect((await port.saveAgentPrompt({ flowId: "flow_agent_first_desk", baseRevision: 1, stepId: "agent_entry", text: "Shown prompt." })).ok).toBe(true);
    const shown = await port.read();
    expect(shown.ok && shown.snapshot.draftRevisionByFlowId?.["flow_agent_first_desk"]).toBe(2);
    const history = worker.revisions.get("flow_agent_first_desk");
    const latest = history?.at(-1)?.flow;
    if (!history || !latest) throw new Error("draft");
    history.push({
      flow: {
        ...latest,
        revision: 3,
        steps: latest.steps.map((step) => (step.id === "agent_entry" ? { ...step, promptText: "Newer prompt." } : step)),
      },
      applied: false,
    });
    const peeked = await port.read({ keepShownDraft: true });
    expect(peeked.ok && peeked.snapshot.draftRevisionByFlowId?.["flow_agent_first_desk"]).toBe(3);
    const applied = await port.applyFlowDrafts({ flowId: "flow_agent_first_desk", baseRevision: 1 });
    expect(applied).toMatchObject({
      ok: false,
      error: "conflict",
      message: "The drafts on the Worker changed after this page loaded them. Nothing was applied, overwritten, or merged. Reload, review the drafts, and apply again.",
    });
  });

  it("puts the current draft on the live snapshot", async () => {
    const worker = new FakeWorker();
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    expect((await port.saveAgentPrompt({ flowId: "flow_agent_first_desk", baseRevision: 1, stepId: "agent_entry", text: "CURRENT-DRAFT-PROMPT" })).ok).toBe(true);
    const read = await port.read();
    if (!read.ok) throw new Error("read");
    expect(JSON.stringify(read.snapshot.currentDraftByFlowId?.["flow_agent_first_desk"])).toContain("CURRENT-DRAFT-PROMPT");
  });

  it("maps a live fork 404 to the phone-gone copy", async () => {
    const worker = new FakeWorker();
    worker.flowFork = true;
    worker.assignments.set("kit_hall", "flow_agent_first_desk");
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    await port.read();
    const gone = await port.forkFlow({ kitId: "kit_missing", sourceFlowId: "flow_agent_first_desk", baseRevision: 1, definition });
    expect(gone).toEqual({ ok: false, error: "not_found", message: "That phone is gone. Reload to see the phones." });
  });

  it("names a long prompt on an unused live starter", async () => {
    const worker = new FakeWorker();
    worker.assignments.delete("kit_desk_handset");
    const history = worker.revisions.get("flow_agent_first_desk");
    const applied = history?.[0]?.flow;
    if (!history || !applied) throw new Error("fixture");
    history[0] = { flow: { ...applied, steps: [{ ...AGENT, label: "Front desk", promptText: "a".repeat(30_001) }] }, applied: true };
    worker.kitPromptSteps = ["agent_entry"];
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    await port.read();
    const created = await port.createKit({ displayName: "Porch", groupId: "group_front_room", flowId: "flow_agent_first_desk", adultsOnly: false });
    expect(created.ok ? "" : created.message).toContain("The prompt in Front desk is too long.");
    expect(created.ok ? "" : created.message).toContain("Choose another flow.");
    expect(created.ok ? "" : created.message).not.toContain("character that isn't allowed");
    expect(created.ok ? "" : created.message).toContain("No phone was added.");
  });

  it("names an empty prompt on an unused live copy", async () => {
    const worker = new FakeWorker();
    worker.flowFork = true;
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetch });
    await port.read();
    worker.newRefusal = "step";
    const empty = {
      ...definition,
      flowId: "flow_unused",
      steps: [{ ...AGENT, label: "Front desk", promptText: "   " }],
    };
    const refused = await port.newPhoneFlow({ kitId: "kit_desk_handset", expectedFlowId: "flow_agent_first_desk", definition: empty });
    expect(refused.ok ? "" : refused.message).toContain("The prompt in Front desk is empty.");
    expect(refused.ok ? "" : refused.message).toContain("Choose another flow.");
    expect(refused.ok ? "" : refused.message).not.toContain("character that isn't allowed");
    expect(promptProblem(`${"\u3164"}${"a".repeat(30_000)}`)).toBe("character");
    expect(promptProblem("a".repeat(30_001))).toBe("too_long");
  });
});

describe("live session calls", () => {
  it("maps the session probe and sign-in replies", async () => {
    const worker = new FakeWorker();
    expect(await checkSession(worker.fetch)).toBe("signed_in");
    worker.signedIn = false;
    expect(await checkSession(worker.fetch)).toBe("signed_out");
    expect(await checkSession(async () => Promise.reject(new Error("down")))).toBe("unreachable");
    expect(await signIn("operator", "x", async () => new Response("{}", { status: 200 }))).toEqual({ ok: true });
    const throttled = await signIn("operator", "x", async () => new Response("{}", { status: 429, headers: { "retry-after": "4" } }));
    expect(throttled).toMatchObject({ ok: false });
    expect(!throttled.ok && throttled.message).toContain("4 seconds");
    expect(await signIn("operator", "x", async () => new Response("{}", { status: 401 }))).toMatchObject({ ok: false });
  });
});
