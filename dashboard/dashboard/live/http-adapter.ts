import { initialKitState, type FlowStep } from "../../shared/contracts/index";
import { agentStepLanguage } from "../../shared/contracts/flow";
import { stepAgent } from "../../shared/contracts/ai-voices";
import { GROUP_LIMITS, RING_SECONDS } from "../../shared/contracts/group";
import { EXPORT_LIMITS } from "../../shared/contracts/capture";
import type { IntegrationState } from "../../shared/contracts/integrations";
import { agentStepLabel, COPY_TOO_LARGE, DELETE_NOT_AVAILABLE, flowInUseMessage, FORK_TOO_LARGE, FORK_UNAVAILABLE, forkConflictMessage, forkSuccessToast, forkValidationMessage, NEW_FLOW_MINT_FAILED, NEW_FLOW_REFUSED, NOT_SHARED_MESSAGE, PHONE_GONE, PHONE_HAS_NO_FLOW, PHONE_ON_ANOTHER, promptStepMessage, SHARED_FORK_TOO_LARGE, STARTER_TOO_LARGE, UNREADABLE_DRAFT } from "../src/port/flow-share";
import { flowForkBody, flowForkPath, newPhoneFlowBody, newPhoneFlowPath } from "./flow-fork";
import { chatsAvailableFromCapture } from "../src/port/chats";
import {
  applyBlockers,
  dropUnchanged,
  emergencyDialSteps,
  sameDraftKey,
  sameSkeleton,
  validateStepDraft,
  withLanguage,
  withVoice,
} from "../src/port/flow-draft";
import { kitHost, kitSetupCode, type KitHostSource } from "../src/port/kit-setup-code";
import { OPERATOR_RULES } from "../src/port/types";
import { declaredPairsFromCapability } from "../src/port/models";
import { withAgentPrompt, withFlowTexts } from "../src/port/flow-texts";
import type {
  ApplyDraftsRequest,
  ApplyDraftsResult,
  AssignFlowResult,
  CompanionApi,
  CompanionDevice,
  PersonalAgentRow,
  PersonalAgentsResult,
  DashboardPort,
  DashboardSnapshot,
  DiscardDraftResult,
  DraftKey,
  FlowAnnotations,
  FlowRevision,
  HangupResult,
  KitFlowAssignment,
  KitMachineState,
  KitRow,
  KitSetupCodeOptions,
  KitSetupCodeResult,
  PromptDocument,
  ReadResult,
  AiOptInResult,
  AudienceResult,
  RoomFilterResult,
  RenameKitResult,
  CallDownloadResult,
  CallDetail,
  CallDetailResult,
  CallListResult,
  CallWaveformResult,
  CallLogEntry,
  CallLogResult,
  CallSummary,
  AddOperatorResult,
  OperatorAccount,
  OperatorListResult,
  IntegrationChangeResult,
  AlarmChange,
  AlarmInput,
  AlarmListResult,
  FirmwareBuild,
  FirmwareChange,
  FirmwareUpdateResult,
  FirmwareListResult,
  AlarmRow,
  TimeZoneChange,
  FlowTextsInput,
  FlowTextsResult,
  RenameFlowInput,
  RenameFlowResult,
  IntegrationListResult,
  IntegrationStatus,
  RemoveOperatorResult,
  CaptureRequest,
  CaptureResult,
  CreateGroupResult,
  CreateKitResult,
  DeleteFlowResult,
  ForkFlowInput,
  ForkFlowResult,
  KitErrorCode,
  KitLink,
  NewKit,
  NewPhoneFlowInput,
  NewPhoneFlowResult,
  DeleteGroupResult,
  GroupFailure,
  CancelGroupRingResult,
  GroupRingResult,
  GroupRow,
  GroupUpdate,
  MoveKitResult,
  RingResult,
  UpdateGroupResult,
  SaveAgentPromptInput,
  SaveAgentPromptResult,
  SaveStepDraftResult,
  StepDraft,
  TestCallEvent,
  TestCallHandle,
  TestCallStart,
} from "../src/port/types";
import { startBrowserTestCall } from "./test-call";

/**
 * Worker-connected adapter for the `live/` entry. It talks to the Worker's operator API (contract v0.2 revision 7)
 * on the page's own origin; the dev server proxies `/v0` to the local Worker. The session is the Worker's HttpOnly
 * cookie, so this module never sees a credential. It keeps no browser storage.
 *
 * Draft model. The Worker stores a draft as one unapplied flow revision. The dashboard edits per-step drafts on the
 * applied revision. This adapter maps between the two: a read diffs the newest unapplied revision against the applied
 * one to list step drafts; Save and Discard write a new unapplied revision holding every current step draft; Apply
 * publishes that revision. Step labels are the optional `label` on a flow step.
 */

export const LIVE_BANNER =
  "Local Worker. This dashboard is connected to the Worker running on this machine. Nothing here is deployed, and no kit hardware is attached unless a kit link is running.";

/** Shown when the page is served by a deployed Worker instead of the local dev server. It claims nothing about kits. */
export const DEPLOYED_BANNER =
  "Connected to this Worker. Changes here are saved on it. A kit shows as connected only while its device link is up.";

type Json = Record<string, unknown>;
type WorkerStep = FlowStep & { label?: string; promptText?: string };
type WorkerFlow = Omit<FlowRevision, "steps"> & { steps: WorkerStep[] };

export interface WorkerDashboardBody {
  contractVersion: string;
  contractRevision: number;
  groups: { groupId: string; displayName: string; ringPolicy: string; kitCount: number; ringSeconds?: number; version?: number }[];
  /** True once the Worker has the group create, edit, delete, and move routes. Absent on an older Worker. */
  groupEditing?: boolean;
  /** True once the Worker has the whole-group ring route. Absent on an older Worker. */
  groupRing?: boolean;
  /** True once the Worker has `POST /v0/kits`. Absent on an older Worker. */
  kitCreation?: boolean;
  /** True once the Worker has `POST /v0/kits/:kitId/name`. Absent on an older Worker. */
  kitRename?: boolean;
  /** True once the Worker has the firmware routes and migration 0019. Absent on an older Worker. */
  firmwareBuilds?: boolean;
  firmwareLatest?: unknown;
  /** True once the Worker has `GET /v0/operators`, `POST /v0/operators`, and `POST /v0/operators/:username/delete`. */
  operatorAdmin?: boolean;
  /** True once the Worker has the agent-prompt draft route. Absent on an older Worker. */
  promptEditing?: boolean;
  /** True once the Worker has `POST /v0/kits/:kitId/flow/fork`. Absent on an older Worker. */
  flowFork?: boolean;
  kits: {
    kitId: string;
    displayName: string;
    groupId: string;
    audience?: string;
    deviceCredential?: boolean;
    /** Absent on a Worker without firmware reporting; null on one whose database lacks migration 0018. */
    firmware?: { version?: string | null; reportedAt?: string | null; updateAvailable?: boolean; takesUpdates?: boolean; update?: unknown } | null;
    /** Absent on a Worker without the background noise filter setting (or without migration 0021). */
    roomFilter?: { strength?: unknown; set?: unknown; takesSetting?: unknown };
    publicAi?: { configured?: boolean; optedIn?: boolean };
    capture?: { enabled?: boolean; storesCalls?: boolean };
    assignment: { flowId: string; revision: number; entryStepId: string | null; entryType: string | null } | null;
    presence: Json;
  }[];
  flows: { flowId: string; applied: WorkerFlow; draft: WorkerFlow | null }[];
  prompts: { promptId: string; text: string }[];
  readiness: Json;
}

interface FlowRecord {
  applied: FlowRevision;
  annotations: FlowAnnotations;
  /** Newest unapplied Worker revision above the applied one, or null. */
  draftRevision: number | null;
  /** True when that unapplied revision differs in ways the per-step draft model cannot show. */
  draftUnreadable: boolean;
  drafts: StepDraft[];
}

export interface SessionEvents {
  /** Called when any request answers 401, so the entry can show the sign-in form again. */
  onSignedOut?: () => void;
}

const SIGNED_OUT = "The operator session ended. Sign in again. Nothing was changed.";
const UNREACHABLE = "The Worker did not answer. Check that it is running on this machine. Nothing was changed.";

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripLabels(flow: WorkerFlow): FlowRevision {
  return {
    schemaVersion: flow.schemaVersion,
    flowId: flow.flowId,
    name: flow.name,
    revision: flow.revision,
    entryStepId: flow.entryStepId,
    steps: flow.steps.map((step) => {
      const { label: _label, ...rest } = step;
      return rest as FlowStep;
    }),
  };
}

function labelsOf(flow: WorkerFlow): FlowAnnotations {
  const steps: FlowAnnotations["steps"] = {};
  for (const step of flow.steps) {
    if (typeof step.label === "string" && step.label.length > 0) steps[step.id] = { label: step.label };
  }
  return { flowId: flow.flowId, revision: flow.revision, steps };
}

function branchOf(step: FlowStep): { cases: { equals: string; nextStepId: string }[]; defaultStepId: string | null } | null {
  if (step.type !== "branch") return null;
  return { cases: step.cases.map((item) => ({ equals: item.equals, nextStepId: item.nextStepId })), defaultStepId: step.defaultStepId };
}

/** Per-step drafts that turn `applied` into `draft`, or null when the two differ in something v1 drafts cannot hold. */
function withoutPromptText(flow: WorkerFlow): WorkerFlow {
  return {
    ...flow,
    steps: flow.steps.map((step) => {
      if (!("promptText" in step)) return step;
      const { promptText: _promptText, ...rest } = step;
      return rest;
    }),
  };
}

export function stepDraftsBetween(applied: WorkerFlow, draft: WorkerFlow): StepDraft[] | null {
  const base = stripLabels(withoutPromptText(applied));
  const next = stripLabels(withoutPromptText(draft));
  // sameSkeleton does not compare these two, and a per-step draft cannot hold a change to either.
  if (applied.name !== draft.name || applied.schemaVersion !== draft.schemaVersion) return null;
  if (!sameSkeleton(base, { ...next, revision: base.revision })) return null;
  const drafts: StepDraft[] = [];
  applied.steps.forEach((step, index) => {
    const other = draft.steps[index];
    if (!other) return;
    const changes: StepDraft["changes"] = {};
    const before = step.label ?? null;
    const after = other.label ?? null;
    if (before !== after) changes.label = after;
    const baseBranch = branchOf(step);
    const nextBranch = branchOf(other);
    if (baseBranch && nextBranch && JSON.stringify(baseBranch) !== JSON.stringify(nextBranch)) changes.branch = nextBranch;
    if (step.type === "agent" && other.type === "agent" && agentStepLanguage(step) !== agentStepLanguage(other)) {
      changes.language = agentStepLanguage(other);
    }
    if (step.type === "agent" && other.type === "agent" && stepAgent(step) !== stepAgent(other)) {
      changes.provider = stepAgent(other) === "gemini" ? null : stepAgent(other);
    }
    if (step.type === "agent" && other.type === "agent" && (step.voice ?? null) !== (other.voice ?? null)) {
      changes.voice = other.voice ?? null;
    }
    if (step.type === "agent" && other.type === "agent" && JSON.stringify(step.companionActions ?? []) !== JSON.stringify(other.companionActions ?? [])) {
      changes.companionActions = other.companionActions ?? null;
    }
    const beforePrompt = typeof step.promptText === "string" ? step.promptText : undefined;
    const afterPrompt = typeof other.promptText === "string" ? other.promptText : undefined;
    if (afterPrompt !== undefined && beforePrompt !== afterPrompt) changes.promptText = afterPrompt;
    else if (beforePrompt !== undefined && afterPrompt === undefined) changes.promptText = null;
    if (Object.keys(changes).length > 0) {
      drafts.push({ flowId: applied.flowId, baseRevision: applied.revision, stepId: step.id, changes });
    }
  });
  return drafts;
}

/** The Worker flow body for `applied` with every step draft laid over it. Ids, order, and types never change. */
export function composeDefinition(record: FlowRecord, drafts: StepDraft[]): WorkerFlow {
  const flow = record.applied;
  return {
    schemaVersion: flow.schemaVersion,
    flowId: flow.flowId,
    name: flow.name,
    revision: flow.revision,
    entryStepId: flow.entryStepId,
    steps: flow.steps.map((step) => {
      const draft = drafts.find((item) => item.stepId === step.id);
      const branch = draft?.changes.branch;
      const shaped: FlowStep =
        step.type === "branch" && branch
          ? { ...step, cases: branch.cases.map((item) => ({ ...item })), defaultStepId: branch.defaultStepId }
          : step;
      const baseLabel = record.annotations.steps[step.id]?.label;
      const label = draft && draft.changes.label !== undefined ? draft.changes.label : (baseLabel ?? null);
      const spoken = withVoice(withLanguage(shaped, draft?.changes.language), draft?.changes.voice, draft?.changes.provider, draft?.changes.companionActions);
      const body: WorkerStep = label === null ? { ...spoken } : { ...spoken, label };
      if (step.type === "agent" && draft?.changes.promptText === null) {
        const { promptText: _omit, ...rest } = body;
        return rest;
      }
      if (step.type === "agent" && typeof draft?.changes.promptText === "string") body.promptText = draft.changes.promptText;
      return body;
    }),
  };
}

function machineOf(presence: Json): KitMachineState {
  const base = initialKitState();
  if (presence.presence !== "fresh" && presence.presence !== "stale" && presence.presence !== "never_observed") return base;
  const session = isRecord(presence.session) ? (presence.session as unknown as KitMachineState["session"]) : null;
  const ring = presence.ring === "offered" || presence.ring === "acknowledged";
  return {
    ...base,
    status: base.status,
    presence: presence.presence,
    generation: typeof presence.generation === "number" ? presence.generation : 0,
    lastClosedGeneration: typeof presence.lastClosedGeneration === "number" ? presence.lastClosedGeneration : 0,
    session,
    // The Worker reports a ring it has sent on the kit socket as "offered"; no kit acknowledges a ring in revision 7.
    // The kit card labels this "Ring offered", because nothing here proves a ringer sounded.
    ring: ring ? { ringId: "ring_sent_by_worker", acknowledged: true } : null,
    ignoredLateProviderFrames: typeof presence.ignoredLateProviderFrames === "number" ? presence.ignoredLateProviderFrames : 0,
  };
}

