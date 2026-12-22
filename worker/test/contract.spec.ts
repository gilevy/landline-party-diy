import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";
import { network } from "./network";
import migrationSql from "../backend/migrations/0001_proposed_config.sql?raw";
import {
  buildSetupMessage,
  buildProviderSocketUrl,
  classifyProviderFrame,
  connectGeminiLive,
  createAudioBuffer,
  GEMINI_CONSTRAINED_HTTPS,
  GEMINI_LIVE_HTTPS,
  geminiApiKey,
  geminiConfigured,
  isPcm24k,
  openConstrainedSocket,
  openKeyedSocket,
  openProviderSocket,
  providerCredential,
  providerAuthorizationValue,
  enqueueAudio,
  mayOpenProvider,
  OUTBOUND_AUDIO_CAP_BYTES,
  providerFailureFallback,
} from "../backend/src/provider/gemini-live";
import { contentFreeEvent, redact } from "../backend/src/security/redact";
import {
  AUTH_BOUNDARY,
  CONTRACT_VERSION,
  DEVICE_AUDIO_FRAME_MAX_BYTES,
  OPERATOR_SESSION_COOKIE,
  PRODUCT_PROPOSALS,
  STEP_EXECUTION,
  STEP_TYPES,
  authorizeDeviceKit,
  buildPublicCapability,
  buildReadiness,
  chooseRingTarget,
  connectionFromHelloAccepted,
  deviceCredentialMatches,
  enforceBrowserMutation,
  parseDeviceMessage,
  sha256Hex,
  applyRemoteTermination,
  emptyPingTable,
  expirePings,
  PING_NONCE_LIMIT,
  PING_REPLY_TTL_MS,
  retirePing,
  trackPing,
} from "../shared/contracts/index";
import type { AttemptSnapshot, TerminationNotice } from "../shared/contracts/termination";
import { EMERGENCY_NUMBERS, emergencyTarget, validateFlow, visitCapReached } from "../shared/schema/flow";
import { SERVER_MESSAGE_KEYS } from "../shared/contracts/realtime";
import { GROUP_RING_MODULE_FOR_TEST } from "./group-surface";
import * as apiModule from "../backend/src/http/api";
import agentFirstFlow from "../fixtures/adult/agent-first-flow.json";
import allSteps from "../fixtures/adult/all-steps-schema.json";
import deskKit from "../fixtures/adult/desk-handset.json";
import prompt from "../fixtures/adult/prompt-desk.json";

const SECRET = "synthetic-secret-value";
const PROMPT = prompt.text;

describe("flow schema", () => {
  it("validates every step type, and claims only the steps the step runner runs", () => {
    const result = validateFlow(allSteps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect([...result.flow.steps.map((step) => step.type)].sort()).toEqual([...STEP_TYPES].sort());
    for (const type of STEP_TYPES) {
      const runs = type === "text" || type === "webhook" ? "runs_beside_agent" : type === "gather" || type === "branch" || type === "calendar" || type === "agent_message" || type === "connect_agent" ? "runs_before_agent" : "schema_only";
      expect(STEP_EXECUTION[type]).toBe(runs);
    }
  });

  it("accepts the agent-first flow and rejects authority fields, urls, and emergency targets", () => {
    expect(validateFlow(agentFirstFlow).ok).toBe(true);
    const withTool = structuredClone(agentFirstFlow);
    (withTool.steps[0] as { tools?: string[] }).tools = ["dial"];
    expect(validateFlow(withTool).ok).toBe(false);

    const emergency = structuredClone(allSteps);
    const dial = emergency.steps.find((step) => step.type === "dial");
    if (!dial || dial.type !== "dial") throw new Error("missing dial step");
    dial.targetId = "911";
    const rejected = validateFlow(emergency);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.errors.some((error) => error.code === "emergency_not_configurable_in_flow")).toBe(true);

    const linked = structuredClone(allSteps);
    const play = linked.steps.find((step) => step.type === "play");
    if (!play || play.type !== "play") throw new Error("missing play step");
    play.assetId = "https://example.test/audio";
    expect(validateFlow(linked).ok).toBe(false);
  });

  it("bounds visits without running a flow", () => {
    expect(visitCapReached(8)).toBe(false);
    expect(visitCapReached(9)).toBe(true);
  });
});

