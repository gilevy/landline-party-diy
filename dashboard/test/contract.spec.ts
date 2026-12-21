import { describe, expect, it } from "vitest";
import migrationSql from "../backend/migrations/0001_proposed_config.sql?raw";
import {
  buildSetupMessage,
  buildProviderSocketUrl,
  classifyProviderFrame,
  connectGeminiLive,
  createAudioBuffer,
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
} from "../shared/contracts/index";
import { validateFlow, visitCapReached } from "../shared/schema/flow";
import agentFirstFlow from "../fixtures/adult/agent-first-flow.json";
import allSteps from "../fixtures/adult/all-steps-schema.json";
import deskKit from "../fixtures/adult/desk-handset.json";
import prompt from "../fixtures/adult/prompt-desk.json";

const SECRET = "synthetic-secret-value";
const PROMPT = prompt.text;

describe("flow schema", () => {
  it("validates all six step types without claiming they execute", () => {
    const result = validateFlow(allSteps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect([...result.flow.steps.map((step) => step.type)].sort()).toEqual([...STEP_TYPES].sort());
    for (const type of STEP_TYPES) {
      expect(STEP_EXECUTION[type]).toBe("schema_only");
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
    expect(deskKit.group.ringPolicy).toBe("one_idle_kit");
    expect(JSON.stringify(agentFirstFlow)).not.toContain(PROMPT);
    expect(chooseRingTarget()).toEqual({ ok: false, error: "ring_retry_semantics_unresolved" });
  });

  it("leaves save/apply and copy-versus-reference reversible and uncemented", () => {
    expect(PRODUCT_PROPOSALS.saveApply.cementedInRuntime).toBe(false);
    expect(PRODUCT_PROPOSALS.copyVsSharedRevision.cementedInRuntime).toBe(false);
    expect(PRODUCT_PROPOSALS.ringCandidateRetry.reversible).toBe(true);
    expect(PRODUCT_PROPOSALS.ringAnswer.reversible).toBe(true);
    expect(deskKit.assignment.callPin).toBe("snapshot_at_call_start");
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
    expect(capability.adapter).toBe("test_only_not_a_live_client");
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
    expect(readiness.namedKit.entryType).toBe("agent");
    expect(readiness.namedKit.menuOrGreetingBeforeAgent).toBe(false);
    expect(readiness.recording.implemented).toBe(false);
    expect(readiness.transcripts.implemented).toBe(false);
    expect(readiness.export).toEqual({ implemented: false, single: false, bulk: false });
    expect(readiness.retention).toMatchObject({ implemented: false, requiredDaysForFullRelease: 30, defaultDays: null });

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

describe("gemini live test adapter", () => {
  it("refuses live transport, url credentials, and unconfigured or unconsented opens", () => {
    expect(connectGeminiLive().ok).toBe(false);
    expect(buildProviderSocketUrl(SECRET)).toEqual({ ok: false, error: "credential_in_url_rejected" });
    expect(buildProviderSocketUrl()).toEqual({ ok: false, error: "live_transport_not_in_bootstrap" });
    expect(mayOpenProvider({ configured: false, optedIn: true }).error).toBe("not_configured");
    expect(mayOpenProvider({ configured: true, optedIn: false }).error).toBe("not_opted_in");
    expect(mayOpenProvider({ configured: true, optedIn: true }).error).toBe("live_transport_not_in_bootstrap");
    expect(providerFailureFallback()).toEqual({
      fallback: "stop",
      reconnectAttempts: 0,
      publicError: "provider_unavailable",
    });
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
    ).toEqual({ kind: "output_audio_not_played", playback: "not_implemented" });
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
    expect(parseDeviceMessage({ v: 0, type: "hello", credentialGeneration: 1 }).ok).toBe(true);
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