export function recordsFromWorker(body: WorkerDashboardBody): Map<string, FlowRecord> {
  const records = new Map<string, FlowRecord>();
  for (const flow of body.flows) {
    const drafts = flow.draft ? stepDraftsBetween(flow.applied, flow.draft) : [];
    records.set(flow.flowId, {
      applied: stripLabels(flow.applied),
      annotations: labelsOf(flow.applied),
      draftRevision: flow.draft ? flow.draft.revision : null,
      draftUnreadable: drafts === null,
      drafts: drafts ?? [],
    });
  }
  return records;
}

export function snapshotFromWorker(
  body: WorkerDashboardBody,
  records: Map<string, FlowRecord>,
  banner: string = LIVE_BANNER,
): DashboardSnapshot {
  const readiness = body.readiness as unknown as DashboardSnapshot["readiness"];
  const capability = readiness.capability;
  const groupNames = new Map(body.groups.map((group) => [group.groupId, group]));
  const kits: KitRow[] = [];
  for (const kit of body.kits) {
    const record = kit.assignment ? records.get(kit.assignment.flowId) : undefined;
    const entry = record?.applied.steps.find((step) => step.id === record.applied.entryStepId);
    const assigned = Boolean(kit.assignment && record && entry);
    const group = groupNames.get(kit.groupId);
    kits.push({
      kitId: kit.kitId,
      displayName: kit.displayName,
      groupId: kit.groupId,
      groupDisplayName: group?.displayName ?? kit.groupId,
      ringPolicy: group?.ringPolicy ?? "unknown",
      flowId: assigned && record ? record.applied.flowId : "",
      revision: assigned && record ? record.applied.revision : 0,
      entryStepId: assigned && entry ? entry.id : "",
      entryType: assigned && entry ? entry.type : "hangup",
      menuOrGreetingBeforeAgent: assigned && entry ? entry.type !== "agent" : true,
      ai: {
        optedIn: kit.publicAi?.optedIn === true,
        configured: kit.publicAi?.configured === true,
      },
      // An older Worker reports no capture block, so the card shows no recording switch at all.
      ...(kit.capture
        ? {
            capture: {
              enabled: kit.capture.enabled === true,
              storesCalls: kit.capture.storesCalls === true,
            },
          }
        : {}),
      // A Worker that reports no audience gets no "Only adults" control on the card.
      ...(typeof kit.audience === "string" ? { adultsOnly: kit.audience === "adult" } : {}),
      link: linkOf(kit.presence),
      deviceCredential: kit.deviceCredential === true,
      // A Worker that cannot report firmware gets no firmware line on the card.
      ...(kit.firmware
        ? {
            firmware: {
              version: typeof kit.firmware.version === "string" ? kit.firmware.version : null,
              reportedAt: typeof kit.firmware.reportedAt === "string" ? kit.firmware.reportedAt : null,
              ...(typeof kit.firmware.updateAvailable === "boolean" ? { updateAvailable: kit.firmware.updateAvailable } : {}),
              ...(typeof kit.firmware.takesUpdates === "boolean" ? { takesUpdates: kit.firmware.takesUpdates } : {}),
              ...(kit.firmware.update !== undefined ? { update: firmwareUpdateOf(kit.firmware.update) } : {}),
            },
          }
        : {}),
      // A Worker without the setting gets no background noise control on the card.
      ...(kit.roomFilter && isStrength(kit.roomFilter.strength)
        ? {
            roomFilter: {
              strength: kit.roomFilter.strength,
              set: kit.roomFilter.set === true,
              takesSetting: kit.roomFilter.takesSetting === true,
            },
          }
        : {}),
    });
  }
  const notes: string[] = [];
  const unreadable = [...records.values()].filter((record) => record.draftUnreadable).map((record) => record.applied.flowId);
  if (unreadable.length > 0) {
    notes.push(`An unapplied Worker revision of ${unreadable.join(", ")} changes more than a label, branch target, or agent prompt, so it is not shown as a draft. Saving a draft here replaces it.`);
  }
  const prompts: PromptDocument[] = body.prompts.map((prompt) => ({
    promptId: prompt.promptId,
    text: prompt.text,
    authority: "inert_data_not_operator_authorization",
    sourcePath: null,
  }));
  const proposals = { status: "proposal_unresolved", cementedInRuntime: false } as unknown as DashboardSnapshot["proposals"]["saveApply"];
  return {
    mode: "local_worker",
    banner: [banner, ...notes].join(" "),
    persistence: "worker_draft",
    ringAvailable: true,
    // The Worker says what it can do. Columns alone (ringSeconds, version) do not mean the routes exist.
    groupsEditable: body.groupEditing === true,
    groupRingAvailable: body.groupRing === true,
    kitCreation: body.kitCreation === true,
    kitRename: body.kitRename === true,
    firmwareBuilds: body.firmwareBuilds === true,
    ...(body.firmwareBuilds === true ? { firmwareLatest: firmwareBuildOf(body.firmwareLatest) } : {}),
    operatorAdmin: body.operatorAdmin === true,
    promptEditing: body.promptEditing === true,
    flowFork: body.flowFork === true,
    appliedToKit: false,
    chatsAvailable: chatsAvailableFromCapture({
      recordingImplemented: readiness.recording.implemented,
      transcriptsImplemented: readiness.transcripts.implemented,
    }),
    kits,
    groups: body.groups.map(groupRowOf),
    flows: [...records.values()].map((record) => structuredClone(record.applied)),
    prompts,
    stepAnnotations: [...records.values()].map((record) => structuredClone(record.annotations)),
    stepDrafts: [...records.values()].flatMap((record) => structuredClone(record.drafts)),
    unreadableDraftFlowIds: unreadable,
    draftRevisionByFlowId: Object.fromEntries(
      [...records.values()].flatMap((record) => (record.draftRevision === null ? [] : [[record.applied.flowId, record.draftRevision]])),
    ),
    currentDraftByFlowId: Object.fromEntries(
      body.flows.flatMap((flow) => (flow.draft ? [[flow.flowId, structuredClone(flow.draft) as FlowRevision]] : [])),
    ),
    capability,
    readiness,
    declaredPairs: declaredPairsFromCapability(capability),
    presenceByKitId: Object.fromEntries(body.kits.map((kit) => [kit.kitId, machineOf(kit.presence)])),
    proposals: { saveApply: proposals, copyVsSharedRevision: proposals, ringCandidateRetry: proposals, ringAnswer: proposals },
  };
}

type Reply = { status: number; body: Json } | { status: 0; body: Json };

/**
 * Whether a kit has ever connected, from the Worker's presence. The Worker moves it from `never_observed` to `fresh`
 * to `stale` and never back, and stores it. Anything else, such as `{ status: "unknown" }` from a kit object that did
 * not answer, is `unknown`, which the card treats as set up.
 */
function linkOf(presence: Json): KitLink {
  if (presence.presence === "never_observed") return "never_linked";
  if (presence.presence === "fresh" || presence.presence === "stale") return "linked";
  return "unknown";
}

function stringIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item !== "") : [];
}

const KIT_REFUSALS: Partial<Record<string, { error: KitErrorCode; text: string }>> = {
  invalid_kit_name: { error: "invalid_kit_name", text: `A phone name needs 1 to ${GROUP_LIMITS.nameMaxChars} characters, with no hidden or control characters.` },
  kit_name_taken: { error: "kit_name_taken", text: "Another phone already has that name." },
  emergency_name_refused: {
    error: "emergency_name_refused",
    text: "A phone cannot be named after an emergency service or number. This phone can't call 911 or any emergency number.",
  },
  group_full: { error: "group_full", text: "That group already has as many phones as it can hold. Choose another group." },
  kit_limit: { error: "kit_limit", text: "This Worker already has as many phones as it allows." },
  conflict: { error: "conflict", text: "Something changed on the Worker while the phone was being added. Try again." },
};

function groupRowOf(group: WorkerDashboardBody["groups"][number]): GroupRow {
  return {
    groupId: group.groupId,
    displayName: group.displayName,
    ringPolicy: group.ringPolicy,
    kitCount: group.kitCount,
    ...(typeof group.ringSeconds === "number" ? { ringSeconds: group.ringSeconds } : {}),
    ...(typeof group.version === "number" ? { version: group.version } : {}),
  };
}

/** A group in a Worker reply, or null when the reply does not carry one in the expected shape. */
function groupInReply(body: Json): GroupRow | null {
  const group = body.group;
  if (
    !isRecord(group) ||
    typeof group.groupId !== "string" ||
    typeof group.displayName !== "string" ||
    typeof group.ringPolicy !== "string" ||
    typeof group.kitCount !== "number"
  ) {
    return null;
  }
  return groupRowOf(group as unknown as WorkerDashboardBody["groups"][number]);
}

/** The Worker's group refusal codes, in plain words. Each sentence ends by saying nothing changed. */
const GROUP_REFUSALS: Partial<Record<GroupFailure["error"], string>> = {
  invalid_group_name: `A group name needs 1 to ${GROUP_LIMITS.nameMaxChars} characters, with no hidden or control characters.`,
  group_name_taken: "Another group already has that name.",
  emergency_name_refused: "A group cannot be named after an emergency service or number, because a group can never reach one.",
  group_limit: "There are already as many groups as the Worker allows.",
  ring_seconds_out_of_range: `Ring time must be a whole number of seconds from ${RING_SECONDS.min} to ${RING_SECONDS.max}.`,
  version_conflict: "This group changed since it was opened. Reload to see it as it is now.",
  group_not_empty: "This group still has phones. Move them to another group first.",
  last_group: "This is the only group, and every phone needs one.",
};

export class WorkerHttpAdapter implements DashboardPort {
  private records = new Map<string, FlowRecord>();
  private kitFlows = new Map<string, string>();
  private machines = new Map<string, KitMachineState>();
  /** Names from the last read, for messages only. Never used to decide anything. */
  private groupNames = new Map<string, string>();
  /** Phone count of each group in the last read, so an empty ring reply can say whether the group had phones. */
  private groupKitCounts = new Map<string, number>();
  private kitNames = new Map<string, string>();
  /** The draft revision of each flow in the last snapshot handed to the UI: what the operator has on screen. */
  private shownDraftRevision = new Map<string, number | null>();
  /** From the last dashboard read. Absent or false means fork is not called. */
  private flowFork = false;
  private readonly fetchImpl: typeof fetch;