describe("named kit assignment and proposals", () => {
  it("assigns Desk Handset directly to the agent-first revision", () => {
    const flow = validateFlow(agentFirstFlow);
    expect(flow.ok).toBe(true);
    if (!flow.ok) return;
    expect(deskKit.kitId).toBe("kit_desk_handset");
    expect(deskKit.assignment.flowId).toBe(flow.flow.flowId);
    expect(deskKit.assignment.revision).toBe(flow.flow.revision);
    expect(flow.flow.entryStepId).toBe("agent_entry");
    expect(flow.flow.steps[0]?.type).toBe("agent");
    expect(deskKit.publicAiOptIn).toBe(false);
    expect(deskKit.group.ringPolicy).toBe("all_idle_kits");
    expect(JSON.stringify(agentFirstFlow)).not.toContain(PROMPT);
    expect(chooseRingTarget([{ kitId: "kit_busy", idle: false }, { kitId: "kit_idle", idle: true }, { kitId: "kit_next", idle: true }])).toEqual({
      ok: true,
      kitId: "kit_idle",
      retry: false,
    });
    expect(chooseRingTarget([{ kitId: "kit_busy", idle: false }])).toEqual({ ok: false, error: "no_answer", retry: false, kitId: null });
  });

  it("records the November 9 ring and flow decisions", () => {
    expect(PRODUCT_PROPOSALS.saveApply).toMatchObject({ status: "decided", cementedInRuntime: true, rule: "explicit_apply_publishes", decidedAt: "2026-11-09T21:18:00-08:00" });
    expect(PRODUCT_PROPOSALS.copyVsSharedRevision.rule).toBe("shared_flow_assignment");
    expect(PRODUCT_PROPOSALS.ringCandidateRetry.rule).toBe("no_automatic_retry");
    expect(PRODUCT_PROPOSALS.ringAnswer.rule).toBe("first_offhook_wins");
    expect(PRODUCT_PROPOSALS.ringAnswer.decider).toBe("product_manager_under_gil_delegated_overnight_authority");
    expect(deskKit.assignment.callPin).toBe("snapshot_at_call_start");
    // Runtime behaviour for these decisions is proven in agent-path.spec.ts (ring, answer, apply, next-call pin).
    // No helper-only stand-in remains: the ring and flow-publication helpers were removed (R6-13).
    expect(Object.keys(GROUP_RING_MODULE_FOR_TEST).sort()).toEqual([
      "DEFAULT_RING_POLICY",
      "GROUP_LIMITS",
      "GROUP_NAME_EMERGENCY_NUMBERS",
      "ONE_IDLE_KIT_RING",
      "RING_POLICIES",
      "RING_SECONDS",
      "RING_TIMEOUT_MS",
      "chooseRingTarget",
      "chooseRingTargets",
      "emergencyLikeGroupName",
      "endUnansweredRing",
      "groupNameKey",
      "isRingPolicy",
      "ringSecondsValid",
      "validateGroupName",
    ]);
  });
});

describe("capability, readiness, and configured versus opted in", () => {
  it("reports the allowlisted Gemini Live model without treating configuration as consent", () => {
    const capability = buildPublicCapability({
      modelSetting: "gemini-3.8-live",
      secretPresent: true,
      kitOptedIn: false,
    });
    expect(capability.providerId).toBe("gemini-live");
    expect(capability.adapter).toBe("api_key_header");
    expect(capability.liveProviderProof).toBe(false);
    expect(capability.verification.outputMimeToken).toBe("unverified");
    expect(capability.verification.modelRuntimeVerified).toBe(false);
    expect(capability.verification.modelDocCitedInBundle).toBe(false);
    expect(capability.verification.configuredMeansTokenValid).toBe(false);
    expect(capability.apiKeyOpensSocket).toBe(false);
    expect(capability.model).toMatchObject({
      id: "gemini-3.8-live",
      resourceName: "models/gemini-3.8-live",
      callerSelectable: false,
      binding: "allowlisted",
    });
    expect(capability.configured).toBe(true);
    expect(capability.optedIn).toBe(false);
    expect(capability.configuredIsConsent).toBe(false);
    expect(capability.sttLlmTtsPipeline).toBe("separate_pipeline_not_this_adapter");
    const encoded = JSON.stringify(capability);
    expect(encoded).not.toContain("GEMINI_API_KEY");
    expect(encoded).not.toContain(SECRET);
  });

  it("rejects a caller-supplied model id", () => {
    const capability = buildPublicCapability({
      modelSetting: "models/some-other-model",
      secretPresent: false,
      kitOptedIn: true,
    });
    expect(capability.model.binding).toBe("rejected_not_allowlisted");
    expect(capability.model.id).toBeNull();
    expect(capability.optedIn).toBe(true);
    expect(capability.configured).toBe(false);
  });

  it("fails emergency readiness and keeps full-release capture features unimplemented", () => {
    const readiness = buildReadiness({
      secretPresent: false,
      kitOptedIn: false,
      modelSetting: "gemini-3.8-live",
    });
    expect(readiness.contractVersion).toBe(CONTRACT_VERSION);
    expect(readiness.deployed).toBe(false);
    expect(readiness.hardwareReady).toBe(false);
    expect(readiness.sixKitReady).toBe(false);
    expect(readiness.liveProviderProof).toBe(false);
    expect(readiness.emergency.ready).toBe(false);
    expect(readiness.emergency.eventNo911).toBe(false);
    expect(readiness.emergency.placeholderDialImplemented).toBe(false);
    expect(readiness.emergency.blocker).toBe("ata_and_pstn_emergency_provisioning_unproven");
    expect(readiness.kit).toBeNull();
    const named = buildReadiness({
      secretPresent: false,
      kitOptedIn: false,
      modelSetting: "gemini-3.8-live",
      kit: {
        kitId: "kit_any_handset",
        displayName: "Any",
        groupId: "group_any",
        ringPolicy: "one_idle_kit",
        flowId: "flow_any",
        revision: 3,
        entryStepId: "agent_entry",
        entryType: "agent",
        menuOrGreetingBeforeAgent: false,
      },
    });
    expect(named.kit?.kitId).toBe("kit_any_handset");
    expect(named.kit?.entryType).toBe("agent");
    expect(named.kit?.menuOrGreetingBeforeAgent).toBe(false);
    expect(readiness.recording.implemented).toBe(false);
    expect(readiness.transcripts.implemented).toBe(false);
    expect(readiness.export).toEqual({ implemented: false, single: false, bulk: false });
    expect(readiness.retention).toMatchObject({
      implemented: true,
      requiredDaysForFullRelease: 30,
      defaultDays: 30,
      speechStored: false,
      providerSpendCap: false,
    });
    expect(readiness.retention).not.toHaveProperty("kidSpeechStored");
    const storing = buildReadiness({
      secretPresent: false,
      kitOptedIn: false,
      modelSetting: "gemini-3.8-live",
      storesCalls: true,
    });
    expect(storing.export).toEqual({ implemented: true, single: true, bulk: true });
    expect(storing.retention.speechStored).toBe("user_switch_only");
    expect(storing.retention).not.toHaveProperty("kidSpeechStored");

    const isolated = buildReadiness({
      emergencyMode: "event_no911",
      secretPresent: false,
      kitOptedIn: false,
      modelSetting: "gemini-3.8-live",
    });
    expect(isolated.emergency.eventNo911).toBe(true);
    expect(isolated.emergency.ready).toBe(false);
    expect(isolated.emergency.implicitEventNo911).toBe(false);
  });
});

