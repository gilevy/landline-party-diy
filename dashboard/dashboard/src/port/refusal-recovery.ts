import type { RefreshOutcome } from "@/load-context";
import {
  NOT_SHARED_MESSAGE,
  PHONE_GONE,
  PHONE_ON_ANOTHER,
  SHARE_SET_CHANGED,
} from "./flow-share";
import type { DashboardSnapshot, FlowRevision, ForkFlowResult, KitRow } from "./types";

/** Shown when this phone is alone and the page has no Apply control. */
export const ALONE_ON_FLOW = "This phone is the only one on this flow.";

/** A fork was refused, and the fresh list still shows other phones, so there is no Apply control. */
export const COPY_REFUSED = "This phone's copy was refused. Nothing was changed.";

export const PHONES_NOT_REREAD = "The phones could not be re-read. Nothing was changed.";

export type SharingRefusal =
  | { kind: "not_shared" }
  | { kind: "not_found" }
  | { kind: "fork_conflict"; currentFlowId: string | null }
  | { kind: "share_changed" }
  | { kind: "assignment" };

export interface SharingRecovery {
  /** The phone list was read after the refusal. */
  refreshed: boolean;
  phone: KitRow | null;
  /** Other phones on this flow, from that read. */
  others: KitRow[];
  /** Close dialogs that were listing the previous phones. */
  closeDialogs: boolean;
  /** Keep the dialog, built from `others`. */
  rebuild: boolean;
  /**
   * The one control to show when this phone is now alone and there is something to apply.
   * Null when no Apply control should exist, and the message must not tell the user to apply.
   */
  applyLabel: string | null;
  /** The same fork must not be sent again. */
  blockJust: boolean;
  blockedForkKey: string | null;
  /** Shown while the dialog that names the control is open. */
  message: string;
  /** Left on the page once that dialog closes, so the text matches the controls still there. */
  closedMessage: string;
  /** The fresh read says this phone left the flow. The editor goes to the phone page. */
  leave: boolean;
}

/** Identity of one fork. A later send with the same key is the request the server already refused. */
export function forkAttemptKey(input: {
  kitId: string;
  sourceFlowId: string;
  baseRevision: number;
  sourceDraftRevision: number | null;
  definition: FlowRevision;
}): string {
  const steps = input.definition.steps.map((step) => ({
    id: step.id,
    type: step.type,
    prompt: "promptText" in step ? step.promptText ?? "" : "",
    label: "label" in step ? ((step as { label?: string }).label ?? "") : "",
  }));
  return JSON.stringify({
    kitId: input.kitId,
    sourceFlowId: input.sourceFlowId,
    baseRevision: input.baseRevision,
    sourceDraftRevision: input.sourceDraftRevision,
    name: input.definition.name,
    steps,
  });
}

/** True when this send is not the fork the server just refused. */
export function forkInputsChanged(refusedKey: string | null, nextKey: string): boolean {
  return refusedKey === null || refusedKey !== nextKey;
}

export function sharingRefusalOf(result: Extract<ForkFlowResult, { ok: false }>): SharingRefusal | null {
  if (result.error === "not_shared" || result.error === "not_found") return { kind: result.error };
  if (result.error === "fork_conflict") return { kind: "fork_conflict", currentFlowId: result.currentFlowId };
  return null;
}

function phonesOnFlow(snapshot: DashboardSnapshot, flowId: string, kitId: string): { phone: KitRow | null; others: KitRow[] } {
  const phone = snapshot.kits.find((kit) => kit.kitId === kitId) ?? null;
  const onFlow = phone !== null && phone.flowId === flowId;
  const others = onFlow ? snapshot.kits.filter((kit) => kit.flowId === flowId && kit.kitId !== kitId) : [];
  return { phone, others };
}

function empty(message: string, refusedForkKey: string | null, refreshed: boolean): SharingRecovery {
  return {
    refreshed,
    phone: null,
    others: [],
    closeDialogs: true,
    rebuild: false,
    applyLabel: null,
    blockJust: true,
    blockedForkKey: refusedForkKey,
    message,
    closedMessage: message === NOT_SHARED_MESSAGE ? ALONE_ON_FLOW : message,
    leave: false,
  };
}