  /**
   * `kitHostSource` is the address a kit is given for this Worker. It defaults to the page's own, since the Worker
   * that serves this page is the one the kit connects to.
   */
  constructor(private readonly options: SessionEvents & { fetchImpl?: typeof fetch; banner?: string; kitHostSource?: KitHostSource } = {}) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  private async call(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<Reply> {
    try {
      const response = await this.fetchImpl(path, {
        method,
        credentials: "same-origin",
        redirect: "error",
        headers:
          method === "GET"
            ? {}
            : method === "POST"
              ? { "content-type": "application/json", "x-yy-request": "1" }
              : { "x-yy-request": "1" },
        ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
      });
      let parsed: unknown = null;
      try {
        parsed = await response.json();
      } catch {
        parsed = null;
      }
      if (response.status === 401) this.options.onSignedOut?.();
      return { status: response.status, body: isRecord(parsed) ? parsed : {} };
    } catch {
      return { status: 0, body: {} };
    }
  }

  private failureText(reply: Reply): string {
    if (reply.status === 0) return UNREACHABLE;
    if (reply.status === 401) return SIGNED_OUT;
    const code = typeof reply.body.error === "string" ? reply.body.error : "no error code";
    return `The Worker refused the request (${reply.status}, ${code}). Nothing was changed.`;
  }

  private async refresh(): Promise<{ ok: true; body: WorkerDashboardBody } | { ok: false; reply: Reply }> {
    const reply = await this.call("GET", "/v0/dashboard");
    if (reply.status !== 200) return { ok: false, reply };
    const body = reply.body as unknown as WorkerDashboardBody;
    if (!Array.isArray(body.kits) || !Array.isArray(body.flows) || !Array.isArray(body.groups) || !Array.isArray(body.prompts) || !isRecord(body.readiness)) {
      return { ok: false, reply: { status: 200, body: { error: "unexpected_dashboard_shape" } } };
    }
    this.records = recordsFromWorker(body);
    this.kitFlows = new Map(body.kits.filter((kit) => kit.assignment).map((kit) => [kit.kitId, kit.assignment?.flowId ?? ""]));
    this.machines = new Map(body.kits.map((kit) => [kit.kitId, machineOf(kit.presence)]));
    this.groupNames = new Map(body.groups.map((group) => [group.groupId, group.displayName]));
    this.groupKitCounts = new Map(body.groups.map((group) => [group.groupId, group.kitCount]));
    this.kitNames = new Map(body.kits.map((kit) => [kit.kitId, kit.displayName]));
    this.flowFork = body.flowFork === true;
    return { ok: true, body };
  }

  async read(options?: { keepShownDraft?: boolean }): Promise<ReadResult> {
    const fresh = await this.refresh();
    if (!fresh.ok) {
      const message =
        fresh.reply.status === 401
          ? "The operator session ended. Sign in again. No kit assignment is shown."
          : fresh.reply.status === 0
            ? "The Worker did not answer. Check that it is running on this machine. No kit assignment is shown."
            : `The Worker refused the dashboard read (${fresh.reply.status}). No kit assignment is shown.`;
      return { ok: false, error: "adapter_failed", message };
    }
    try {
      const snapshot = snapshotFromWorker(fresh.body, this.records, this.options.banner);
      if (!options?.keepShownDraft) {
        this.shownDraftRevision = new Map([...this.records].map(([flowId, record]) => [flowId, record.draftRevision]));
      }
      return { ok: true, snapshot };
    } catch {
      return { ok: false, error: "adapter_failed", message: "The Worker's dashboard read could not be shown. No kit assignment is shown." };
    }
  }

  async ring(kitId: string): Promise<RingResult> {
    const reply = await this.call("POST", `/v0/kits/${kitId}/ring`, {});
    if (reply.status !== 200) {
      return { ok: false, error: "ring_unavailable", statusUnchanged: true, message: `Ring was not sent. ${this.failureText(reply)}` };
    }
    if (reply.body.outcome === "ringing" && typeof reply.body.kitId === "string") {
      return {
        ok: true,
        outcome: "ringing",
        kitId: reply.body.kitId,
        retry: false,
        message: `The Worker sent a ring to ${reply.body.kitId}. It stops after 30 seconds if nobody answers. Nothing retries.`,
      };
    }
    return {
      ok: true,
      outcome: "no_answer",
      kitId: null,
      retry: false,
      message: "No kit in this group is connected and idle, so nothing rang. Nothing retries.",
    };
  }

  /**
   * A group refusal from the Worker as a port failure. `missing` is what the Worker's `not_found` means on this
   * route, or null where it cannot mean a group or phone is gone (create). It is read as "gone" only when the
   * Worker's reply names the same thing in its own `missing` field: a Worker without the route answers a catch-all
   * 404 `not_found` with no `missing`, and that is not read as "gone". A code the dashboard does not know is reported as `adapter_failed`
   * with the Worker's own code in the message. A success status in a shape not understood is `result_unknown`.
   */
  private groupFailure(reply: Reply, missing: "unknown_group" | "unknown_kit" | null, nothing: string): GroupFailure {
    const code = typeof reply.body.error === "string" ? reply.body.error : "";
    if (reply.status >= 200 && reply.status < 300) {
      return {
        ok: false,
        error: "result_unknown",
        message: "The Worker answered, but not in a form this dashboard reads, so it is not known whether the change was made. Reload to see the groups as they are now.",
      };
    }
    const named = reply.body.missing === "group" ? "unknown_group" : reply.body.missing === "kit" ? "unknown_kit" : null;
    if (missing !== null && code === "not_found" && named === missing) {
      const what = missing === "unknown_kit" ? "That phone is" : "That group is";
      return { ok: false, error: missing, message: `${what} not on the Worker any more. ${nothing}` };
    }
    const known = GROUP_REFUSALS[code as GroupFailure["error"]];
    if (known !== undefined) {
      return {
        ok: false,
        error: code as GroupFailure["error"],
        message: `${known} ${nothing}`,
        ...(code === "version_conflict" && typeof reply.body.currentVersion === "number" ? { currentVersion: reply.body.currentVersion } : {}),
      };
    }
    return { ok: false, error: "adapter_failed", message: `${this.failureText(reply)}`.replace(" Nothing was changed.", ` ${nothing}`) };
  }

  private groupName(groupId: string): string {
    return this.groupNames.get(groupId) ?? groupId;
  }

  private kitName(kitId: string): string {
    return this.kitNames.get(kitId) ?? kitId;
  }

  /** `POST /v0/groups`. The Worker makes the id; the dashboard never derives one from the name. */
  async createGroup(displayName: string): Promise<CreateGroupResult> {
    const nothing = "No group was created.";
    const reply = await this.call("POST", "/v0/groups", { displayName });
    const group = reply.status === 201 || reply.status === 200 ? groupInReply(reply.body) : null;
    if (!group) return this.groupFailure(reply, null, nothing);
    this.groupNames.set(group.groupId, group.displayName);
    this.groupKitCounts.set(group.groupId, group.kitCount);
    return { ok: true, group, message: `Created ${group.displayName}. It has no phones yet, so it rings nothing.` };
  }

  /** `POST /v0/kits`. The Worker makes the id; the dashboard never derives one from the name. */
  async createKit(input: NewKit): Promise<CreateKitResult> {
    const nothing = "No phone was added.";
    const reply = await this.call("POST", "/v0/kits", {
      displayName: input.displayName,
      groupId: input.groupId,
      flowId: input.flowId,
      adultsOnly: input.adultsOnly,
    });
    const kit = isRecord(reply.body.kit) ? reply.body.kit : null;
    if (reply.status === 201 && kit && typeof kit.kitId === "string" && typeof kit.displayName === "string") {
      this.kitNames.set(kit.kitId, kit.displayName);
      return { ok: true, kit: { kitId: kit.kitId, displayName: kit.displayName }, message: `Added ${kit.displayName}.` };
    }
    if (reply.status >= 200 && reply.status < 300) {
      return {
        ok: false,
        error: "result_unknown",
        message: "The Worker answered, but not in a form this dashboard reads, so it is not known whether the phone was added. Reload to see the phones as they are now.",
      };
    }
    if (reply.status === 401) return { ok: false, error: "signed_out", message: SIGNED_OUT.replace("Nothing was changed.", nothing) };
    const code = typeof reply.body.error === "string" ? reply.body.error : "";
    if (code === "not_found" && reply.body.missing === "group") {
      return { ok: false, error: "unknown_group", message: `That group is not on the Worker any more. Reload and choose another. ${nothing}` };
    }
    if (code === "not_found" && reply.body.missing === "flow") {
      return { ok: false, error: "unknown_flow", message: `That flow is not published on the Worker any more. Reload and choose another. ${nothing}` };
    }
    if (reply.status === 400 && code === "invalid_message" && Array.isArray(reply.body.flowErrors)) {
      const codes = reply.body.flowErrors.filter((item): item is string => typeof item === "string");
      const stepIds = codes.includes("invalid_prompt_text") ? stringIds(reply.body.stepIds) : [];
      if (stepIds.length > 0) {
        const record = this.records.get(input.flowId);
        const items = stepIds.map((stepId) => {
          const step = record?.applied.steps.find((item) => item.id === stepId);
          return {
            name: record ? agentStepLabel(record.applied, record.annotations, stepId) : stepId,
            text: step && "promptText" in step ? step.promptText : undefined,
          };
        });
        const canOpen = [...this.kitFlows.values()].includes(input.flowId);
        return { ok: false, error: "invalid_message", stepIds, message: `${promptStepMessage(items, canOpen)} ${nothing}` };
      }
      return { ok: false, error: "invalid_message", message: `That starter no longer passes today's checks (${codes.join(", ")}). Choose another. ${nothing}` };
    }
    if (reply.status === 400 && code === "flow_too_large") {
      return { ok: false, error: "flow_too_large", message: STARTER_TOO_LARGE };
    }
    const known = KIT_REFUSALS[code];
    if (known) return { ok: false, error: known.error, message: `${known.text} ${nothing}` };
    if (reply.status === 0 || reply.status >= 500) {
      const what = reply.status === 0 ? "The Worker did not answer." : `The Worker failed (${reply.status}).`;
      return { ok: false, error: "result_unknown", message: `${what} The phone may or may not have been added. Reload to see the phones as they are now.` };
    }
    return { ok: false, error: "adapter_failed", message: this.failureText(reply).replace(" Nothing was changed.", ` ${nothing}`) };
  }

  /** `POST /v0/groups/:groupId`. One Apply for the whole form; the Worker refuses an edit made on an old version. */
  async updateGroup(input: GroupUpdate): Promise<UpdateGroupResult> {
    const nothing = "Nothing changed.";
    const reply = await this.call("POST", `/v0/groups/${encodeURIComponent(input.groupId)}`, {
      baseVersion: input.baseVersion,
      ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
      ...(input.ringSeconds !== undefined ? { ringSeconds: input.ringSeconds } : {}),
    });
    const group = reply.status === 200 ? groupInReply(reply.body) : null;
    if (!group) return this.groupFailure(reply, "unknown_group", nothing);
    this.groupNames.set(group.groupId, group.displayName);
    const unchanged = reply.body.unchanged === true;
    return {
      ok: true,
      group,
      unchanged,
      affects: "next_ring_only",
      message: unchanged ? "Nothing differs from the group as it is. Nothing changed." : `${group.displayName} is updated. It affects the next ring only.`,
    };
  }

  /** `POST /v0/groups/:groupId/delete`. The Worker refuses a group that still has phones, and the last group. */
  async deleteGroup(groupId: string, baseVersion: number): Promise<DeleteGroupResult> {
    const reply = await this.call("POST", `/v0/groups/${encodeURIComponent(groupId)}/delete`, { baseVersion });
    if (reply.status !== 200 || reply.body.deleted !== true) return this.groupFailure(reply, "unknown_group", "Nothing was deleted.");
    const name = this.groupName(groupId);
    this.groupNames.delete(groupId);
    return { ok: true, groupId, message: `Deleted ${name}.` };
  }

  /** `POST /v0/kits/:kitId/group`. Changes which group the phone rings with. Its flow is not sent and not changed. */
  async moveKitToGroup(kitId: string, groupId: string): Promise<MoveKitResult> {
    const reply = await this.call("POST", `/v0/kits/${encodeURIComponent(kitId)}/group`, { groupId });
    if (reply.status !== 200 || reply.body.kitId !== kitId || reply.body.groupId !== groupId) {
      // The Worker says which id it did not find; a not_found that does not say is not read as either.
      const missing = reply.body.missing === "group" ? "unknown_group" : reply.body.missing === "kit" ? "unknown_kit" : null;
      return this.groupFailure(reply, missing, "Nothing was moved.");
    }
    const unchanged = reply.body.unchanged === true;
    return {
      ok: true,
      kitId,
      groupId,
      unchanged,
      affects: "next_ring_only",
      message: unchanged
        ? `${this.kitName(kitId)} is already in ${this.groupName(groupId)}. Nothing changed.`
        : `${this.kitName(kitId)} now rings with ${this.groupName(groupId)}, from the next ring. Its flow did not change.`,
    };
  }

  /**
   * `POST /v0/groups/:groupId/ring`. The Worker offers the ring to every phone in the group; a phone in use or
   * offline is skipped and sent nothing. Nothing retries.
   */
  async ringGroup(groupId: string): Promise<GroupRingResult> {
    const reply = await this.call("POST", `/v0/groups/${encodeURIComponent(groupId)}/ring`, {});
    const rang = Array.isArray(reply.body.rang) ? reply.body.rang.filter((item): item is string => typeof item === "string") : [];
    const understood = reply.body.outcome === "no_answer" || (reply.body.outcome === "ringing" && rang.length > 0);
    if (reply.status === 200 && !understood) {
      return {
        ok: false,
        error: "result_unknown",
        statusUnchanged: false,
        message: "The Worker answered, but not in a form this dashboard reads, so it is not known which phones are ringing. Reload to see them as they are now.",
      };
    }
    if (reply.status !== 200) {
      return { ok: false, error: "ring_unavailable", statusUnchanged: true, message: `Ring was not sent. ${this.failureText(reply)}` };
    }
    const listed = (Array.isArray(reply.body.skipped) ? reply.body.skipped : []).filter(isRecord);
    const skipped = listed.flatMap((item) =>
      typeof item.kitId === "string" && (item.why === "in_use" || item.why === "offline")
        ? [{ kitId: item.kitId, why: item.why as "in_use" | "offline" }]
        : [],
    );
    // A phone skipped for a reason this dashboard does not know is still said, not dropped.
    const otherSkips = listed.filter((item) => !(typeof item.kitId === "string" && (item.why === "in_use" || item.why === "offline")));
    const name = this.groupName(groupId);
    const skippedText = [
      ...skipped.map((item) => `${this.kitName(item.kitId)} is ${item.why === "in_use" ? "in use" : "offline"}.`),
      ...otherSkips.map((item) => `${typeof item.kitId === "string" ? this.kitName(item.kitId) : "A phone"} did not ring.`),
    ].join(" ");
    if (reply.body.outcome !== "ringing") {
      const phones = this.groupKitCounts.get(groupId);
      return {
        ok: true,
        outcome: "no_answer",
        rang: [],
        skipped,
        retry: false,
        message:
          otherSkips.length > 0
            ? `No phone in ${name} rang. ${skippedText} Nothing retries.`
            : skipped.length > 0
            ? `Every phone in ${name} is in use or offline, so nothing rang. ${skippedText} Nothing retries.`
            : phones === 0
              ? `${name} has no phones, so nothing rang. Nothing retries.`
              : `Nothing rang in ${name}, and the Worker did not say why. Reload to see its phones as they are now. Nothing retries.`,
      };
    }
    return {
      ok: true,
      outcome: "ringing",
      rang,
      skipped,
      retry: false,
      message: [`Rang ${listOf(rang.map((kitId) => this.kitName(kitId)))}.`, skippedText, "The first phone picked up answers and the rest stop. Nothing retries."]
        .filter((part) => part.length > 0)
        .join(" "),
    };
  }

  /** `POST /v0/groups/:groupId/ring/cancel`. Stops a ring on the phones in the group. */
  async cancelGroupRing(groupId: string): Promise<CancelGroupRingResult> {
    const reply = await this.call("POST", `/v0/groups/${encodeURIComponent(groupId)}/ring/cancel`, {});
    const cancelled = Array.isArray(reply.body.cancelled)
      ? reply.body.cancelled.filter((item): item is string => typeof item === "string")
      : null;
    if (reply.status === 404) {
      return { ok: false, error: "unknown_group", message: `The cancellation was not sent. ${this.failureText(reply)}` };
    }
    if (reply.status === 0 || reply.status >= 500) {
      return { ok: false, error: "ring_unavailable", message: `The cancellation was not confirmed. ${this.failureText(reply)}` };
    }
    if (reply.status !== 200) {
      return { ok: false, error: "ring_unavailable", message: `The cancellation was not sent. ${this.failureText(reply)}` };
    }
    if (cancelled === null) {
      return { ok: false, error: "ring_unavailable", message: `The cancellation was not confirmed. ${this.failureText(reply)}` };
    }
    const name = this.groupName(groupId);
    return {
      ok: true,
      cancelled,
      message:
        cancelled.length === 0
          ? `No phone in ${name} was ringing. Nothing changed.`
          : `Stopped the ring on ${listOf(cancelled.map((kitId) => this.kitName(kitId)))}.`,
    };
  }

  async setAiOptIn(kitId: string, optedIn: boolean, providerTermsConfirmed = false): Promise<AiOptInResult> {
    const reply = await this.call("POST", `/v0/kits/${kitId}/ai-opt-in`, optedIn ? { optedIn, providerTermsConfirmed } : { optedIn });
    if (reply.status === 200 && reply.body.optedIn === optedIn) {
      return {
        ok: true,
        optedIn,
        message: optedIn
          ? "AI agent calls are on for this kit. The next call that reaches an Agent step uses that step's AI provider on your account."
          : "AI agent calls are off for this kit. Any agent call in progress was ended.",
      };
    }
    if (reply.status === 400 && reply.body.error === "provider_terms_required") {
      return { ok: false, message: "Not changed. Confirm you have checked your AI provider's terms first." };
    }
    // Only turning off can return 503: the switch is saved off, but ending the call in progress was not confirmed.
    if (reply.status === 503 && !optedIn) {
      return {
        ok: false,
        message: "The switch was saved as off, but the Worker could not confirm the call in progress has ended. Check the kit.",
      };
    }
    // No reply, a server error, or a 2xx that does not say the switch is now as asked: the Worker may have saved it.
    if (reply.status === 0 || reply.status >= 500 || (reply.status >= 200 && reply.status < 300)) {
      const why =
        reply.status === 0
          ? "The Worker could not be reached."
          : reply.status < 300
            ? "The Worker's answer did not say what the switch is now."
            : `The Worker had an error (${reply.status}).`;
      return { ok: false, unknown: true, message: `${why} It is not known whether the switch changed.` };
    }
    return { ok: false, message: `Not changed. ${this.failureText(reply)}` };
  }

  async setAudience(kitId: string, adultsOnly: boolean): Promise<AudienceResult> {
    const reply = await this.call("POST", `/v0/kits/${kitId}/audience`, { adultsOnly });
    if (reply.status === 200 && reply.body.adultsOnly === adultsOnly && reply.body.audience === (adultsOnly ? "adult" : "unknown")) {
      return {
        ok: true,
        adultsOnly,
        message: adultsOnly ? "Marked as used only by adults." : "No longer marked as used only by adults.",
      };
    }
    // No reply, a server error, or a 2xx that does not say what the mark is now: the Worker may have saved it.
    if (reply.status === 0 || reply.status >= 500 || (reply.status >= 200 && reply.status < 300)) {
      const why =
        reply.status === 0
          ? "The Worker could not be reached."
          : reply.status < 300
            ? "The Worker's answer did not say what the setting is now."
            : `The Worker had an error (${reply.status}).`;
      return { ok: false, unknown: true, message: `${why} It is not known whether the setting changed.` };
    }
    return { ok: false, message: `Not changed. ${this.failureText(reply)}` };
  }

  /** `POST /v0/kits/:kitId/room-filter` `{ strength }`: saved, and sent to the phone at once when it is connected. */
  async setRoomFilter(kitId: string, strength: number): Promise<RoomFilterResult> {
    const reply = await this.call("POST", `/v0/kits/${encodeURIComponent(kitId)}/room-filter`, { strength });
    if (reply.status === 200 && reply.body.strength === strength) {
      const what = strength === 0 ? "Background noise filter off" : `Background noise filter set to ${strength}`;
      return {
        ok: true,
        strength,
        message: reply.body.delivered === true ? `${what}. The phone has it now.` : `${what}. The phone gets it the next time it connects.`,
      };
    }
    if (reply.status === 0 || reply.status >= 500 || (reply.status >= 200 && reply.status < 300)) {
      const why = reply.status === 0 ? "The Worker could not be reached." : reply.status < 300 ? "The Worker's answer did not say what the setting is now." : `The Worker had an error (${reply.status}).`;
      return { ok: false, unknown: true, message: `${why} It is not known whether the setting changed.` };
    }
    return { ok: false, message: `Not changed. ${this.failureText(reply)}` };
  }

  /** `POST /v0/kits/:kitId/name`. Only the name changes; the Worker applies the same name rules as adding a phone. */
  async renameKit(kitId: string, displayName: string): Promise<RenameKitResult> {
    const nothing = "The name was not changed.";
    const reply = await this.call("POST", `/v0/kits/${encodeURIComponent(kitId)}/name`, { displayName });
    const body = reply.body;
    if (reply.status === 200 && body.kitId === kitId && typeof body.displayName === "string" && body.displayName.length > 0 && typeof body.unchanged === "boolean") {
      this.kitNames.set(kitId, body.displayName);
      return {
        ok: true,
        displayName: body.displayName,
        unchanged: body.unchanged,
        message: body.unchanged ? `The phone is already called ${body.displayName}. Nothing changed.` : `Renamed to ${body.displayName}.`,
      };
    }
    // No reply, a server error, or a 2xx that does not say what the name is now: the Worker may have saved it.
    if (reply.status === 0 || reply.status >= 500 || (reply.status >= 200 && reply.status < 300)) {
      const why =
        reply.status === 0
          ? "The Worker could not be reached."
          : reply.status < 300
            ? "The Worker's answer did not say what the name is now."
            : `The Worker had an error (${reply.status}).`;
      return { ok: false, unknown: true, message: `${why} It is not known whether the name changed. Reload to see the phone as it is now.` };
    }
    if (reply.status === 401) return { ok: false, message: SIGNED_OUT.replace("Nothing was changed.", nothing) };
    const code = typeof body.error === "string" ? body.error : "";
    if (reply.status === 404) return { ok: false, gone: true, message: `That phone is not on the Worker any more. ${nothing}` };
    const known = code === "invalid_kit_name" || code === "kit_name_taken" || code === "emergency_name_refused" ? KIT_REFUSALS[code] : undefined;
    if (known) return { ok: false, message: `${known.text} ${nothing}` };
    return { ok: false, message: this.failureText(reply).replace(" Nothing was changed.", ` ${nothing}`) };
  }

  async setCapture(kitId: string, input: CaptureRequest): Promise<CaptureResult> {
    const body = input.enabled
      ? { enabled: true, noticePosted: input.noticePosted }
      : { enabled: false };
    const reply = await this.call("POST", `/v0/kits/${kitId}/capture`, body);
    const capture = reply.body.capture as { enabled?: unknown; storesCalls?: unknown } | undefined;
    if (reply.status === 200 && capture?.enabled === input.enabled) {
      const on =
        capture.storesCalls === true
          ? "Recording is on for this phone, starting with the next call."
          : "Saved. Nothing is recorded yet: recording is still being built.";
      return { ok: true, enabled: input.enabled, message: input.enabled ? on : "Recording is off for this phone." };
    }
    if (reply.status === 503 && reply.body.error === "capture_unavailable") {
      return { ok: false, message: "Not changed. This Worker's database is not ready for the recording switch yet." };
    }
    if (reply.status === 400 && reply.body.error === "notice_required") {
      return { ok: false, message: "Not changed. Confirm the notice is next to the phone first." };
    }
    return { ok: false, message: `Not changed. ${this.failureText(reply)}` };
  }

  async listCallLog(kitId: string, cursor?: string | null): Promise<CallLogResult> {
    const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
    const reply = await this.call("GET", `/v0/kits/${kitId}/call-log${query}`);
    if (reply.status === 200 && Array.isArray(reply.body.calls)) {
      const calls = (reply.body.calls as unknown[]).filter(isCallLogEntry).map((call) => ({ ...call, notSaved: call.notSaved === true }));
      const next = reply.body.nextCursor;
      return { ok: true, calls, nextCursor: typeof next === "string" && next.length > 0 ? next : null };
    }
    if (reply.status === 503 && reply.body.error === "call_log_unavailable") {
      return { ok: false, message: "This Worker's database is not ready for the call log yet." };
    }
    return { ok: false, message: `Could not load the call log. ${readFailure(reply)}` };
  }

  async listCalls(kitId: string): Promise<CallListResult> {
    const reply = await this.call("GET", `/v0/kits/${kitId}/calls`);
    if (reply.status === 200 && Array.isArray(reply.body.calls) && typeof reply.body.recording === "boolean") {
      const calls = (reply.body.calls as unknown[]).filter(isCallSummary);
      return { ok: true, recording: reply.body.recording, calls, truncated: reply.body.truncated === true };
    }
    if (reply.status === 503 && reply.body.error === "capture_unavailable") {
      return { ok: false, message: "This Worker's database is not ready for recordings yet." };
    }
    return { ok: false, message: `Could not list recordings. ${readFailure(reply)}` };
  }

  async downloadCall(callId: string): Promise<CallDownloadResult> {
    return this.download("GET", `/v0/calls/${encodeURIComponent(callId)}/export`, undefined, "recording.zip");
  }

  /** Where the call player streams one call from. Same origin, so the session cookie goes with it. */
  callAudioUrl(callId: string): string {
    return `/v0/calls/${encodeURIComponent(callId)}/audio`;
  }

  async readCall(callId: string): Promise<CallDetailResult> {
    const reply = await this.call("GET", `/v0/calls/${encodeURIComponent(callId)}`);
    if (reply.status === 200) {
      const call = callDetail(reply.body);
      if (call) return { ok: true, call };
      return { ok: false, message: "Could not read this recording. The Worker's answer was not understood." };
    }
    if (reply.status === 404) {
      return { ok: false, gone: true, message: "Nothing to play: the recording is gone, has expired, or recording is off for this phone." };
    }
    if (reply.status === 503 && reply.body.error === "capture_unavailable") {
      return { ok: false, message: "This Worker's database is not ready for recordings yet." };
    }
    return { ok: false, message: `Could not read this recording. ${readFailure(reply)}` };
  }

  /** The player's bars. Any failure answers `ok: false`, and the player draws an even line instead. */
  async readCallWaveform(callId: string): Promise<CallWaveformResult> {
    const reply = await this.call("GET", `/v0/calls/${encodeURIComponent(callId)}/waveform`);
    const bars = reply.body.bars;
    if (reply.status === 200 && Array.isArray(bars) && bars.length > 0 && bars.every((bar) => typeof bar === "number" && Number.isFinite(bar))) {
      return { ok: true, bars: (bars as number[]).map((bar) => Math.max(0, Math.min(100, bar))) };
    }
    return { ok: false };
  }

  async deleteCall(callId: string): Promise<{ ok: true; message: string } | { ok: false; message: string; gone?: boolean; unknown?: boolean }> {
    const reply = await this.call("DELETE", `/v0/calls/${encodeURIComponent(callId)}`);
    if (reply.status === 200 && reply.body.deleted === true) {
      return { ok: true, message: "Deleted. The audio and the transcript are both gone." };
    }
    if (reply.status === 404) return { ok: false, gone: true, message: "That recording is already gone." };
    if (reply.status === 503 && reply.body.error === "capture_unavailable") {
      return { ok: false, message: this.failureText(reply).replace(" Nothing was changed.", " Nothing was deleted.") };
    }
    if (reply.status === 0) {
      return { ok: false, unknown: true, message: "The recording may or may not be deleted. The request did not finish." };
    }
    if (reply.status >= 500 || (reply.status >= 200 && reply.status < 300 && reply.body.deleted !== true)) {
      return { ok: false, unknown: true, message: "The recording may or may not be deleted. The Worker did not confirm it." };
    }
    return { ok: false, message: this.failureText(reply).replace(" Nothing was changed.", " Nothing was deleted.") };
  }

  async downloadCalls(callIds: string[]): Promise<CallDownloadResult> {
    if (callIds.length === 0 || callIds.length > EXPORT_LIMITS.maxCallsPerZip) {
      return { ok: false, message: `Pick between 1 and ${EXPORT_LIMITS.maxCallsPerZip} calls for one download.` };
    }
    return this.download("POST", "/v0/calls/export", { callIds }, "recordings.zip");
  }

  /** Drops a saved download's object URL once the browser has had about 10 seconds to keep the file. */
  releaseDownload(url: string): void {
    setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 10_000);
  }