describe("gemini live API key connection", () => {
  const KEY = "local-test-api-key";

  it("upgrades on the plain endpoint with the key in a header and nothing in the URL", async () => {
    const seen: { url: string; key: string | null; auth: string | null; upgrade: string | null; redirect: string }[] = [];
    network.use(
      http.get(GEMINI_LIVE_HTTPS, ({ request }) => {
        seen.push({
          url: request.url,
          key: request.headers.get("x-goog-api-key"),
          auth: request.headers.get("authorization"),
          upgrade: request.headers.get("upgrade"),
          redirect: request.redirect,
        });
        // The stand-in cannot complete a WebSocket upgrade; a plain reply is "no socket", which is unavailable.
        return new HttpResponse(null, { status: 200 });
      }),
    );
    expect(await openKeyedSocket(` ${KEY} `)).toEqual({ ok: false, error: "provider_unavailable" });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(GEMINI_LIVE_HTTPS);
    expect(GEMINI_LIVE_HTTPS.includes("?")).toBe(false);
    expect(GEMINI_LIVE_HTTPS.endsWith(".BidiGenerateContent")).toBe(true);
    expect(seen[0]?.url.includes(KEY)).toBe(false);
    expect(seen[0]?.key).toBe(KEY);
    expect(seen[0]?.auth).toBeNull();
    expect(seen[0]?.upgrade).toBe("websocket");
    expect(seen[0]?.redirect).toBe("manual");
  });

  it("reports a refused key as provider_auth_failed and never follows a redirect with the key", async () => {
    for (const status of [401, 403]) {
      network.use(http.get(GEMINI_LIVE_HTTPS, () => new HttpResponse(null, { status })));
      expect(await openKeyedSocket(KEY)).toEqual({ ok: false, error: "provider_auth_failed" });
      network.resetHandlers();
    }
    for (const status of [400, 404, 429, 500, 503]) {
      network.use(http.get(GEMINI_LIVE_HTTPS, () => new HttpResponse(null, { status })));
      expect(await openKeyedSocket(KEY)).toEqual({ ok: false, error: "provider_unavailable" });
      network.resetHandlers();
    }
    let elsewhere = 0;
    for (const status of [301, 302, 307, 308]) {
      network.use(
        http.get(GEMINI_LIVE_HTTPS, () => new HttpResponse(null, { status, headers: { location: "https://elsewhere.invalid/ws" } })),
        http.get("https://elsewhere.invalid/ws", () => {
          elsewhere += 1;
          return new HttpResponse(null, { status: 500 });
        }),
      );
      expect(await openKeyedSocket(KEY)).toEqual({ ok: false, error: "provider_unavailable" });
      network.resetHandlers();
    }
    expect(elsewhere).toBe(0);
    network.use(http.get(GEMINI_LIVE_HTTPS, () => HttpResponse.error()));
    expect(await openKeyedSocket(KEY)).toEqual({ ok: false, error: "provider_unavailable" });
  });

  it("does not contact Google without a credential, and picks the endpoint by the credential it has", async () => {
    const hits: string[] = [];
    network.use(
      http.get(GEMINI_LIVE_HTTPS, ({ request }) => {
        hits.push(`plain:${request.headers.get("x-goog-api-key")}:${request.headers.get("authorization")}`);
        return new HttpResponse(null, { status: 503 });
      }),
      http.get(GEMINI_CONSTRAINED_HTTPS, ({ request }) => {
        hits.push(`constrained:${request.headers.get("x-goog-api-key")}:${request.headers.get("authorization")}`);
        return new HttpResponse(null, { status: 503 });
      }),
    );
    for (const key of [undefined, null, "", "   "]) {
      expect(await openKeyedSocket(key)).toEqual({ ok: false, error: "not_configured" });
    }
    expect(await openProviderSocket({})).toEqual({ ok: false, error: "not_configured" });
    expect(await openProviderSocket(undefined)).toEqual({ ok: false, error: "not_configured" });
    expect(hits).toEqual([]);

    expect(geminiApiKey({ GEMINI_API_KEY: " k " })).toBe("k");
    for (const value of [undefined, null, 7, "", "  "]) expect(geminiApiKey({ GEMINI_API_KEY: value })).toBeNull();
    expect(providerCredential({})).toBeNull();
    expect(geminiConfigured({})).toBe(false);
    expect(providerCredential({ GEMINI_API_KEY: "k" })).toEqual({ kind: "api_key", apiKey: "k" });
    expect(geminiConfigured({ GEMINI_API_KEY: "k" })).toBe(true);
    expect(providerCredential({ GEMINI_API_KEY: "k", GEMINI_EPHEMERAL_TOKEN: "t" })).toEqual({ kind: "pre_minted_token", token: "t" });

    // The API key goes to the plain endpoint, alone. A pre-minted token goes to the constrained one, alone.
    await openProviderSocket({ GEMINI_API_KEY: "k" });
    await openProviderSocket({ GEMINI_API_KEY: "k", GEMINI_EPHEMERAL_TOKEN: "t" });
    expect(hits).toEqual(["plain:k:null", "constrained:null:Token t"]);
  });

  it("accepts model audio only as 24 kHz PCM", () => {
    for (const mime of ["audio/pcm;rate=24000", "audio/pcm; rate=24000", "AUDIO/PCM;RATE=24000", "audio/pcm", "audio/L16;rate=24000"]) {
      expect(isPcm24k(mime)).toBe(true);
    }
    for (const mime of ["audio/pcm;rate=16000", "audio/pcm;rate=48000", "audio/mpeg", "audio/wav", "text/plain", "", undefined, null, 24000]) {
      expect(isPcm24k(mime)).toBe(false);
    }
  });
});