/** The sentence to keep once the dialog closes. "Apply it to this phone" needs the Apply control. */
export function messageWhenDialogCloses(message: string): string {
  return message === NOT_SHARED_MESSAGE ? ALONE_ON_FLOW : message;
}

/**
 * Decides what every phone-list dialog does after a refusal that can change who shares a flow.
 * `outcome` is a read taken after the refusal. Callers render `others` and `applyLabel` and do not keep the old list.
 */
export function planSharingRecovery(input: {
  outcome: RefreshOutcome;
  kitId: string;
  flowId: string;
  refusal: SharingRefusal;
  /** A saved draft or unsaved editor text can be published. */
  canApply: boolean;
  /** The editor still has typed text, so the control saves before it applies. */
  unsaved: boolean;
  phoneName: string;
  refusedForkKey: string | null;
  describedMessage: string;
}): SharingRecovery {
  if (input.outcome.outcome !== "ok") return empty(PHONES_NOT_REREAD, input.refusedForkKey, false);
  const { phone, others } = phonesOnFlow(input.outcome.snapshot, input.flowId, input.kitId);
  const base = {
    refreshed: true,
    phone,
    others,
    blockedForkKey: input.refusedForkKey,
  };

  function done(plan: Omit<SharingRecovery, "closedMessage">): SharingRecovery {
    return { ...plan, closedMessage: messageWhenDialogCloses(plan.message) };
  }

  if (input.refusal.kind === "assignment") {
    return done({
      ...base,
      closeDialogs: false,
      rebuild: true,
      applyLabel: null,
      blockJust: false,
      blockedForkKey: null,
      message: input.describedMessage,
      leave: false,
    });
  }

  if (input.refusal.kind === "not_found") {
    if (!phone) {
      return done({ ...base, others: [], closeDialogs: true, rebuild: false, applyLabel: null, blockJust: true, message: input.describedMessage || PHONE_GONE, leave: true });
    }
    return done({ ...base, closeDialogs: false, rebuild: true, applyLabel: null, blockJust: true, message: input.describedMessage || PHONE_GONE, leave: false });
  }

  if (input.refusal.kind === "fork_conflict") {
    const left = phone === null || phone.flowId !== input.flowId;
    return done({
      ...base,
      others: left ? [] : others,
      closeDialogs: true,
      rebuild: false,
      applyLabel: null,
      blockJust: true,
      message: left ? input.describedMessage || PHONE_ON_ANOTHER : input.describedMessage,
      leave: left,
    });
  }

  if (input.refusal.kind === "share_changed") {
    return done({
      ...base,
      closeDialogs: false,
      rebuild: true,
      applyLabel: null,
      blockJust: false,
      blockedForkKey: null,
      message: SHARE_SET_CHANGED,
      leave: false,
    });
  }

  const alone = phone !== null && phone.flowId === input.flowId && others.length === 0;
  if (alone && input.canApply) {
    const applyLabel = input.unsaved ? `Save and apply to ${input.phoneName}` : `Apply to ${input.phoneName}`;
    return done({ ...base, closeDialogs: false, rebuild: true, applyLabel, blockJust: true, message: NOT_SHARED_MESSAGE, leave: false });
  }
  if (alone) {
    return done({
      ...base,
      closeDialogs: true,
      rebuild: false,
      applyLabel: null,
      blockJust: true,
      message: `${ALONE_ON_FLOW} Nothing was changed.`,
      leave: false,
    });
  }
  return done({ ...base, closeDialogs: false, rebuild: true, applyLabel: null, blockJust: true, message: COPY_REFUSED, leave: false });
}

/** Refetch, then decide the dialog from that snapshot. Unsaved editor text is the caller's state and is not touched. */
export async function recoverSharingRefusal(
  reload: () => Promise<RefreshOutcome>,
  input: Omit<Parameters<typeof planSharingRecovery>[0], "outcome">,
): Promise<SharingRecovery> {
  return planSharingRecovery({ ...input, outcome: await reload() });
}