  /** A zip from the Worker, as a Blob. Held in memory until the screen saves it; the export cap bounds its size. */
  private async download(method: "GET" | "POST", path: string, body: unknown, fallbackName: string): Promise<CallDownloadResult> {
    let response: Response;
    try {
      response = await this.fetchImpl(path, {
        method,
        credentials: "same-origin",
        redirect: "error",
        headers: method === "GET" ? {} : { "content-type": "application/json", "x-yy-request": "1" },
        ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      return { ok: false, message: "Nothing was downloaded. The Worker did not answer. Check that it is running on this machine." };
    }
    if (response.status === 200 && (response.headers.get("content-type") ?? "").startsWith("application/zip")) {
      try {
        const file = await response.blob();
        return { ok: true, file, filename: attachmentName(response.headers.get("content-disposition")) ?? fallbackName };
      } catch {
        return { ok: false, message: "The download stopped part-way. Nothing was saved. Try again, or pick fewer calls." };
      }
    }
    if (response.status === 401) this.options.onSignedOut?.();
    if (response.status === 404) {
      return { ok: false, message: "Nothing to download: the recording is gone, has expired, or recording is off for this phone." };
    }
    let parsed: unknown = null;
    try {
      parsed = await response.json();
    } catch {
      parsed = null;
    }
    return { ok: false, message: `Nothing was downloaded. ${readFailure({ status: response.status, body: isRecord(parsed) ? parsed : {} })}` };
  }

  /**
   * Replaces the kit's device credential and returns the setup code built from the new one. The token is read from
   * the Worker's reply, put in the code and dropped: it is not kept on this adapter and not written anywhere.
   * The address is checked first, so a page a kit could not be pointed at (the local dev server, plain http, an IP
   * address) replaces nothing.
   */
  async createKitSetupCode(kitId: string, options: KitSetupCodeOptions = {}): Promise<KitSetupCodeResult> {
    const source = this.options.kitHostSource ?? window.location;
    if (!kitHost(source).ok) {
      return {
        ok: false,
        replaced: false,
        message:
          "No setup code was made. A kit cannot be pointed at this page's address: it needs an https address with a host name, not a number address, and no port, such as a deployed Worker's. Nothing was changed.",
      };
    }
    const reply = await this.call("POST", `/v0/kits/${kitId}/device-credential`, options.onlyIfNeverLinked ? { onlyIfNeverConnected: true } : {});
    // On 503 with a token the Worker has already replaced the credential, and only failed to confirm the earlier connection ended.
    const minted = reply.status === 201 || (reply.status === 503 && typeof reply.body.token === "string");
    if (minted) {
      const code = kitSetupCode({ source, generation: reply.body.generation, token: reply.body.token });
      if (code.ok) return { ok: true, setupCode: code.setupCode, generation: reply.body.generation as number, earlierConnectionEnded: reply.status === 201 };
      return {
        ok: false,
        replaced: true,
        message:
          "The earlier credential was replaced, but the Worker's reply could not be made into a setup code. This phone's kit cannot connect until it is set up with a new code. Create a setup code again.",
      };
    }
    if (reply.status === 409 && reply.body.error === "kit_connected") {
      return {
        ok: false,
        replaced: false,
        error: "kit_connected",
        message: "A kit has connected as this phone since this page was read. Nothing was replaced, and that kit still works.",
      };
    }
    if (reply.status === 503 && reply.body.error === "presence_unknown") {
      return {
        ok: false,
        replaced: false,
        message: "No setup code was made. The Worker could not check whether a kit is connected as this phone. Nothing was replaced. Try again.",
      };
    }
    if (reply.status === 404) {
      return { ok: false, replaced: false, message: "No setup code was made. The Worker does not know this phone, or has no route for this. Nothing was changed." };
    }
    if (reply.status === 0 || reply.status >= 500) {
      const what = reply.status === 0 ? "The Worker did not answer." : `The Worker failed (${reply.status}).`;
      return {
        ok: false,
        replaced: "unknown",
        message: `No setup code was made. ${what} The earlier credential may or may not have been replaced. Create a setup code again before setting up the kit.`,
      };
    }
    return { ok: false, replaced: false, message: `No setup code was made. ${this.failureText(reply)}` };
  }

  async hangup(kitId: string, _expectedGeneration: number): Promise<HangupResult> {
    return {
      ok: false,
      error: "unsupported",
      state: structuredClone(this.machines.get(kitId) ?? initialKitState()),
      resurrected: false,
      message: "Hangup was not sent. The Worker has no operator hangup route in contract v0.2; the call ends when the handset goes on-hook.",
    };
  }

  /**
   * Writes one unapplied Worker revision holding `drafts`. The write is conditional on the flow's newest revision
   * still being the one this adapter just read, so a save from another tab or operator is a 409, never a lost draft.
   */
  private async writeDrafts(record: FlowRecord, drafts: StepDraft[]): Promise<Reply> {
    return this.call("POST", "/v0/flows", {
      ...composeDefinition(record, drafts),
      baseRevision: record.draftRevision ?? record.applied.revision,
    });
  }

  async saveStepDraft(input: StepDraft): Promise<SaveStepDraftResult> {
    const fresh = await this.refresh();
    if (!fresh.ok) return { ok: false, error: "adapter_failed", applied: false, message: `The draft was not saved. ${this.failureText(fresh.reply)}` };
    const record = this.records.get(input.flowId);
    if (!record) return { ok: false, error: "adapter_failed", applied: false, message: "That flow is not on the Worker. No draft was kept." };
    if (input.baseRevision !== record.applied.revision) {
      return {
        ok: false,
        error: "conflict",
        applied: false,
        currentRevision: record.applied.revision,
        message: `This draft was made on revision ${input.baseRevision}. The flow is now revision ${record.applied.revision}. Nothing was saved.`,
      };
    }
    const checked = validateStepDraft(record.applied, input);
    if (!checked.ok) return { ok: false, error: "validation_failed", applied: false, issues: checked.issues, message: "The draft was not saved." };
    const key: DraftKey = { flowId: input.flowId, baseRevision: input.baseRevision, stepId: input.stepId };
    const changes = dropUnchanged(record.applied, record.annotations.steps[input.stepId] ?? {}, input.stepId, checked.changes);
    const previous = record.drafts.find((draft) => sameDraftKey(draft, key));
    if (previous?.changes.promptText !== undefined && changes.promptText === undefined) changes.promptText = previous.changes.promptText;
    const others = record.drafts.filter((draft) => !sameDraftKey(draft, key));
    const hadDraft = others.length !== record.drafts.length;
    const stored = Object.keys(changes).length > 0;
    if (!stored && !hadDraft) {
      return {
        ok: true,
        stored: false,
        removedEarlierDraft: false,
        persistence: "worker_draft",
        applied: false,
        message: "Nothing differs from the current revision, so no draft is kept.",
      };
    }
    const next = stored ? [...others, { ...key, changes: structuredClone(changes) }] : others;
    const reply = await this.writeDrafts(record, next);
    if (reply.status === 409) {
      return {
        ok: false,
        error: "conflict",
        applied: false,
        currentRevision: record.applied.revision,
        message: "Another draft was saved on the Worker at the same moment. Nothing was saved. Reload to see it, then save again.",
      };
    }
    if (reply.status === 400 && reply.body.error === "flow_too_large") {
      return {
        ok: false,
        error: "validation_failed",
        applied: false,
        message:
          "The draft was not saved. With it, this flow would be larger than the Worker stores. Shorten an agent prompt or the spoken lines on its steps. Emoji and non-Latin text take more room than English.",
      };
    }
    if (reply.status === 400) {
      const codes = Array.isArray(reply.body.flowErrors) ? reply.body.flowErrors.join(", ") : "invalid_message";
      return { ok: false, error: "validation_failed", applied: false, message: `The Worker rejected the draft (${codes}). Nothing was saved.` };
    }
    if (reply.status !== 201) return { ok: false, error: "adapter_failed", applied: false, message: `The draft was not saved. ${this.failureText(reply)}` };
    return {
      ok: true,
      stored,
      removedEarlierDraft: !stored && hadDraft,
      persistence: "worker_draft",
      applied: false,
      message: stored
        ? "Draft kept on the Worker as an unapplied revision. Not applied."
        : "Nothing differs from the current revision, so no draft is kept. The earlier draft was removed.",
    };
  }

  /**
   * Writes the prompt onto a new unapplied revision. The applied revision is unchanged until Apply.
   * The request body is the prompt text; nothing in this method logs it.
   */
  /** "Try it" in the agent step editor: a test call over this page's Worker. See live/test-call.ts. */
  startTestCall(input: TestCallStart, onEvent: (event: TestCallEvent) => void): TestCallHandle {
    return startBrowserTestCall(input, onEvent);
  }

  async saveAgentPrompt(input: SaveAgentPromptInput): Promise<SaveAgentPromptResult> {
    const fresh = await this.refresh();
    if (!fresh.ok) return { ok: false, error: "adapter_failed", applied: false, message: `The draft was not saved. ${this.failureText(fresh.reply)}` };
    const record = this.records.get(input.flowId);
    if (!record) return { ok: false, error: "not_found", applied: false, message: "That flow is not on the Worker. No draft was kept." };
    if (input.baseRevision !== record.applied.revision) {
      return {
        ok: false,
        error: "conflict",
        applied: false,
        currentRevision: record.applied.revision,
        message: `This draft was made on revision ${input.baseRevision}. The flow is now revision ${record.applied.revision}. Nothing was saved.`,
      };
    }
    const reply = await this.call("POST", `/v0/flows/${input.flowId}/steps/${input.stepId}/prompt`, {
      text: input.text,
      // The revision this page last showed, not the one refresh() just read, so another tab's draft is a 409.
      baseRevision: this.shownDraftRevision.get(input.flowId) ?? record.applied.revision,
    });
    if (reply.status === 409 && reply.body.error === "revision_conflict") {
      return {
        ok: false,
        error: "conflict",
        applied: false,
        currentRevision: typeof reply.body.currentRevision === "number" ? reply.body.currentRevision : record.applied.revision,
        message: "The drafts changed on the Worker. Nothing was saved. Reload to see the drafts.",
      };
    }
    if (reply.status === 409) {
      return {
        ok: false,
        error: "conflict",
        applied: false,
        currentRevision: record.applied.revision,
        message: "Another draft was saved on the Worker at the same moment. Nothing was saved. Reload to see it, then save again.",
      };
    }
    if (reply.status === 404) {
      return { ok: false, error: "not_found", applied: false, message: "That step is not in this flow. No draft was kept." };
    }
    if (reply.status === 400 && reply.body.error === "not_agent_step") {
      return { ok: false, error: "not_agent_step", applied: false, message: "Only an agent step has an agent prompt. Nothing was saved." };
    }
    if (reply.status === 400 && reply.body.error === "invalid_prompt_text") {
      return { ok: false, error: "validation_failed", applied: false, message: "The agent prompt was not saved." };
    }
    if (reply.status === 400 && reply.body.error === "flow_too_large") {
      return {
        ok: false,
        error: "validation_failed",
        applied: false,
        message:
          "The agent prompt was not saved. With it, this flow would be larger than the Worker stores. Shorten this prompt, or the prompts and spoken lines on other steps. Emoji and non-Latin text take more room than English.",
      };
    }
    if (reply.status !== 200 && reply.status !== 201) {
      return { ok: false, error: "adapter_failed", applied: false, message: `The draft was not saved. ${this.failureText(reply)}` };
    }
    const stored = reply.body.unchanged !== true;
    const revision = typeof reply.body.revision === "number" ? reply.body.revision : undefined;
    if (stored && revision !== undefined) this.shownDraftRevision.set(input.flowId, revision);
    return {
      ok: true,
      stored,
      persistence: "worker_draft",
      applied: false,
      revision,
      message: stored
        ? "Draft kept on the Worker as an unapplied revision. Not applied."
        : "Nothing differs from the current revision, so no draft is kept.",
    };
  }

  async discardStepDraft(key: DraftKey): Promise<DiscardDraftResult> {
    const fresh = await this.refresh();
    if (!fresh.ok) return { ok: false, error: "adapter_failed", message: `No draft was discarded. ${this.failureText(fresh.reply)}` };
    const record = this.records.get(key.flowId);
    const remaining = record?.drafts.filter((draft) => !sameDraftKey(draft, key)) ?? [];
    if (!record || remaining.length === record.drafts.length) return { ok: true, removed: false, message: "No draft matched. Nothing changed." };
    const reply = await this.writeDrafts(record, remaining);
    if (reply.status === 409) {
      return { ok: false, error: "adapter_failed", message: "Another draft was saved on the Worker at the same moment. No draft was discarded. Reload and try again." };
    }
    if (reply.status !== 201) return { ok: false, error: "adapter_failed", message: `No draft was discarded. ${this.failureText(reply)}` };
    return { ok: true, removed: true, message: "Draft discarded. Nothing was applied." };
  }

  async applyFlowDrafts(input: ApplyDraftsRequest): Promise<ApplyDraftsResult> {
    const refused = { ok: false as const, overwritten: false as const, merged: false as const };
    const fresh = await this.refresh();
    if (!fresh.ok) return { ...refused, error: "adapter_failed", message: `No revision was published. ${this.failureText(fresh.reply)}` };
    const record = this.records.get(input.flowId);
    if (!record) return { ...refused, error: "adapter_failed", message: "That flow is not on the Worker. Nothing was applied." };
    if (input.baseRevision !== record.applied.revision) {
      return {
        ...refused,
        error: "conflict",
        currentRevision: record.applied.revision,
        message: `Revision ${input.baseRevision} is no longer current. The flow is now revision ${record.applied.revision}. Nothing was applied, overwritten, or merged.`,
      };
    }
    if (record.draftUnreadable) {
      return {
        ...refused,
        error: "validation_failed",
        message: UNREADABLE_DRAFT,
      };
    }
    if (record.drafts.length === 0 || record.draftRevision === null) {
      return { ...refused, error: "no_drafts", message: "There are no saved drafts on this revision. Nothing was applied." };
    }
    // Apply publishes only the drafts the operator had on screen. A draft saved elsewhere since the last read is not it.
    if (this.shownDraftRevision.get(input.flowId) !== record.draftRevision) {
      return {
        ...refused,
        error: "conflict",
        currentRevision: record.applied.revision,
        message: "The drafts on the Worker changed after this page loaded them. Nothing was applied, overwritten, or merged. Reload, review the drafts, and apply again.",
      };
    }
    const blockers = applyBlockers(record.applied, record.drafts);
    if (blockers.length > 0) return { ...refused, error: "validation_failed", issues: blockers, message: "Apply is blocked. Nothing was applied." };
    const reply = await this.call("POST", `/v0/flows/${input.flowId}/apply`, { revision: record.draftRevision });
    if (reply.status === 404) {
      return {
        ...refused,
        error: "conflict",
        currentRevision: record.applied.revision,
        message: "That draft revision is gone. Nothing was applied. Reload to see the drafts.",
      };
    }
    if (reply.status === 400) {
      const codes = Array.isArray(reply.body.flowErrors) ? reply.body.flowErrors.join(", ") : "invalid_message";
      return { ...refused, error: "validation_failed", message: `The Worker refused to publish the draft (${codes}). Nothing was applied.` };
    }
    if (reply.status !== 200) return { ...refused, error: "adapter_failed", message: `No revision was published. ${this.failureText(reply)}` };
    return {
      ok: true,
      flowId: input.flowId,
      revision: record.draftRevision,
      affects: "next_call_only",
      reachedKit: false,
      message: `Revision ${record.draftRevision} is published on the Worker. It affects the next call only. A call in progress keeps its revision.`,
    };
  }

  async assignFlowToKit(input: KitFlowAssignment): Promise<AssignFlowResult> {
    const fresh = await this.refresh();
    if (!fresh.ok) return { ok: false, error: "adapter_failed", forked: false, message: `No flow was assigned. ${this.failureText(fresh.reply)}` };
    if (!fresh.body.kits.some((kit) => kit.kitId === input.kitId)) {
      return { ok: false, error: "unknown_kit", forked: false, message: "That kit is not on the Worker. Nothing was assigned." };
    }
    const record = this.records.get(input.flowId);
    if (!record) return { ok: false, error: "unknown_flow", forked: false, message: "That flow has no applied revision on the Worker. Nothing was assigned." };
    if (emergencyDialSteps(record.applied).length > 0) {
      return {
        ok: false,
        error: "emergency_not_configurable_in_flow",
        forked: false,
        message: "That flow has a Dial step with an emergency number (emergency_not_configurable_in_flow). Nothing was assigned.",
      };
    }
    const unchanged = this.kitFlows.get(input.kitId) === input.flowId;
    if (!unchanged) {
      const reply = await this.call("POST", `/v0/kits/${input.kitId}/flow`, { flowId: input.flowId });
      if (reply.status === 404) {
        return { ok: false, error: "unknown_flow", forked: false, message: "That flow was deleted. Reload." };
      }
      if (reply.status !== 200) return { ok: false, error: "adapter_failed", forked: false, message: `No flow was assigned. ${this.failureText(reply)}` };
    }
    return {
      ok: true,
      flowId: input.flowId,
      revision: record.applied.revision,
      forked: false,
      unchanged,
      affects: "next_call_only",
      message: unchanged
        ? "That kit already uses this shared flow. Nothing changed."
        : `Assigned the shared flow at revision ${record.applied.revision}. It affects the next call only.`,
    };
  }

  /**
   * `POST /v0/kits/:kitId/flow/fork`. One request. It is not followed by an assign.
   * Until a dashboard read reports `flowFork: true`, this does not fetch.
   */
  async forkFlow(input: ForkFlowInput): Promise<ForkFlowResult> {
    if (!this.flowFork) return { ok: false, error: "not_available", message: FORK_UNAVAILABLE };
    const reply = await this.call("POST", flowForkPath(input.kitId), flowForkBody(input));
    if (
      reply.status === 201 &&
      reply.body.revision === 1 &&
      typeof reply.body.flowId === "string" &&
      reply.body.kitId === input.kitId
    ) {
      const sharedDraftDiscarded = reply.body.sharedDraftDiscarded === true;
      return {
        ok: true,
        flowId: reply.body.flowId,
        revision: 1,
        kitId: input.kitId,
        sharedDraftDiscarded,
        message: forkSuccessToast("This phone", sharedDraftDiscarded),
      };
    }
    if (reply.status === 409 && reply.body.error === "not_shared") {
      return { ok: false, error: "not_shared", message: NOT_SHARED_MESSAGE };
    }
    if (reply.status === 404 && reply.body.error === "not_found") {
      return { ok: false, error: "not_found", message: PHONE_GONE };
    }
    if (reply.status === 409 && reply.body.error === "fork_conflict") {
      const currentFlowId = reply.body.currentFlowId === null || typeof reply.body.currentFlowId === "string" ? reply.body.currentFlowId : null;
      const currentRevision = reply.body.currentRevision === null || typeof reply.body.currentRevision === "number" ? reply.body.currentRevision : null;
      const currentDraftRevision =
        reply.body.currentDraftRevision === null || typeof reply.body.currentDraftRevision === "number" ? reply.body.currentDraftRevision : null;
      return {
        ok: false,
        error: "fork_conflict",
        message: forkConflictMessage({
          sourceFlowId: input.sourceFlowId,
          baseRevision: input.baseRevision,
          currentFlowId,
          currentRevision,
        }),
        currentFlowId,
        currentRevision,
        currentDraftRevision,
      };
    }
    if (reply.status === 400 && reply.body.error === "flow_too_large") {
      return { ok: false, error: "flow_too_large", message: reply.body.part === "shared" ? SHARED_FORK_TOO_LARGE : FORK_TOO_LARGE };
    }
    if (reply.status === 400 && reply.body.error === "invalid_message") {
      return { ok: false, error: "invalid_message", message: forkValidationMessage(reply.body.flowErrors) };
    }
    return { ok: false, error: "adapter_failed", message: this.failureText(reply) };
  }

  /**
   * `POST /v0/kits/:kitId/flow/new`. One request. It does not revise the flow this phone is on now.
   * Copy from… and New flow use it. Just this phone uses `forkFlow`.
   */
  async newPhoneFlow(input: NewPhoneFlowInput): Promise<NewPhoneFlowResult> {
    if (!this.flowFork) return { ok: false, error: "not_available", message: FORK_UNAVAILABLE };
    const path = newPhoneFlowPath(input.kitId);
    const body = newPhoneFlowBody(input);
    const post = () => this.call("POST", path, body);
    let reply = await post();
    // A conflict whose current flow is still the one we sent means this phone was not moved. Try the same request once.
    if (reply.status === 409 && reply.body.error === "fork_conflict" && reply.body.currentFlowId === input.expectedFlowId) {
      reply = await post();
      if (reply.status === 409 && reply.body.error === "fork_conflict" && reply.body.currentFlowId === input.expectedFlowId) {
        return { ok: false, error: "mint_failed", message: NEW_FLOW_MINT_FAILED };
      }
    }
    if (reply.status === 201 && reply.body.revision === 1 && typeof reply.body.flowId === "string" && reply.body.kitId === input.kitId) {
      return {
        ok: true,
        flowId: reply.body.flowId,
        revision: 1,
        kitId: input.kitId,
        message: "This phone now has its own flow.",
      };
    }
    if (reply.status === 409 && reply.body.error === "fork_conflict") {
      const currentFlowId = reply.body.currentFlowId === null || typeof reply.body.currentFlowId === "string" ? reply.body.currentFlowId : null;
      return { ok: false, error: "fork_conflict", currentFlowId, message: currentFlowId === null ? PHONE_HAS_NO_FLOW : PHONE_ON_ANOTHER };
    }
    if (reply.status === 404 && reply.body.error === "not_found") {
      return { ok: false, error: "not_found", message: PHONE_GONE };
    }
    if (reply.status === 400 && reply.body.error === "flow_too_large") {
      return { ok: false, error: "flow_too_large", message: COPY_TOO_LARGE };
    }
    if (reply.status === 400 && reply.body.error === "invalid_message") {
      const codes = Array.isArray(reply.body.flowErrors) ? reply.body.flowErrors.filter((item): item is string => typeof item === "string") : [];
      const stepIds = codes.includes("invalid_prompt_text") ? stringIds(reply.body.stepIds) : [];
      if (stepIds.length > 0) {
        const items = stepIds.map((stepId) => {
          const step = input.definition.steps.find((item) => item.id === stepId);
          return {
            name: agentStepLabel(input.definition, null, stepId),
            text: step && "promptText" in step ? step.promptText : undefined,
          };
        });
        const canOpen = [...this.kitFlows.values()].includes(input.definition.flowId);
        return { ok: false, error: "invalid_message", stepIds, message: promptStepMessage(items, canOpen) };
      }
      return { ok: false, error: "invalid_message", message: NEW_FLOW_REFUSED };
    }
    return { ok: false, error: "adapter_failed", message: this.failureText(reply) };
  }

  /** `POST /v0/flows/:flowId/delete`. No fields. A 409 `flow_in_use` deletes nothing. Absent fork support does not call. */
  async deleteFlow(flowId: string): Promise<DeleteFlowResult> {
    if (!this.flowFork) return { ok: false, error: "not_available", message: DELETE_NOT_AVAILABLE };
    const reply = await this.call("POST", `/v0/flows/${encodeURIComponent(flowId)}/delete`, {});
    if (reply.status === 200 && reply.body.deleted === true && reply.body.flowId === flowId) {
      return { ok: true, flowId, deleted: true, message: "Deleted. No phone was using it." };
    }
    if (reply.status === 409 && reply.body.error === "flow_in_use") {
      const phoneCount = typeof reply.body.phoneCount === "number" ? reply.body.phoneCount : 0;
      return { ok: false, error: "flow_in_use", phoneCount, message: flowInUseMessage(phoneCount) };
    }
    if (reply.status === 404 && reply.body.error === "not_found") {
      return { ok: false, error: "not_found", message: "That flow is not on the Worker. Nothing was deleted." };
    }
    return { ok: false, error: "adapter_failed", message: `Nothing was deleted. ${this.failureText(reply)}` };
  }

  /** `GET /v0/operators`. Usernames, creation times, and which one is you; never a password or hash. */
  /** `GET /v0/alarms`: every alarm, and the household time zone. */
  async listAlarms(): Promise<AlarmListResult> {
    const reply = await this.call("GET", "/v0/alarms");
    if (reply.status === 200 && Array.isArray(reply.body.alarms)) {
      const alarms = (reply.body.alarms as unknown[]).flatMap((item) => {
        const alarm = alarmOf(item);
        return alarm ? [alarm] : [];
      });
      return { ok: true, alarms, timeZone: typeof reply.body.timeZone === "string" ? reply.body.timeZone : "UTC" };
    }
    if (reply.status === 404) return { ok: false, unavailable: true, message: "This Worker does not have alarms yet." };
    if (reply.status === 503 && reply.body.error === "not_migrated") {
      return { ok: false, message: "This Worker's database needs its latest migrations before alarms can be set." };
    }
    return { ok: false, message: readFailure(reply) };
  }

  /** `POST /v0/alarms` to add, `POST /v0/alarms/:id` to change. */
  async saveAlarm(input: AlarmInput, alarmId?: string): Promise<AlarmChange> {
    const { kitId, ...rest } = input;
    const reply = alarmId
      ? await this.call("POST", `/v0/alarms/${encodeURIComponent(alarmId)}`, rest)
      : await this.call("POST", "/v0/alarms", { kitId, ...rest });
    const alarm = alarmOf(reply.body.alarm);
    if ((reply.status === 200 || reply.status === 201) && alarm) return { ok: true, alarm, message: alarmId ? "Alarm saved." : "Alarm added." };
    if (reply.status === 409 && reply.body.error === "limit_reached") return { ok: false, message: "That is as many alarms as can be set. Remove one first. Nothing was saved." };
    if (reply.status === 404 && reply.body.missing === "flow") return { ok: false, message: "That flow is gone. Pick another. Nothing was saved." };
    if (reply.status === 404) return { ok: false, message: "That alarm or phone is gone. Reload to see the alarms. Nothing was saved." };
    if (reply.status === 400) return { ok: false, message: "The Worker refused that alarm. Check the time and name. Nothing was saved." };
    return { ok: false, message: this.failureText(reply) };
  }

  async removeAlarm(alarmId: string): Promise<AlarmChange> {
    const reply = await this.call("POST", `/v0/alarms/${encodeURIComponent(alarmId)}/delete`, {});
    if (reply.status === 200 || reply.status === 404) return { ok: true, message: "Alarm removed." };
    return { ok: false, message: this.failureText(reply) };
  }

  /** `POST /v0/household/time-zone`. Every alarm moves to match. */
  async setTimeZone(timeZone: string): Promise<TimeZoneChange> {
    const reply = await this.call("POST", "/v0/household/time-zone", { timeZone });
    if (reply.status === 200 && typeof reply.body.timeZone === "string") {
      return { ok: true, timeZone: reply.body.timeZone, message: `Time zone set to ${reply.body.timeZone.replace(/_/g, " ")}. Alarms ring at their times there.` };
    }
    if (reply.status === 400) return { ok: false, message: "The Worker does not know that time zone. Nothing was changed." };
    return { ok: false, message: this.failureText(reply) };
  }

  /** `GET /v0/firmware`: every uploaded build, newest first. */
  async listFirmware(): Promise<FirmwareListResult> {
    const reply = await this.call("GET", "/v0/firmware");
    if (reply.status === 200 && Array.isArray(reply.body.builds)) {
      const builds = (reply.body.builds as unknown[]).flatMap((item) => {
        const build = firmwareBuildOf(item);
        return build ? [build] : [];
      });
      return { ok: true, builds, latest: firmwareBuildOf(reply.body.latest), uploads: reply.body.uploads !== false };
    }
    if (reply.status === 503 && reply.body.error === "not_migrated") {
      return { ok: false, message: "This Worker's database needs its latest migrations before firmware can be uploaded." };
    }
    return { ok: false, message: readFailure(reply) };
  }

  /** `POST /v0/firmware` with the image as the body. The Worker reads the version from the image. Nothing is sent to any phone. */
  async uploadFirmware(image: Blob): Promise<FirmwareChange> {
    let reply: Reply;
    try {
      const response = await this.fetchImpl("/v0/firmware", {
        method: "POST",
        credentials: "same-origin",
        redirect: "error",
        headers: { "content-type": "application/octet-stream", "x-yy-request": "1" },
        body: image,
      });
      let parsed: unknown = null;
      try {
        parsed = await response.json();
      } catch {
        parsed = null;
      }
      if (response.status === 401) this.options.onSignedOut?.();
      reply = { status: response.status, body: isRecord(parsed) ? parsed : {} };
    } catch {
      reply = { status: 0, body: {} };
    }
    const build = firmwareBuildOf(reply.body.build);
    if (reply.status === 201 && build) {
      return { ok: true, latest: build, message: `Firmware ${build.version} uploaded. Phones on an older version now show "Update available". Nothing was sent to any phone.` };
    }
    const nothing = "Nothing was uploaded.";
    const inside = typeof reply.body.version === "string" ? reply.body.version : null;
    switch (reply.body.error) {
      case "version_not_newer":
        return { ok: false, message: `This build's version must be newer than ${typeof reply.body.latest === "string" ? reply.body.latest : "the latest build"}. Bump YY_FIRMWARE_VERSION and build again. ${nothing}` };
      case "version_reused":
        return { ok: false, message: `Version ${inside ?? "this"} was uploaded before with different contents, so it cannot be reused. Bump YY_FIRMWARE_VERSION and build again. ${nothing}` };
      case "invalid_version":
      case "no_version":
        return { ok: false, message: `This build's version${inside ? ` (${inside})` : ""} is not like 1.2.0 or 1.2.0-rc.1. ${nothing}` };
      case "not_esp_image":
        return { ok: false, message: `That file is not an ESP32 app image (use yada_yada_kit.bin from the build folder). ${nothing}` };
      case "wrong_chip":
        return { ok: false, message: `That build is for a different chip. The kit is an ESP32-S3. ${nothing}` };
      case "not_kit_firmware":
        return { ok: false, message: `That file is not the kit's app (it may be the bootloader or another project). Use yada_yada_kit.bin. ${nothing}` };
      case "firmware_truncated":
        return { ok: false, message: `That file is cut short. Copy it again from the build folder. ${nothing}` };
      case "firmware_corrupt":
        return { ok: false, message: `That file is damaged (its checksum does not match). Copy it again from the build folder. ${nothing}` };
      case "firmware_unsigned":
        return { ok: false, message: `That build is not signed. Phones only install signed builds: sign it first (firmware/docs/OTA.md), then upload the signed file. ${nothing}` };
      case "bad_signature":
        return { ok: false, message: `That file's signature does not match its contents. Sign the build again and upload the signed file. ${nothing}` };
      case "untrusted_signature":
        return { ok: false, message: `That build is not signed with the kits' signing key, so no phone would install it. Upload a build signed with the kits' key. ${nothing}` };
      case "signing_key_not_configured":
        return { ok: false, message: `This Worker has no firmware signing key set (FIRMWARE_SIGNING_KEY), so it cannot check builds. ${nothing}` };
      case "firmware_too_small":
        return { ok: false, message: `That file is too small to be a firmware build. ${nothing}` };
      case "firmware_too_large":
        return { ok: false, message: `That file is over the ${Math.round(Number(reply.body.maxBytes ?? 4194304) / 1048576)} MB limit. ${nothing}` };
      case "too_many_builds":
        return { ok: false, message: `There are as many builds as the Worker keeps. Delete an old one first. ${nothing}` };
      case "busy":
        return { ok: false, message: `Another firmware change was happening at the same moment. Try again. ${nothing}` };
      case "store_failed":
        return { ok: false, message: `The Worker could not store the file. Try again. ${nothing}` };
      case "not_configured":
        return { ok: false, message: `This Worker has no storage for firmware (its FIRMWARE bucket). ${nothing}` };
      default:
        return { ok: false, message: this.failureText(reply).replace(" Nothing was changed.", ` ${nothing}`) };
    }
  }

  /** `POST /v0/firmware/:version/delete`. */
  async deleteFirmware(version: string): Promise<FirmwareChange> {
    const reply = await this.call("POST", `/v0/firmware/${encodeURIComponent(version)}/delete`, {});
    if (reply.status === 200 || reply.status === 404) {
      return { ok: true, latest: firmwareBuildOf(reply.body.latest), message: `Firmware ${version} deleted.` };
    }
    return { ok: false, message: this.failureText(reply) };
  }

  /** `POST /v0/kits/:kitId/firmware/update`: offers the newest build to one phone (202 once the offer reached it). */
  async updateKitFirmware(kitId: string): Promise<FirmwareUpdateResult> {
    const reply = await this.call("POST", `/v0/kits/${encodeURIComponent(kitId)}/firmware/update`, {});
    const version = typeof reply.body.version === "string" ? reply.body.version : null;
    if (reply.status === 202) {
      return {
        ok: true,
        message: `Update${version ? ` to ${version}` : ""} sent. The phone downloads it when its handset is on the hook and no call or ring is on, then restarts by itself.`,
      };
    }
    const none = "Nothing was sent to the phone.";
    if (reply.status === 0 || (reply.status >= 500 && reply.body.error !== "signing_key_not_configured" && reply.body.error !== "not_configured" && reply.body.error !== "not_migrated")) {
      return { ok: false, message: "The request did not finish. It is not known whether the update was sent. Wait a minute, reload, then try again if the phone still shows Update available." };
    }
    switch (reply.body.error) {
      case "offline":
        return { ok: false, message: `This phone is not connected right now, or it is not linked. Check it is plugged in and on Wi-Fi, then try again. ${none}` };
      case "not_found":
        return { ok: false, message: `This phone is no longer on this Worker, or the Worker cannot send updates yet. Reload the page. ${none}` };
      case "not_reported":
        return { ok: false, message: `This phone has not reported its firmware yet. Wait for it to connect, then try again. ${none}` };
      case "firmware_too_old":
        return { ok: false, message: `This phone's firmware is too old to update over Wi-Fi. It needs one USB flash with a signed build first. ${none}` };
      case "no_build":
        return { ok: false, message: `No firmware build has been uploaded. Upload one on the Firmware page first. ${none}` };
      case "build_not_trusted":
        return { ok: false, message: `The latest build${version ? ` (${version})` : ""} is not signed with this Worker's signing key, so it is not sent. ${none}` };
      case "signing_key_not_configured":
        return { ok: false, message: `This Worker has no firmware signing key set (FIRMWARE_SIGNING_KEY). ${none}` };
      case "not_configured":
        return { ok: false, message: `This Worker has no storage for firmware (its FIRMWARE bucket). ${none}` };
      case "not_migrated":
        return { ok: false, message: `This Worker's database needs its latest migrations before phones can be updated. ${none}` };
      default:
        return { ok: false, message: this.failureText(reply) };
    }
  }

  readonly companions: CompanionApi = {
    list: async () => {
      const reply = await this.call("GET", "/v0/companions");
      if (reply.status !== 200 || !Array.isArray(reply.body.devices)) throw Error("Could not load computers.");
      return { devices: reply.body.devices as CompanionDevice[], pinConfigured: reply.body.pinConfigured === true };
    },
    setPin: async (pin) => {
      if ((await this.call("POST", "/v0/companions/pin", {pin})).status !== 200) throw Error("Could not save the PIN. Check your Worker settings.");
    },
    setActionPin: async (ref, pin) => {
      const { status, body } = await this.call("POST", "/v0/companions/action-pin", {ref, pin});
      if (status === 200) return;
      if (body.error === "unavailable") throw Error("This action is not available now. Make sure the computer is connected.");
      if (body.error === "invalid_pin") throw Error("Choose a five-digit PIN different from the household PIN.");
      if (body.error === "no_household_pin") throw Error("Set the household PIN first.");
      if (body.error === "full") throw Error("This computer has too many saved action PINs. Unpair and pair it again to clear them.");
      throw Error(pin === null ? "Could not remove the PIN." : "Could not save the PIN. Check your Worker settings.");
    },
    pair: async (name) => {
      const started = performance.now();
      const { status, body } = await this.call("POST", "/v0/companions/pair", { name });
      if (status === 409) throw Error("Choose a unique name. You can pair up to eight computers.");
      if (status !== 200 || typeof body.code !== "string" || typeof body.ttlMs !== "number") throw Error("Could not create a pairing code.");
      return { code: body.code, ttlMs: Math.max(0, body.ttlMs - (performance.now() - started)) };
    },
    cancel: async () => {
      if ((await this.call("POST", "/v0/companions/cancel")).status !== 200) throw Error("Could not cancel pairing.");
    },
    revoke: async (id) => {
      if ((await this.call("POST", `/v0/companions/${encodeURIComponent(id)}/revoke`)).status !== 200) throw Error("Could not unpair computer.");
    },
  };

  /** `GET /v0/agents`, with whether the household PIN is set. An older Worker without the route answers 404. */
  async listPersonalAgents(): Promise<PersonalAgentsResult> {
    const reply = await this.call("GET", "/v0/agents");
    if (reply.status !== 200 || !Array.isArray(reply.body.agents) || !Array.isArray(reply.body.phones)) return { ok: false, message: this.failureText(reply) };
    const pinSet = await this.companions.list().then(
      (result) => result.pinConfigured,
      () => null,
    );
    const agents = reply.body.agents as { agentId: string; name: string; state: PersonalAgentRow["state"]; kitIds: string[]; scopes: string[]; shareAnswers: boolean; canStart?: boolean }[];
    const phones = reply.body.phones as { kitId: string; access: string; shareAnswers: boolean }[];
    return {
      ok: true,
      agents: agents.map(({ agentId, name, state, kitIds, scopes, shareAnswers, canStart }) => ({
        agentId,
        name,
        state,
        kitIds,
        messages: scopes.includes("messages"),
        live: scopes.includes("live"),
        canStart: canStart === true,
        sharesAnswers: shareAnswers === true,
      })),
      openKitIds: phones.filter((phone) => phone.access !== "off").map((phone) => phone.kitId),
      sharingKitIds: phones.filter((phone) => phone.shareAnswers === true).map((phone) => phone.kitId),
      pinSet,
    };
  }

  /** `GET /v0/integrations`. An older Worker without the route answers 404, and the page shows the catalog only. */
  async listIntegrations(): Promise<IntegrationListResult> {
    const reply = await this.call("GET", "/v0/integrations");
    if (reply.status === 200 && Array.isArray(reply.body.integrations)) {
      const integrations = (reply.body.integrations as unknown[]).map(integrationOf).filter((item): item is IntegrationStatus => item !== null);
      let instances: Record<string, IntegrationStatus[]> | undefined;
      if (isRecord(reply.body.instances)) {
        instances = {};
        for (const [id, rows] of Object.entries(reply.body.instances)) {
          if (Array.isArray(rows)) instances[id] = rows.map(integrationOf).filter((item): item is IntegrationStatus => item !== null);
        }
      }
      let returnAddresses: Record<string, string> | undefined;
      if (isRecord(reply.body.returnAddresses)) {
        returnAddresses = {};
        for (const [id, address] of Object.entries(reply.body.returnAddresses)) if (typeof address === "string") returnAddresses[id] = address;
      }
      return {
        ok: true,
        integrations,
        ...(instances ? { instances } : {}),
        ...(returnAddresses ? { returnAddresses } : {}),
        keyStoreReady: reply.body.keyStoreReady === true,
      };
    }
    if (reply.status === 404) return { ok: false, unavailable: true, message: "This Worker does not have the integrations routes yet." };
    return { ok: false, message: readFailure(reply) };
  }

  /** `POST /v0/integrations/:id/key` `{ apiKey }` or `{ fields }`. Secrets are in this one request body; the dashboard keeps no copy. */
  async saveIntegration(integrationId: string, fields: Record<string, string>): Promise<IntegrationChangeResult> {
    // A one-key integration sends `{ apiKey }`, which Workers from before multi-field set-up also accept.
    const keys = Object.keys(fields);
    const body = keys.length === 1 && keys[0] === "apiKey" ? { apiKey: fields.apiKey } : { fields };
    return this.integrationSaved(await this.call("POST", `/v0/integrations/${encodeURIComponent(integrationId)}/key`, body), fields);
  }

  /** `POST /v0/integrations/:id/add` `{ fields }`: one more SIP line. Secrets are in this one request body only. */
  async addIntegrationInstance(integrationId: string, fields: Record<string, string>): Promise<IntegrationChangeResult> {
    const reply = await this.call("POST", `/v0/integrations/${encodeURIComponent(integrationId)}/add`, { fields });
    if (reply.status === 409 && reply.body.error === "limit_reached") {
      const max = typeof reply.body.max === "number" ? reply.body.max : null;
      return { ok: false, message: `That is ${max ?? "as many as"} can be set up. Remove one to add another. Nothing was saved.` };
    }
    if (reply.status === 404) return { ok: false, message: "This Worker cannot hold more than one of these yet. Nothing was saved." };
    return this.integrationSaved(reply, fields);
  }

  private integrationSaved(reply: Reply, fields: Record<string, string>): IntegrationChangeResult {
    if (reply.status === 503 && reply.body.error === "not_migrated") {
      return { ok: false, message: "This Worker's database needs its latest migrations before this can be saved. Nothing was saved." };
    }
    const done = this.integrationChange(reply, Object.keys(fields).length > 1 ? "Saved." : "Key saved.");
    if (done.ok || reply.status !== 400) return done;
    if (reply.body.error === "invalid_address" && typeof reply.body.problem === "string") {
      return { ok: false, message: `${reply.body.problem} Nothing was saved.` };
    }
    if (reply.body.error === "invalid_fields") return { ok: false, message: "The Worker refused one of those details. Check each field. Nothing was saved." };
    return { ok: false, message: "The Worker refused that key. Paste the whole key, with no spaces. Nothing was saved." };
  }

  /** `POST /v0/integrations/:id/connect`: Google's sign-in address, made for this signed-in owner and this save. */
  async connectIntegration(integrationId: string): Promise<{ ok: true; url: string } | { ok: false; message: string }> {
    const reply = await this.call("POST", `/v0/integrations/${encodeURIComponent(integrationId)}/connect`, {});
    const url = reply.body.url;
    if (reply.status === 200 && typeof url === "string" && url.startsWith("https://accounts.google.com/")) return { ok: true, url };
    if (reply.status === 409) return { ok: false, message: "Save the OAuth client ID and secret first, then connect." };
    if (reply.status === 404) return { ok: false, message: "This Worker cannot connect a Google account yet." };
    return { ok: false, message: this.failureText(reply) };
  }

  async checkIntegration(integrationId: string): Promise<IntegrationChangeResult> {
    return this.integrationChange(await this.call("POST", `/v0/integrations/${encodeURIComponent(integrationId)}/check`, {}), "Checked.");
  }

  async removeIntegrationKey(integrationId: string): Promise<IntegrationChangeResult> {
    return this.integrationChange(await this.call("POST", `/v0/integrations/${encodeURIComponent(integrationId)}/key/delete`, {}), "Key removed.");
  }

  private integrationChange(reply: Reply, message: string): IntegrationChangeResult {
    const integration = reply.status === 200 ? integrationOf(reply.body.integration) : null;
    if (integration) return { ok: true, integration, message };
    if (reply.status === 429) return { ok: false, message: "Too many checks in a minute. Wait a moment and try again. Nothing was changed." };
    if (reply.status === 503) return { ok: false, message: "This Worker has no secret to encrypt saved keys with. Nothing was saved." };
    return { ok: false, message: this.failureText(reply) };
  }

  /**
   * Writes the flow with its texts replaced as one new revision, conditional on the applied revision still being
   * the newest, then publishes it. Refused while step drafts are waiting, so it never publishes someone's unapplied edit.
   */
  async saveFlowTexts(input: FlowTextsInput): Promise<FlowTextsResult> {
    const fresh = await this.refresh();
    if (!fresh.ok) return { ok: false, message: `Nothing was saved. ${this.failureText(fresh.reply)}` };
    const record = this.records.get(input.flowId);
    if (!record) return { ok: false, message: "That flow is not on the Worker. Nothing was saved." };
    if (record.applied.revision !== input.baseRevision) {
      return { ok: false, message: "This flow changed since the page loaded. Nothing was saved. Reload and try again." };
    }
    // Step drafts the page can show are someone's unapplied edits, so they are never published from here. A pending
    // revision with no drafts in it (a save whose publish failed, or the empty revision a copy leaves) can be applied
    // or discarded nowhere else, so this save replaces it rather than stranding the editor.
    if (record.draftRevision !== null && record.drafts.length > 0) {
      return { ok: false, message: "This flow has changes waiting to be applied. Apply or discard them above first. Nothing was saved." };
    }
    const next = withFlowTexts(composeDefinition(record, []), {
      before: input.before,
      after: input.after,
      ...(input.says !== undefined ? { says: input.says } : {}),
      ...(input.ai !== undefined ? { ai: input.ai } : {}),
      ...(input.question !== undefined ? { question: input.question } : {}),
      ...(input.webhooks !== undefined ? { webhooks: input.webhooks } : {}),
      ...(input.thanks !== undefined ? { thanks: input.thanks } : {}),
      ...(input.calendar !== undefined ? { calendar: input.calendar } : {}),
      ...(input.menu !== undefined ? { menu: input.menu } : {}),
    });
    if (!next) return { ok: false, message: "This flow is not a shape the dashboard can change here: words and texts go before Talk to AI or before the call hangs up. Nothing was saved." };
    const prompted = input.agentPrompt === undefined ? next : withAgentPrompt(next, input.agentPrompt);
    if (!prompted) return { ok: false, message: "This flow has no Talk to AI step to hold those instructions. Nothing was saved." };
    const written = await this.call("POST", "/v0/flows", { ...prompted, baseRevision: record.draftRevision ?? record.applied.revision });
    if (written.status === 409) return { ok: false, message: "This flow changed since the page loaded. Nothing was saved. Reload and try again." };
    if (written.status === 400) {
      const codes = Array.isArray(written.body.flowErrors) ? written.body.flowErrors.join(", ") : String(written.body.error ?? "invalid");
      if (codes.includes("emergency_not_configurable_in_flow")) return { ok: false, message: "Emergency numbers are never texted. Nothing was saved." };
      if (codes.includes("invalid_prompt_text")) return { ok: false, message: "The Worker refused the AI's instructions. Use plain text. Nothing was saved." };
      if (codes.includes("invalid_address")) {
        return { ok: false, message: "The Worker refused a webhook address: use a public https:// address, not an IP address or a local name. Nothing was saved." };
      }
      return { ok: false, message: `The Worker refused those changes (${codes}). Nothing was saved.` };
    }
    const revision = typeof written.body.revision === "number" ? written.body.revision : null;
    if (written.status !== 201 || revision === null) return { ok: false, message: `Nothing was saved. ${this.failureText(written)}` };
    const applied = await this.call("POST", `/v0/flows/${encodeURIComponent(input.flowId)}/apply`, { revision });
    if (applied.status !== 200) {
      return {
        ok: false,
        message: `The changes were saved as revision ${revision}, but not published. ${this.failureText(applied)} Save again to publish them, or apply them above if they are listed there.`,
      };
    }
    return { ok: true, revision, message: `Saved and published as revision ${revision}. It applies from the next call.` };
  }

  /**
   * Writes the flow under a new name as one new revision, conditional on the applied revision still being the newest,
   * then publishes it so every phone on the flow shows the name. Refused while step drafts are waiting, like texts.
   */
  async renameFlow(input: RenameFlowInput): Promise<RenameFlowResult> {
    const fresh = await this.refresh();
    if (!fresh.ok) return { ok: false, message: `The flow was not renamed. ${this.failureText(fresh.reply)}` };
    const record = this.records.get(input.flowId);
    if (!record) return { ok: false, message: "That flow is not on the Worker. Nothing was renamed." };
    if (record.applied.revision !== input.baseRevision) {
      return { ok: false, message: "This flow changed since the page loaded. Nothing was renamed. Reload and try again." };
    }
    if (record.draftRevision !== null && (!record.draftUnreadable || record.drafts.length > 0)) {
      return { ok: false, message: "This flow has step drafts waiting. Apply or discard them first. Nothing was renamed." };
    }
    const next = { ...composeDefinition(record, []), name: input.name };
    const written = await this.call("POST", "/v0/flows", { ...next, baseRevision: record.draftRevision ?? record.applied.revision });
    if (written.status === 409) return { ok: false, message: "This flow changed since the page loaded. Nothing was renamed. Reload and try again." };
    if (written.status === 400) {
      const codes = Array.isArray(written.body.flowErrors) ? written.body.flowErrors.join(", ") : String(written.body.error ?? "invalid");
      return { ok: false, message: `The Worker refused that name (${codes}). Nothing was renamed.` };
    }
    const revision = typeof written.body.revision === "number" ? written.body.revision : null;
    if (written.status !== 201 || revision === null) return { ok: false, message: `The flow was not renamed. ${this.failureText(written)}` };
    const applied = await this.call("POST", `/v0/flows/${encodeURIComponent(input.flowId)}/apply`, { revision });
    if (applied.status !== 200) {
      return { ok: false, message: `The new name was saved as revision ${revision}, but not published. ${this.failureText(applied)} Rename again to publish it.` };
    }
    return { ok: true, revision, message: `Renamed to ${input.name}.` };
  }

  async listOperators(): Promise<OperatorListResult> {
    const reply = await this.call("GET", "/v0/operators");
    if (reply.status === 200 && Array.isArray(reply.body.operators)) {
      const operators = (reply.body.operators as unknown[]).map(operatorOf).filter((item): item is OperatorAccount => item !== null);
      return { ok: true, operators };
    }
    if (reply.status === 404) return { ok: false, message: OPERATORS_UNAVAILABLE };
    return { ok: false, message: readFailure(reply) };
  }

  /**
   * `POST /v0/operators`. The Worker applies the setup rules (username pattern, 12 to 128 characters) and refuses a
   * taken username. The password goes in this one request body and is not kept anywhere in the dashboard.
   */
  async addOperator(username: string, password: string): Promise<AddOperatorResult> {
    const nothing = "No operator was added.";
    const reply = await this.call("POST", "/v0/operators", { username, password });
    const operator = reply.status === 201 ? operatorOf(reply.body.operator) : null;
    if (operator) return { ok: true, operator, message: `Added ${operator.username}. They can sign in now with the password you chose.` };
    const code = typeof reply.body.error === "string" ? reply.body.error : "";
    if (reply.status === 401) return { ok: false, error: "signed_out", message: SIGNED_OUT.replace("Nothing was changed.", nothing) };
    if (reply.status === 400) {
      return {
        ok: false,
        error: "invalid_message",
        message: `The Worker refused that username or password. A username is 2 to 64 lowercase letters, digits or underscores, starting with a letter; a password is ${OPERATOR_RULES.passwordMinLength} to ${OPERATOR_RULES.passwordMaxLength} characters. ${nothing}`,
      };
    }
    if (reply.status === 409 && code === "username_taken") return { ok: false, error: "username_taken", message: `Another operator already has that username. ${nothing}` };
    if (reply.status === 409 && code === "operator_limit") return { ok: false, error: "operator_limit", message: `This Worker already has as many operators as it allows. ${nothing}` };
    if (reply.status === 429) return { ok: false, error: "rate_limited", message: `Too many operators added in a short time. Wait a few minutes. ${nothing}` };
    if (reply.status === 404 && code === "not_found") return { ok: false, error: "not_available", message: OPERATORS_UNAVAILABLE };
    if (reply.status >= 200 && reply.status < 300) {
      return { ok: false, error: "adapter_failed", message: "The Worker answered, but not in a form this dashboard reads. Reload to see the operators as they are now." };
    }
    return { ok: false, error: "adapter_failed", message: this.failureText(reply).replace(" Nothing was changed.", ` ${nothing}`) };
  }

  /**
   * `POST /v0/operators/:username/delete`. The Worker refuses removing yourself and removing the last operator, and
   * ends the removed operator's sessions and trusted devices at once.
   */
  async removeOperator(username: string): Promise<RemoveOperatorResult> {
    const nothing = "Nobody was removed.";
    const reply = await this.call("POST", `/v0/operators/${encodeURIComponent(username)}/delete`, {});
    if (reply.status === 200 && reply.body.deleted === true) {
      return { ok: true, username, message: `Removed ${username}. They were signed out everywhere and can no longer sign in.` };
    }
    const code = typeof reply.body.error === "string" ? reply.body.error : "";
    if (reply.status === 401) return { ok: false, error: "signed_out", message: SIGNED_OUT.replace("Nothing was changed.", nothing) };
    if (reply.status === 409 && code === "cannot_delete_self") {
      return { ok: false, error: "cannot_delete_self", message: `You cannot remove the account you are signed in with. Another operator has to do it. ${nothing}` };
    }
    if (reply.status === 409 && code === "last_operator") {
      return { ok: false, error: "last_operator", message: `This is the only operator left, and the Worker always keeps one. ${nothing}` };
    }
    if (reply.status === 404 && reply.body.missing === "operator") {
      return { ok: false, error: "not_found", message: `${username} is not an operator on this Worker any more. ${nothing}` };
    }
    if (reply.status === 404) return { ok: false, error: "not_available", message: OPERATORS_UNAVAILABLE };
    return { ok: false, error: "adapter_failed", message: this.failureText(reply).replace(" Nothing was changed.", ` ${nothing}`) };
  }
}

/** An operator account from the Worker, keeping only the safe fields. Null when the row is malformed. */
function operatorOf(value: unknown): OperatorAccount | null {
  if (!isRecord(value) || typeof value.operatorId !== "string" || typeof value.username !== "string") return null;
  return {
    operatorId: value.operatorId,
    username: value.username,
    createdAt: typeof value.createdAt === "string" ? value.createdAt : null,
    self: value.self === true,
  };
}

const OPERATORS_UNAVAILABLE = "This Worker does not have operator accounts yet. Deploy the current Worker to manage them here.";

/** "A", "A and B", "A, B and C". */
function listOf(names: string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

const CALL_ID = /^call_[0-9a-f]{32}$/;

function isCallLogEntry(value: unknown): value is CallLogEntry {
  if (!isRecord(value) || typeof value.callId !== "string" || !CALL_ID.test(value.callId)) return false;
  return (
    typeof value.startedAt === "number" &&
    typeof value.endedAt === "number" &&
    (value.durationMs === null || typeof value.durationMs === "number") &&
    (value.direction === "in" || value.direction === "out") &&
    (value.kind === "phone" || value.kind === "ai" || value.kind === "in_network" || value.kind === "emergency") &&
    (value.otherParty === null || typeof value.otherParty === "string") &&
    (value.outcome === "answered" || value.outcome === "missed" || value.outcome === "rejected" || value.outcome === "failed") &&
    typeof value.recording === "boolean"
  );
}

/** A call's detail from `GET /v0/calls/:callId`, keeping only well-formed transcript turns. Null when the call itself is malformed. */
function callDetail(body: Record<string, unknown>): CallDetail | null {
  if (!isCallSummary(body)) return null;
  let transcript: CallDetail["transcript"] = null;
  const raw = body.transcript;
  if (isRecord(raw) && Array.isArray(raw.turns)) {
    const turns = (raw.turns as unknown[]).flatMap((turn) =>
      isRecord(turn) && (turn.speaker === "caller" || turn.speaker === "agent") && typeof turn.text === "string" && turn.text.length > 0
        ? [
            {
              speaker: turn.speaker,
              text: turn.text,
              startMs: typeof turn.startMs === "number" && Number.isFinite(turn.startMs) && turn.startMs >= 0 ? turn.startMs : null,
            } as const,
          ]
        : [],
    );
    transcript = { turns, truncated: raw.truncated === true, source: raw.source === "post_call" ? "post_call" : "live" };
  }
  return { callId: body.callId, startedAt: body.startedAt, durationMs: body.durationMs, expiresAt: body.expiresAt, transcript };
}

function isCallSummary(value: unknown): value is CallSummary {
  return (
    isRecord(value) &&
    typeof value.callId === "string" &&
    typeof value.startedAt === "number" &&
    (value.durationMs === null || typeof value.durationMs === "number") &&
    typeof value.expiresAt === "number"
  );
}

/** The file name a `Content-Disposition: attachment` header gives, preferring the UTF-8 `filename*` form. */
function attachmentName(header: string | null): string | null {
  if (!header) return null;
  const extended = header.match(/filename\*=UTF-8''([^;]+)/i);
  if (extended?.[1]) {
    try {
      return cleanName(decodeURIComponent(extended[1]));
    } catch {
      /* Fall through to the plain form. */
    }
  }
  const plain = header.match(/filename="([^"]*)"/i);
  return plain?.[1] ? cleanName(plain[1]) : null;
}

function cleanName(name: string): string | null {
  const cleaned = name.replace(/[\\/\u0000-\u001f]/g, "_").trim();
  return cleaned.length > 0 ? cleaned : null;
}

/** Why a recording read failed. These strings are about the read. They do not say "Nothing was changed." */
const INTEGRATION_STATES: readonly IntegrationState[] = ["not_available", "not_set_up", "server_secret", "saved", "working", "not_working", "unreadable"];

function integrationOf(value: unknown): IntegrationStatus | null {
  if (!isRecord(value) || typeof value.id !== "string") return null;
  const state = INTEGRATION_STATES.find((item) => item === value.state);
  if (!state) return null;
  const text = (field: unknown) => (typeof field === "string" ? field : null);
  let settings: Record<string, string> | null = null;
  if (isRecord(value.settings)) {
    settings = {};
    for (const [name, item] of Object.entries(value.settings)) if (typeof item === "string") settings[name] = item;
  }
  return {
    id: value.id,
    state,
    savedAt: text(value.savedAt),
    checkedAt: text(value.checkedAt),
    problem: text(value.problem),
    usable: value.usable === true,
    settings,
  };
}

function readFailure(reply: Reply): string {
  if (reply.status === 0) return "The Worker did not answer. Check that it is running on this machine.";
  if (reply.status === 401) return "The operator session ended. Sign in again.";
  const code = typeof reply.body.error === "string" ? reply.body.error : "no error code";
  return `The Worker could not finish this read (${reply.status}, ${code}).`;
}

/** A kit's latest `firmware_status` report as the Worker gives it, or null when it has none or it is malformed. */
function isStrength(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100;
}

function firmwareUpdateOf(value: unknown): { version: string; state: string; reason: string | null; at: string } | null {
  if (!isRecord(value) || typeof value.version !== "string" || typeof value.state !== "string" || typeof value.at !== "string") return null;
  return { version: value.version, state: value.state, reason: typeof value.reason === "string" ? value.reason : null, at: value.at };
}

function firmwareBuildOf(raw: unknown): FirmwareBuild | null {
  if (!isRecord(raw)) return null;
  const { version, sizeBytes, sha256, uploadedAt } = raw;
  if (typeof version !== "string" || typeof sizeBytes !== "number" || typeof sha256 !== "string" || typeof uploadedAt !== "string") return null;
  return { version, sizeBytes, sha256, uploadedAt };
}

function alarmOf(raw: unknown): AlarmRow | null {
  if (!isRecord(raw)) return null;
  const { alarmId, kitId, label, time, days, flowId, enabled, nextRingAt, lastRangAt, lastOutcome } = raw;
  if (typeof alarmId !== "string" || typeof kitId !== "string" || typeof label !== "string" || typeof time !== "string") return null;
  if (!Array.isArray(days) || days.some((day) => typeof day !== "number") || typeof enabled !== "boolean") return null;
  const outcomes = ["rang", "busy", "offline", "missed"] as const;
  return {
    alarmId,
    kitId,
    label,
    time,
    days: days as number[],
    flowId: typeof flowId === "string" ? flowId : null,
    enabled,
    nextRingAt: typeof nextRingAt === "string" ? nextRingAt : null,
    lastRangAt: typeof lastRangAt === "string" ? lastRangAt : null,
    lastOutcome: outcomes.find((item) => item === lastOutcome) ?? null,
  };
}