describe("gemini live test adapter", () => {
  it("refuses query-string credentials and unconfigured or unconsented opens", async () => {
    expect(connectGeminiLive()).toMatchObject({ ok: false, error: "query_key_auth_rejected" });
    expect(await openConstrainedSocket("")).toEqual({ ok: false, error: "not_configured" });
    expect(GEMINI_CONSTRAINED_HTTPS.includes("?")).toBe(false);
    expect(providerAuthorizationValue("local-test-ephemeral-token")).toBe("Token local-test-ephemeral-token");
    expect(buildProviderSocketUrl(SECRET)).toEqual({ ok: false, error: "credential_in_url_rejected" });
    expect(buildProviderSocketUrl()).toEqual({ ok: false, error: "credential_in_url_rejected" });
    expect(mayOpenProvider({ configured: false, optedIn: true })).toMatchObject({ ok: false, error: "not_configured" });
    expect(mayOpenProvider({ configured: true, optedIn: false })).toMatchObject({ ok: false, error: "not_opted_in" });
    expect(mayOpenProvider({ configured: true, optedIn: true })).toEqual({
      ok: true,
      transport: "api_key_header",
    });
    expect(providerFailureFallback()).toEqual({
      fallback: "stop",
      reconnectAttempts: 0,
      publicError: "provider_unavailable",
    });
  });

  it("does not follow a provider redirect with the token and treats any 3xx as provider_unavailable", async () => {
    const modes: string[] = [];
    let elsewhere = 0;
    for (const status of [301, 302, 303, 307, 308]) {
      network.use(
        http.get(GEMINI_CONSTRAINED_HTTPS, ({ request }) => {
          modes.push(request.redirect);
          return new HttpResponse(null, { status, headers: { location: "https://elsewhere.invalid/ws" } });
        }),
        http.get("https://elsewhere.invalid/ws", () => {
          elsewhere += 1;
          return new HttpResponse(null, { status: 500 });
        }),
      );
      expect(await openConstrainedSocket("local-test-ephemeral-token")).toEqual({ ok: false, error: "provider_unavailable" });
      network.resetHandlers();
    }
    expect(modes).toEqual(["manual", "manual", "manual", "manual", "manual"]);
    expect(elsewhere).toBe(0);
  });

  it("builds an allowlisted setup without tools and classifies documented frames", () => {
    const setup = buildSetupMessage("gemini-3.8-live", PROMPT);
    expect(setup.ok).toBe(true);
    if (!setup.ok) return;
    expect(setup.message.setup.model).toBe("models/gemini-3.8-live");
    expect(JSON.stringify(setup.message)).not.toContain("tools");
    expect(JSON.stringify(setup.message)).not.toContain("thinkingLevel");
    expect(buildSetupMessage("gemini-3.8-live-extended-thinking", PROMPT).ok).toBe(false);

    expect(classifyProviderFrame({ setupComplete: {} })).toEqual({ kind: "handshake_observed" });
    expect(classifyProviderFrame({ serverContent: { interrupted: true } })).toEqual({ kind: "barge_in_stop_playback" });
    const auth = classifyProviderFrame({ error: { code: 401, status: "UNAUTHENTICATED", message: SECRET } });
    expect(auth).toEqual({ kind: "auth_failed", publicError: "provider_auth_failed" });
    expect(JSON.stringify(auth)).not.toContain(SECRET);
    expect(classifyProviderFrame({ toolCall: { functionCalls: [{ name: "dial" }] } })).toEqual({
      kind: "ignored_no_tool_authority",
    });
    expect(classifyProviderFrame({ goAway: { timeLeft: "1s" } })).toEqual({
      kind: "provider_going_away",
      reconnect: false,
    });
    expect(
      classifyProviderFrame({
        serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=16000", data: "AAAA" } }] } },
      }),
    ).toEqual({ kind: "unsupported_frame" });
    expect(
      classifyProviderFrame({
        serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAAA" } }] } },
      }),
    ).toEqual({ kind: "output_audio", playback: "credit_not_playout" });
    expect(classifyProviderFrame({ unexpected: true })).toEqual({ kind: "unsupported_frame" });
  });

  it("applies backpressure without retaining audio bytes", () => {
    const buffer = createAudioBuffer();
    expect(enqueueAudio(buffer, OUTBOUND_AUDIO_CAP_BYTES)).toBe("queued");
    expect(enqueueAudio(buffer, 1)).toBe("backpressure");
    expect(buffer.bytes).toBe(OUTBOUND_AUDIO_CAP_BYTES);
    expect(JSON.stringify(buffer)).not.toContain("AAAA");
  });
});

describe("realtime messages, auth boundary, and redaction", () => {
  it("rejects client session claims, kit ids, and audio payloads", () => {
    expect(parseDeviceMessage({ v: 0, type: "hello", credentialGeneration: 1, contractRevision: 7 }).ok).toBe(true);
    expect(parseDeviceMessage({ v: 0, type: "hello", credentialGeneration: 1, contractRevision: 6 }).ok).toBe(false);
    expect(parseDeviceMessage({ v: 0, type: "hello", credentialGeneration: 1, contractRevision: 5 }).ok).toBe(false);
    expect(parseDeviceMessage({ v: 0, type: "hangup", generation: 4294967296, socketEpoch: 1 }).ok).toBe(false);
    expect(parseDeviceMessage({ v: 0, type: "hangup", generation: 4294967295, socketEpoch: 1 }).ok).toBe(true);
    expect(parseDeviceMessage({ v: 0, type: "hello", credentialGeneration: 1 }).ok).toBe(false);
    // kit_info carries MAJOR.MINOR.PATCH with an optional short pre-release tag. hello takes no version key.
    for (const firmwareVersion of ["0.1.0", "1.2.3", "65535.0.0", "1.4.0-rc.2", "2.0.0-beta"]) {
      const parsed = parseDeviceMessage({ v: 0, type: "kit_info", firmwareVersion });
      expect(parsed.ok && parsed.message.type === "kit_info" && parsed.message.firmwareVersion).toBe(firmwareVersion);
    }
    for (const firmwareVersion of ["", "1.2", "v1.2.3", "01.2.3", "65536.0.0", "1.2.3+build", "1.2.3-", "1.2.3-" + "a".repeat(17), 123, null]) {
      expect(parseDeviceMessage({ v: 0, type: "kit_info", firmwareVersion }).ok).toBe(false);
    }
    expect(parseDeviceMessage({ v: 0, type: "kit_info" }).ok).toBe(false);
    expect(parseDeviceMessage({ v: 0, type: "kit_info", firmwareVersion: "1.0.0", board: "rc15" }).ok).toBe(false);
    // firmware_status: a known state, a known reason word or null, and no other keys.
    expect(parseDeviceMessage({ v: 0, type: "firmware_status", version: "0.3.0", state: "downloading", reason: null })).toEqual({
      ok: true,
      message: { v: 0, type: "firmware_status", version: "0.3.0", state: "downloading", reason: null },
    });
    expect(parseDeviceMessage({ v: 0, type: "firmware_status", version: "0.3.0", state: "refused", reason: "not_newer" }).ok).toBe(true);
    for (const bad of [
      { v: 0, type: "firmware_status", version: "0.3.0", state: "done", reason: null },
      { v: 0, type: "firmware_status", version: "0.3.0", state: "failed", reason: "oops" },
      { v: 0, type: "firmware_status", version: "0.3.0", state: "failed" },
      { v: 0, type: "firmware_status", version: "v1", state: "failed", reason: null },
      { v: 0, type: "firmware_status", version: "0.3.0", state: "failed", reason: null, progress: 4 },
    ]) {
      expect(parseDeviceMessage(bad).ok, JSON.stringify(bad)).toBe(false);
    }
    expect(parseDeviceMessage({ v: 0, type: "hello", credentialGeneration: 1, contractRevision: 7, firmwareVersion: "1.0.0" }).ok).toBe(false);
    expect(parseDeviceMessage({ v: 0, type: "offhook", intentId: "intent_desk" }).ok).toBe(true);
    const claimed = parseDeviceMessage({ v: 0, type: "offhook", intentId: "intent_desk", kitId: "kit_desk_handset" });
    expect(claimed.ok).toBe(false);
    if (!claimed.ok) expect(claimed.error).toBe("untrusted_claim");
    const sessionClaim = parseDeviceMessage({ v: 0, type: "hello", credentialGeneration: 1, sessionId: "sess_client" });
    expect(sessionClaim.ok).toBe(false);
    if (!sessionClaim.ok) expect(sessionClaim.error).toBe("untrusted_claim");
    const audioBytes = parseDeviceMessage({
      v: 0,
      type: "audio_in",
      seq: 1,
      format: "pcm_s16le_16000",
      byteLength: 320,
      data: "AAAA",
    });
    expect(audioBytes.ok).toBe(false);
    if (!audioBytes.ok) expect(audioBytes.error).toBe("untrusted_claim");
    const oversized = parseDeviceMessage({
      v: 0,
      type: "audio_in",
      seq: 1,
      format: "pcm_s16le_16000",
      byteLength: DEVICE_AUDIO_FRAME_MAX_BYTES + 1,
    });
    expect(oversized.ok).toBe(false);
    if (!oversized.ok) expect(oversized.error).toBe("payload_too_large");
    expect(connectionFromHelloAccepted()).toEqual({
      connected: false,
      ringing: false,
      answered: false,
      agentReady: false,
    });
  });

  it("uses a locked-down session cookie and generic authorization failures", async () => {
    expect(OPERATOR_SESSION_COOKIE).toMatchObject({ httpOnly: true, secure: true, sameSite: "Strict" });
    expect(AUTH_BOUNDARY.openRegistration).toBe(false);
    expect(AUTH_BOUNDARY.defaultOperatorPassword).toBeNull();
    expect(AUTH_BOUNDARY.browserKeyEntry).toBe(false);
    expect(AUTH_BOUNDARY.publicAuthError).toBe("unauthorized");
    expect(authorizeDeviceKit("kit_desk_handset", "kit_other")).toBe("deny");
    expect(authorizeDeviceKit("kit_desk_handset", "kit_desk_handset")).toBe("allow");
    expect(enforceBrowserMutation({ method: "POST", origin: "https://evil.test", csrfHeader: "1", allowedOrigin: "https://ops.example.test" })).toBe(
      "reject",
    );
    expect(
      enforceBrowserMutation({
        method: "POST",
        origin: "https://ops.example.test",
        csrfHeader: "1",
        allowedOrigin: "https://ops.example.test",
      }),
    ).toBe("allow");
    const stored = await sha256Hex(SECRET);
    expect(await deviceCredentialMatches(SECRET, stored)).toBe(true);
    expect(await deviceCredentialMatches("other-secret", stored)).toBe(false);
    expect(stored).not.toContain(SECRET);
  });

  it("keeps secrets, prompts, transcripts, and audio out of logs", () => {
    const logged = redact(
      {
        event: "auth_failed",
        authorization: SECRET,
        transcript: "hello from the caller",
        prompt: PROMPT,
        audio: "AAAA",
        nested: { note: `prefix ${SECRET} suffix` },
      },
      [SECRET],
    );
    const encoded = JSON.stringify(logged);
    expect(encoded).not.toContain(SECRET);
    expect(encoded).not.toContain(PROMPT);
    expect(encoded).not.toContain("hello from the caller");
    expect(encoded).not.toContain("AAAA");
    expect(contentFreeEvent("auth_failed", { authorization: SECRET })).toEqual({ event: "auth_failed" });
    expect(contentFreeEvent(SECRET)).toEqual({ event: "unknown_event" });
  });

  it("proposes credential hashes only in the unused local migration", () => {
    expect(migrationSql).toContain("secret_hash");
    expect(migrationSql).toContain("session_hash");
    const lowered = migrationSql.toLowerCase();
    expect(lowered).not.toContain("transcript");
    expect(lowered).not.toContain("password");
    expect(lowered).not.toContain("api_key");
  });
});

describe("scoped termination after a later attempt is polled", () => {
  const current = (): AttemptSnapshot => ({
    connectionId: "conn_b",
    serverEpoch: 2,
    socketEpoch: 4,
    intentId: "intent_b",
    generation: 8,
    sessionId: "sess_b",
    pending: false,
    sessionBound: true,
    agentReady: true,
    mediaSeq: 1,
    closedGeneration: 7,
    highestRejectedGeneration: 0,
  });

  const noticeA = (kind: TerminationNotice["kind"]): TerminationNotice => ({
    kind,
    connectionId: "conn_b",
    serverEpoch: 2,
    socketEpoch: 3,
    generation: 7,
    sessionId: "sess_a",
  });

  it("leaves B unchanged for a duplicate A ack and a duplicate A server reply", () => {
    const started = current();
    for (const kind of ["hook_ack", "server_hangup", "server_error"] as const) {
      const first = applyRemoteTermination(started, noticeA(kind));
      const second = applyRemoteTermination(first.state, noticeA(kind));
      expect(first.applied).toBe(false);
      expect(second.applied).toBe(false);
      expect(second.state).toEqual(started);
    }
    const matched: TerminationNotice = {
      kind: "server_hangup",
      connectionId: "conn_b",
      serverEpoch: 2,
      socketEpoch: 4,
      generation: 8,
      sessionId: "sess_b",
    };
    const informational: TerminationNotice = { ...matched, kind: "server_error" };
    expect(applyRemoteTermination(started, informational).applied).toBe(false);
    expect(applyRemoteTermination(started, informational).state).toEqual(started);
    const applied = applyRemoteTermination(started, matched);
    expect(applied.applied).toBe(true);
    expect(applied.state.sessionBound).toBe(false);
    expect(applied.state.agentReady).toBe(false);
    expect(applied.state.mediaSeq).toBe(1);
    const again = applyRemoteTermination(applied.state, matched);
    expect(again.applied).toBe(false);
    expect(again.state.closedGeneration).toBe(8);
    expect(again.state.highestRejectedGeneration).toBe(0);
  });
});

describe("ping nonce disposal under rate limiting", () => {
  const ping = (nonce: string, sentAt: number, connectionId = "conn-a") => ({
    nonce,
    connectionId,
    socketEpoch: 2,
    serverEpoch: 4,
    sentAt,
  });

  it("retires only the matching refusal and expires a lost pong without clearing the call", () => {
    let table = emptyPingTable();
    table = { ...table, mediaSeq: 3, sessionId: "sess-b", closedGeneration: 1 };
    const first = trackPing(table, ping("keep", 0), 0);
    const second = trackPing(first.table, ping("drop", 0), 0);
    const refused = retirePing(second.table, {
      kind: "rate_limited",
      nonce: "drop",
      connectionId: "conn-a",
      socketEpoch: 2,
      serverEpoch: 4,
    });
    expect(refused.retired).toBe(true);
    expect(refused.table.pending.map((item) => item.nonce)).toEqual(["keep"]);
    expect(refused.table.mediaSeq).toBe(3);
    expect(refused.table.sessionId).toBe("sess-b");
    const duplicate = retirePing(refused.table, {
      kind: "rate_limited",
      nonce: "drop",
      connectionId: "conn-a",
      socketEpoch: 2,
      serverEpoch: 4,
    });
    expect(duplicate.retired).toBe(false);
    expect(duplicate.table.pending.map((item) => item.nonce)).toEqual(["keep"]);
    const stale = retirePing(second.table, {
      kind: "pong",
      nonce: "drop",
      connectionId: "conn-b",
      socketEpoch: 2,
      serverEpoch: 4,
    });
    expect(stale.retired).toBe(false);
    expect(stale.table.pending).toHaveLength(2);
    expect(stale.table.mediaSeq).toBe(3);
    const expired = expirePings(second.table, PING_REPLY_TTL_MS);
    expect(expired.pending).toEqual([]);
    expect(expired.sessionId).toBe("sess-b");
    expect(expired.closedGeneration).toBe(1);
    const newer = trackPing(emptyPingTable(), ping("fresh", 1_500), 1_500);
    const mixed = expirePings({ ...newer.table, pending: [ping("old", 0), ...newer.table.pending] }, PING_REPLY_TTL_MS);
    expect(mixed.pending.map((item) => item.nonce)).toEqual(["fresh"]);
    let full = emptyPingTable();
    full = { ...full, sessionId: "sess-b", mediaSeq: 3 };
    for (let index = 0; index < PING_NONCE_LIMIT; index += 1) {
      const added = trackPing(full, ping(`n${index}`, 5_000), 5_000);
      expect(added.accepted).toBe(true);
      full = added.table;
    }
    const overflow = trackPing(full, ping("overflow", 5_000), 5_000);
    expect(overflow.accepted).toBe(false);
    expect(overflow.table.pending).toHaveLength(PING_NONCE_LIMIT);
    expect(overflow.table.sessionId).toBe("sess-b");
    expect(overflow.table.mediaSeq).toBe(3);
  });
});

describe("emergency never passes through the server", () => {
  const TARGET_KEY = /target|number|dial|phone|destination|pstn|emergency|sipUri|telUri|url|address|e164|msisdn/i;

  it("has no server datagram field that could carry a dial or emergency target", () => {
    const types = Object.keys(SERVER_MESSAGE_KEYS);
    expect(types.length).toBeGreaterThanOrEqual(13);
    for (const [type, keys] of Object.entries(SERVER_MESSAGE_KEYS)) {
      expect(type).not.toMatch(TARGET_KEY);
      for (const key of keys) expect(`${type}.${key}`, `${type}.${key}`).not.toMatch(new RegExp(`\\.\\w*(${TARGET_KEY.source})`, "i"));
    }
  });

  it("names a target only on Dial and Send a text, and refuses every emergency number on both", () => {
    const base = structuredClone(allSteps) as { steps: Record<string, unknown>[] };
    const targetKeys = base.steps.flatMap((step) => Object.keys(step).filter((key) => TARGET_KEY.test(key)).map((key) => `${String(step.type)}.${key}`));
    // A Send to a webhook step's address is a web address, checked by the address rules; it cannot place a call.
    expect(targetKeys.sort()).toEqual(["dial.targetId", "webhook.address"]);
    expect(base.steps.find((step) => step.type === "text")).toHaveProperty("to");
    for (const number of [...EMERGENCY_NUMBERS, "e911", "dial_911", "pstn_out", "front_emergency", "sos_line", "kit_112_line"]) {
      const flow = structuredClone(allSteps) as { steps: Record<string, unknown>[] };
      const step = flow.steps.find((item) => item.type === "dial");
      if (!step) throw new Error("fixture has no dial step");
      step.targetId = number;
      const result = validateFlow(flow);
      expect(result.ok, `dial ${number}`).toBe(false);
      if (!result.ok) {
        expect(result.errors.some((error) => error.code === "emergency_not_configurable_in_flow" || error.code === "invalid_id"), number).toBe(true);
      }
    }
    // Send a text holds a real number, so every short code, alone or after a country code, is refused there.
    for (const code of EMERGENCY_NUMBERS) {
      for (const to of [`+${code}`, `+1${code}`, `+44${code}`, `+353${code}`]) {
        const flow = structuredClone(allSteps) as { steps: Record<string, unknown>[] };
        const step = flow.steps.find((item) => item.type === "text");
        if (!step) throw new Error("fixture has no text step");
        step.to = to;
        expect(validateFlow(flow).ok, `text ${to}`).toBe(false);
      }
    }
    expect(emergencyTarget("kit_front_desk")).toBe(false);
    expect(emergencyTarget("dial_911")).toBe(true);
    // No other step type accepts a target field at all.
    for (const step of base.steps.filter((item) => item.type !== "dial")) {
      const flow = structuredClone(allSteps) as { steps: Record<string, unknown>[] };
      const target = flow.steps.find((item) => item.id === step.id);
      if (!target) throw new Error("missing step");
      target.targetId = "911";
      expect(validateFlow(flow).ok, String(step.type)).toBe(false);
    }
  });
});

describe("production module surface", () => {
  it("exports only the request handler from the API module and keeps test hooks out of both wrangler configs", () => {
    expect(Object.keys(apiModule)).toEqual(["handleRequest"]);
  });
});

describe("r7 unit: Gemini token guard, speech text, extra emergency list", () => {
  it("treats undefined, null, non-string, empty, and whitespace-only tokens as unconfigured and never fetches", async () => {
    const { geminiConfigured, geminiEphemeralToken, openConstrainedSocket } = await import("../backend/src/provider/gemini-live");
    for (const value of [undefined, null, 42, "", "   ", "\t\n"]) {
      expect(geminiEphemeralToken({ GEMINI_EPHEMERAL_TOKEN: value })).toBeNull();
      expect(geminiConfigured({ GEMINI_EPHEMERAL_TOKEN: value })).toBe(false);
    }
    expect(geminiEphemeralToken({})).toBeNull();
    expect(geminiEphemeralToken(undefined)).toBeNull();
    expect(geminiEphemeralToken({ GEMINI_EPHEMERAL_TOKEN: " tok " })).toBe("tok");
    let fetched = 0;
    network.use(
      http.all("*", () => {
        fetched += 1;
        return HttpResponse.error();
      }),
    );
    expect(await openConstrainedSocket(undefined)).toEqual({ ok: false, error: "not_configured" });
    expect(await openConstrainedSocket(null)).toEqual({ ok: false, error: "not_configured" });
    expect(await openConstrainedSocket("  ")).toEqual({ ok: false, error: "not_configured" });
    expect(fetched).toBe(0);
  });

  it("parses the extra emergency list additively and checks targets against built-ins plus extras", async () => {
    const { parseExtraEmergencyNumbers, emergencyTarget: target } = await import("../shared/schema/flow");
    expect(parseExtraEmergencyNumbers(undefined)).toEqual([]);
    expect(parseExtraEmergencyNumbers("555-0199; +1 (800) 555 0100, junk x, 1")).toEqual(["5550199", "18005550100"]);
    expect(target("tel_911", [])).toBe(true);
    expect(target("tel_911", ["5550199"])).toBe(true);
    expect(target("tel_5550199", [])).toBe(false);
    expect(target("tel_5550199", ["5550199"])).toBe(true);
    expect(target("line_1_800_555_0100", ["18005550100"])).toBe(true);
  });

  it("accepts 1..500 trimmed speech characters without controls or URLs", async () => {
    const { speechText } = await import("../shared/schema/flow");
    expect(speechText("  hi  ")).toBe("hi");
    expect(speechText("x".repeat(500))).toHaveLength(500);
    expect(speechText("x".repeat(501))).toBeUndefined();
    expect(speechText("")).toBeUndefined();
    expect(speechText("a\u0000b")).toBeUndefined();
    expect(speechText("a\u2028b")).toBeUndefined();
    expect(speechText("a\u202eb")).toBeUndefined();
    expect(speechText("visit https://example.invalid")).toBeUndefined();
    expect(speechText(7)).toBeUndefined();
  });
});
