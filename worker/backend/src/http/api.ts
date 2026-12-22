import { deviceFirmwareRoute, firmwareRoute, kitFirmwareUpdateRoute, readLatestFirmware } from "./firmware";
import { ROOM_FILTER_DEFAULT, firmwareBehind, firmwareTakesRoomFilter, firmwareTakesUpdates, isRoomFilter, type FirmwareBuildView } from "../../../shared/contracts/firmware";
import { CONTRACT_REVISION, CONTRACT_VERSION } from "../../../shared/contracts/version";
import {
  AUTH_BOUNDARY,
  CSRF_HEADER,
  LOGIN_BACKOFF,
  OPERATOR_ACCOUNTS,
  OPERATOR_SESSION_COOKIE,
  TRUSTED_DEVICE_COOKIE,
  authorizeDeviceKit,
  bootstrapSecretStrong,
  enforceBrowserMutation,
  loginBackoffMs,
  sha256Hex,
  timingSafeEqualString,
} from "../../../shared/contracts/auth";
import { STEP_TYPES, type StepType } from "../../../shared/contracts/flow";
import { buildReadiness, type ReadinessKit } from "../../../shared/contracts/readiness";
import {
  chooseRingTarget,
  DEFAULT_RING_POLICY,
  GROUP_LIMITS,
  isRingPolicy,
  ONE_IDLE_KIT_RING,
  RING_SECONDS,
  RING_TIMEOUT_MS,
  ringSecondsValid,
  validateGroupName,
} from "../../../shared/contracts/group";
import { KIT_LIMITS, kitNameKey, validateKitName } from "../../../shared/contracts/kit";
import { PRODUCT_PROPOSALS } from "../../../shared/contracts/proposals";
import { agentPromptText } from "../../../shared/contracts/agent-prompt";
import { parseExtraEmergencyNumbers, validateFlow, type FlowError } from "../../../shared/schema/flow";
import { definitionWithAgentPrompt } from "./agent-prompt";
import { BODY_MAX, FLOW_BODY_MAX, FLOW_DEFINITION_MAX, PROMPT_BODY_MAX, flowDefinitionJson } from "./body-limits";
import { speechSourceOf, synthesizeSpeech } from "../speech/tts";
import { contentFreeEvent } from "../security/redact";
import { hashPassword, randomHex, verifyPassword } from "./passwords";
import { recordOperational } from "../retention";
import { listCallLog } from "../call-log";
import { captureStoresCalls, deleteCapture, deleteKitCaptures, isMissingCallCaptureTable } from "../capture";
import { geminiCredentialEnv, type GeminiCredentialEnv } from "../integrations/gemini";
import { anyAiVoiceReady } from "../integrations/ai-voice";
import { integrationsRoute } from "./integrations";
import { alarmsRoute } from "../alarms";
import { mcpRoute } from "../agents/mcp";
import { signInRoute } from "../agents/sign-in";
import { agentsRoute } from "../agents/routes";
import { exportCalls, exportOneCall, listCalls, type ExportDeps } from "../call-export";
import { callWaveform, readCallDetail, streamCallAudio } from "../call-playback";
import { provideTestCallDeps, testCallRoute, type TestCallDeps } from "./test-call";

const ID = /^[a-z][a-z0-9_]{1,63}$/;
const SESSION_MS = OPERATOR_SESSION_COOKIE.maxAgeSeconds * 1000;
const LOGIN_LIMIT = 8;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Reset attempts per day per bootstrap secret, counted before the secret is compared. Rotating the secret starts a new count. */
const RESET_DAILY_CAP = 24;
const TRUSTED_DEVICE_MS = TRUSTED_DEVICE_COOKIE.maxAgeSeconds * 1000;
/** Operator adds per signed-in operator per LOGIN_WINDOW_MS. Each add hashes a password, so it is bounded like login. */
const OPERATOR_ADD_LIMIT = LOGIN_LIMIT;
const passwordChecks = new Map<string, number>();

function beginPasswordCheck(ip = "local"): boolean {
  const count = passwordChecks.get(ip) ?? 0;
  if (count >= 2) return false;
  passwordChecks.set(ip, count + 1);
  return true;
}

function endPasswordCheck(ip = "local"): void {
  const count = (passwordChecks.get(ip) ?? 1) - 1;
  if (count <= 0) passwordChecks.delete(ip);
  else passwordChecks.set(ip, count);
}

export async function handleRequest(request: Request, env: Env): Promise<Response> {
  installTestHooks(env);
  const url = new URL(request.url);
  try {
    // `return await` keeps every route rejection inside this try, so a D1 or RPC failure gets the contract envelope.
    if (request.method === "GET" && url.pathname === "/v0/device/socket") return await deviceSocket(request, env);
    if (url.pathname === "/mcp") return await mcpRoute(request, env, { deviceLookupAllowed, throttleExceeded, json });
    if (url.pathname.startsWith("/oauth/") || url.pathname.startsWith("/.well-known/")) {
      const answered = await signInRoute(request, env, url.pathname, { deviceLookupAllowed, throttleExceeded, json, note });
      if (answered) return answered;
    }
    if (url.pathname.startsWith("/v0/companions/") || url.pathname === "/v0/companions") {
      const room = env.COMPANIONS.getByName("household");
      const auth = request.headers.get("authorization") ?? "";
      const companionDevice = (url.pathname === "/v0/companions/redeem" && request.method === "POST") ||
        (url.pathname === "/v0/companions/socket" && request.method === "GET");
      // The computer's own routes: never from a browser, and rate limited per address before the room is asked.
      if (companionDevice) {
        if (request.headers.get("origin")) return unauthorized();
        if (!deviceLookupAllowed(request.headers.get("cf-connecting-ip") ?? "local")) {
          return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "rate_limited" }, 429);
        }
      }
      if (url.pathname === "/v0/companions/redeem" && request.method === "POST") {
        if (!/^Bearer [a-f0-9]{32}$/.test(auth)) return unauthorized();
        const credential = await room.redeem(auth.slice(7));
        return credential ? json(credential, 200) : unauthorized();
      }
      if (url.pathname === "/v0/companions/socket" && request.method === "GET") {
        if (!/^Bearer [a-f0-9]{64}$/.test(auth) || request.headers.get("upgrade")?.toLowerCase() !== "websocket") return unauthorized();
        return await room.fetch(request);
      }
      if (!(await operatorSession(request, env))) return unauthorized();
      if (request.method === "GET" && url.pathname === "/v0/companions") {
        return json({ devices: await room.listDevices(), pinConfigured: await room.pinConfigured() }, 200);
      }
      if (request.method !== "POST" || !mutationAllowed(request, env)) return unauthorized();
      if (url.pathname === "/v0/companions/pin") {
        const body = await readBody(request, 128);
        if (!isRecord(body) || typeof body.pin !== "string" || !(await room.setPin(body.pin))) return json({ error: "invalid_pin" }, 400);
        return json({ ok: true }, 200);
      }
      // An action's own PIN: {ref, pin} sets it, {ref, pin: null} clears it. The reply never carries a PIN.
      if (url.pathname === "/v0/companions/action-pin") {
        const body = await readBody(request, 256);
        if (!isRecord(body) || typeof body.ref !== "string" || !/^[a-f0-9]{32}\.[a-f0-9]{32}$/.test(body.ref)) return json({ error: "invalid_action" }, 400);
        if (body.pin !== null && typeof body.pin !== "string") return json({ error: "invalid_pin" }, 400);
        const result = await room.setActionPin(body.ref, body.pin);
        if (result === "ok") return json({ ok: true }, 200);
        return json({ error: result }, result === "invalid_pin" ? 400 : result === "unavailable" ? 404 : 409);
      }
      if (url.pathname === "/v0/companions/pair") {
        const body = await readBody(request, 512);
        const name = isRecord(body) && typeof body.name === "string" ? body.name.trim() : "";
        if (!name || name.length > 48 || /[\p{Cc}\p{Cf}]/u.test(name)) return json({ error: "invalid_name" }, 400);
        const ticket = await room.issue(name);
        return ticket ? json(ticket, 200) : json({ error: "duplicate_or_full" }, 409);
      }
      if (url.pathname === "/v0/companions/cancel") {
        await room.cancelPairing();
        return json({ ok: true }, 200);
      }
      const remove = url.pathname.match(/^\/v0\/companions\/([0-9a-f]{32})\/revoke$/);
      if (remove?.[1]) {
        await room.revoke(remove[1]);
        return json({ ok: true }, 200);
      }
      return json({ error: "not_found" }, 404);
    }
    const deviceFirmware = url.pathname.match(/^\/v0\/device\/firmware\/([^/]{1,48})$/);
    if (deviceFirmware) {
      return await deviceFirmwareRoute(request, env, deviceFirmware[1] ?? "", { kitForBearer, deviceLookupAllowed, json, unauthorized });
    }
    if (request.method === "POST" && url.pathname === "/v0/setup/operator") return await setupOperator(request, env);
    if (request.method === "POST" && url.pathname === "/v0/setup/operator-reset") return await resetOperator(request, env);
    if (request.method === "POST" && url.pathname === "/v0/session") return await login(request, env);
    if (request.method === "DELETE" && url.pathname === "/v0/session") return await logout(request, env);
    if (request.method === "GET" && url.pathname === "/v0/operators") return await listOperatorsRoute(request, env);
    if (request.method === "POST" && url.pathname === "/v0/operators") return await addOperatorRoute(request, env);
    const operatorDelete = url.pathname.match(/^\/v0\/operators\/([a-z][a-z0-9_]{1,63})\/delete$/);
    if (request.method === "POST" && operatorDelete) return await deleteOperatorRoute(request, env, operatorDelete[1] ?? "");
    if (url.pathname === "/v0/alarms" || url.pathname.startsWith("/v0/alarms/") || url.pathname === "/v0/household/time-zone") {
      return await alarmsRoute(request, env, url.pathname, { operatorSession, mutationAllowed, readBody, json, unauthorized, note });
    }
    if (url.pathname === "/v0/agents" || url.pathname.startsWith("/v0/agents/")) {
      return await agentsRoute(request, env, url.pathname, { operatorSession, mutationAllowed, readBody, json, unauthorized, note });
    }
    if (url.pathname === "/v0/integrations" || url.pathname.startsWith("/v0/integrations/")) {
      return await integrationsRoute(request, env, url.pathname, { operatorSession, mutationAllowed, readBody, json, unauthorized, note });
    }
    if (url.pathname === "/v0/firmware" || url.pathname.startsWith("/v0/firmware/")) {
      return await firmwareRoute(request, env, url.pathname, { operatorSession, mutationAllowed, json, unauthorized, note });
    }
    if (request.method === "GET" && url.pathname === "/v0/readiness") return await readiness(request, env);
    if (request.method === "GET" && url.pathname === "/v0/dashboard") return await dashboardRoute(request, env);
    if (request.method === "GET" && url.pathname === "/v0/test-call") return await testCallRoute(request, env, testCallDeps);
    if (request.method === "POST" && url.pathname === "/v0/flows") return await editFlowRoute(request, env);
    const speech = url.pathname.match(/^\/v0\/flows\/([a-z][a-z0-9_]{1,63})\/steps\/([a-z][a-z0-9_]{1,63})\/speech$/);
    if (request.method === "POST" && speech) return await speechRoute(request, env, speech[1] ?? "", speech[2] ?? "");
    const promptDraft = url.pathname.match(/^\/v0\/flows\/([a-z][a-z0-9_]{1,63})\/steps\/([a-z][a-z0-9_]{1,63})\/prompt$/);
    if (request.method === "POST" && promptDraft) return await saveAgentPromptRoute(request, env, promptDraft[1] ?? "", promptDraft[2] ?? "");
    const apply = url.pathname.match(/^\/v0\/flows\/([a-z][a-z0-9_]{1,63})\/apply$/);
    if (request.method === "POST" && apply) return await applyFlowRoute(request, env, apply[1] ?? "");
    const flowDelete = url.pathname.match(/^\/v0\/flows\/([a-z][a-z0-9_]{1,63})\/delete$/);
    if (request.method === "POST" && flowDelete) return await deleteFlowRoute(request, env, flowDelete[1] ?? "");
    if (request.method === "POST" && url.pathname === "/v0/groups") return await createGroupRoute(request, env);
    const group = url.pathname.match(/^\/v0\/groups\/([a-z][a-z0-9_]{1,63})(\/delete|\/ring|\/ring\/cancel)?$/);
    if (request.method === "POST" && group) {
      const groupId = group[1] ?? "";
      if (group[2] === "/delete") return await deleteGroupRoute(request, env, groupId);
      if (group[2] === "/ring") return await ringGroupRoute(request, env, groupId);
      if (group[2] === "/ring/cancel") return await cancelGroupRingRoute(request, env, groupId);
      return await updateGroupRoute(request, env, groupId);
    }
    if (request.method === "POST" && url.pathname === "/v0/kits") return await createKitRoute(request, env);
    const call = url.pathname.match(/^\/v0\/calls\/(call_[0-9a-f]{32})$/);
    if (request.method === "DELETE" && call) return await deleteCallRoute(request, env, call[1] ?? "");
    if (request.method === "GET" && call) return await readCallDetail(request, env, call[1] ?? "", exportDeps);
    const kitFirmware = url.pathname.match(/^\/v0\/kits\/([a-z][a-z0-9_]{1,63})\/firmware\/update$/);
    if (kitFirmware) {
      return await kitFirmwareUpdateRoute(request, env, kitFirmware[1] ?? "", { operatorSession, mutationAllowed, json, unauthorized, note });
    }
    const kit = url.pathname.match(/^\/v0\/kits\/([a-z][a-z0-9_]{1,63})(\/.*)?$/);
    if (kit) return await kitRoute(request, env, kit[1] ?? "", kit[2] ?? "");
    if (request.method === "POST" && url.pathname === "/v0/calls/export") return await exportCalls(request, env, exportDeps);
    const callExport = url.pathname.match(/^\/v0\/calls\/([^/]{1,128})\/export$/);
    if (request.method === "GET" && callExport) return await exportOneCall(request, env, callExport[1] ?? "", exportDeps);
    const callAudio = url.pathname.match(/^\/v0\/calls\/([^/]{1,128})\/audio$/);
    if (request.method === "GET" && callAudio) return await streamCallAudio(request, env, callAudio[1] ?? "", exportDeps);
    const callWave = url.pathname.match(/^\/v0\/calls\/([^/]{1,128})\/waveform$/);
    if (request.method === "GET" && callWave) return await callWaveform(request, env, callWave[1] ?? "", exportDeps);
    const flow = url.pathname.match(/^\/v0\/flows\/([a-z][a-z0-9_]{1,63})$/);
    if (request.method === "GET" && flow) return await getFlow(request, env, flow[1] ?? "");
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "not_found" }, 404);
  } catch {
    contentFreeEvent("http_rejected");
    await recordOperational(env.CONFIG_DB, "http_rejected").catch(() => undefined);
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "unsupported" }, 500);
  }
}

const DEVICE_LOOKUP_ADDRESS_CAP = 64;
const deviceLookups = new Map<string, { at: number; count: number }>();
let passwordVerifications = 0;

/**
 * Test-only probes. Nothing here is exported from this module. They are published on a global symbol only when the
 * Worker binding `YY_TEST_HOOKS` is exactly "1", which only `vitest.config.ts` sets. Neither wrangler config sets it.
 */
const TEST_HOOKS = Symbol.for("yada-diy.api-test-hooks");

function installTestHooks(env: Env): void {
  if ((env as Env & { YY_TEST_HOOKS?: unknown }).YY_TEST_HOOKS !== "1") return;
  const registry = globalThis as unknown as Record<symbol, unknown>;
  if (registry[TEST_HOOKS]) return;
  registry[TEST_HOOKS] = {
    beginPasswordCheck,
    endPasswordCheck,
    deviceLookupAddressCount: () => deviceLookups.size,
    resetDeviceLookups: () => deviceLookups.clear(),
    passwordVerificationCount: () => passwordVerifications,
    resetPasswordVerificationCount: () => {
      passwordVerifications = 0;
    },
  };
}

/** True only in vitest, where `YY_TEST_HOOKS` is "1". Wrangler configs do not set it. */
function testHooksOn(env: Env): boolean {
  return (env as Env & { YY_TEST_HOOKS?: unknown }).YY_TEST_HOOKS === "1";
}

/**
 * A scripted flow id or a one-shot fault for this attempt. Ignored unless test hooks are on, so a request
 * header cannot change production. The first attempt uses them; a retry does not, and can succeed.
 */
function scriptedFlowId(request: Request, env: Env, attempt: number): string | null {
  if (attempt !== 0 || !testHooksOn(env)) return null;
  const id = request.headers.get("x-yy-test-flow-id");
  return id && ID.test(id) ? id : null;
}

function testFault(request: Request, env: Env, attempt: number, name: string): boolean {
  return attempt === 0 && testHooksOn(env) && request.headers.get("x-yy-test-fault") === name;
}

function deviceLookupAllowed(ip: string): boolean {
  const now = Date.now();
  for (const [key, value] of deviceLookups) {
    if (now - value.at > 10_000) deviceLookups.delete(key);
  }
  const current = deviceLookups.get(ip);
  if (!current || now - current.at > 10_000) {
    if (!deviceLookups.has(ip) && deviceLookups.size >= DEVICE_LOOKUP_ADDRESS_CAP) {
      let oldestKey: string | null = null;
      let oldestAt = Number.POSITIVE_INFINITY;
      for (const [key, value] of deviceLookups) {
        if (value.at < oldestAt) {
          oldestAt = value.at;
          oldestKey = key;
        }
      }
      if (oldestKey) deviceLookups.delete(oldestKey);
    }
    deviceLookups.set(ip, { at: now, count: 1 });
    return true;
  }
  current.count += 1;
  return current.count <= 150;
}

async function deviceSocket(request: Request, env: Env): Promise<Response> {
  if (request.headers.get("origin")) return unauthorized();
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "unsupported" }, 426);
  }
  const ip = request.headers.get("cf-connecting-ip") ?? "local";
  if (!deviceLookupAllowed(ip)) {
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "rate_limited" }, 429);
  }
  const credential = await kitForBearer(env, request);
  // Credential and generation before the kit object is asked to take the socket. The object checks them again
  // and will not replace a live socket for a failure here.
  if (!credential || !ID.test(credential.kitId) || !Number.isInteger(credential.generation) || credential.generation < 1) {
    return unauthorized();
  }
  const headers = new Headers(request.headers);
  headers.delete("x-yy-verified-kit");
  headers.delete("x-yy-credential-generation");
  headers.set("x-yy-verified-kit", credential.kitId);
  headers.set("x-yy-credential-generation", String(credential.generation));
  const forwarded = new Request(request, { headers });
  return env.KIT_PRESENCE.getByName(credential.kitId).fetch(forwarded);
}

/**
 * The one rule for a new operator's username and password, on first setup and on `POST /v0/operators`: a username
 * matching ID and a password of 12 to 128 characters, with no other character rules. Sign-in does not apply it.
 */
function newOperatorValid(body: unknown): body is { username: string; password: string } {
  return (
    isRecord(body) &&
    typeof body.username === "string" &&
    typeof body.password === "string" &&
    ID.test(body.username) &&
    body.password.length >= OPERATOR_ACCOUNTS.passwordMinLength &&
    body.password.length <= OPERATOR_ACCOUNTS.passwordMaxLength
  );
}

/**
 * `POST /v0/setup/operator` — the one-shot bootstrap. Creates the first operator with the bootstrap secret, and only
 * while the operator table is empty; once any operator exists it answers 401 like any other refusal. Later operators
 * are added by a signed-in operator through `POST /v0/operators`, never here.
 */
async function setupOperator(request: Request, env: Env): Promise<Response> {
  if (!mutationAllowed(request, env)) return unauthorized();
  if (!bootstrapSecretStrong(env.OPERATOR_BOOTSTRAP_TOKEN)) return bootstrapNotConfigured();
  const existing = await env.CONFIG_DB.prepare("SELECT operator_id FROM operator LIMIT 1").first();
  if (existing) return unauthorized();
  const ip = request.headers.get("cf-connecting-ip") ?? "local";
  const ipKey = `boot:${await sha256Hex(`bootstrap\n${ip}`)}`;
  if (await throttleExceeded(env, ipKey, LOGIN_LIMIT)) {
    await note(env, "login_throttled");
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "rate_limited" }, 429);
  }
  const presented = request.headers.get("x-yy-bootstrap") ?? "";
  const expected = env.OPERATOR_BOOTSTRAP_TOKEN;
  if (!(await timingSafeEqualString(presented, expected))) return unauthorized();
  const body = await readBody(request);
  if (!newOperatorValid(body)) {
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "invalid_message" }, 400);
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const passwordHash = await hashPassword(body.password, salt);
  try {
    const inserted = await env.CONFIG_DB.prepare(
      `INSERT INTO operator (operator_id, username, password_hash, password_salt, created_at)
       SELECT ?, ?, ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM operator)`,
    )
      .bind(crypto.randomUUID(), body.username, passwordHash, hex(salt), new Date().toISOString())
      .run();
    if ((inserted.meta.changes ?? 0) === 0) return unauthorized();
    await note(env, "operator_created");
  } catch {
    return unauthorized();
  }
  return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, created: true }, 201);
}

async function login(request: Request, env: Env): Promise<Response> {
  if (!mutationAllowed(request, env)) return unauthorized();
  const body = await readBody(request);
  if (!isRecord(body) || typeof body.username !== "string" || typeof body.password !== "string") return unauthorized();
  const ip = request.headers.get("cf-connecting-ip") ?? "local";
  const userKey = `pair:${await sha256Hex(`pair\n${body.username}\n${ip}`)}`;
  const ipKey = `ip:${await sha256Hex(`ip\n${ip}`)}`;
  const nameKey = `name:${await sha256Hex(`name\n${body.username}`)}`;
  if ((await throttleExceeded(env, userKey, LOGIN_LIMIT)) || (await throttleExceeded(env, ipKey, LOGIN_LIMIT))) {
    await note(env, "login_throttled");
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "rate_limited" }, 429);
  }
  // Per-username backoff (bounded, never a hard refusal). A trusted-device cookie for this username skips it.
  const trusted = await trustedDevice(request, env, body.username);
  if (!trusted) {
    const waitMs = await usernameWaitMs(env, nameKey);
    if (waitMs > 0) {
      await note(env, "login_throttled");
      return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "rate_limited" }, 429, {
        "retry-after": String(Math.ceil(waitMs / 1000)),
      });
    }
  }
  if (!beginPasswordCheck(ip)) {
    await note(env, "login_throttled");
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "rate_limited" }, 429);
  }
  let row: { operator_id: string; password_hash: string; password_salt: string } | null = null;
  let matches = false;
  try {
    row = await env.CONFIG_DB.prepare(
      "SELECT operator_id, password_hash, password_salt FROM operator WHERE username = ?",
    )
      .bind(body.username)
      .first<{ operator_id: string; password_hash: string; password_salt: string }>();
    const salt = row?.password_salt ?? "00".repeat(16);
    const expected = row?.password_hash ?? "00".repeat(32);
    passwordVerifications += 1;
    matches = await verifyPassword(body.password, salt, expected);
    const now = Date.now();
    await env.CONFIG_DB.prepare(
      "DELETE FROM login_throttle WHERE (subject NOT LIKE 'day:%' AND window_start < ? AND (blocked_until IS NULL OR blocked_until < ?)) OR (subject LIKE 'day:%' AND window_start < ?)",
    )
      .bind(now - LOGIN_WINDOW_MS, now, now - DAY_MS)
      .run();
    await env.CONFIG_DB.prepare("DELETE FROM operator_session WHERE expires_at < ? OR revoked_at IS NOT NULL")
      .bind(new Date(now).toISOString())
      .run();
  } finally {
    endPasswordCheck(ip);
  }
  if (!row || !matches) {
    await recordUsernameFailure(env, nameKey);
    return unauthorized();
  }
  await note(env, "login_succeeded");
  await env.CONFIG_DB.prepare("DELETE FROM login_throttle WHERE subject = ? OR subject = ? OR subject = ?").bind(userKey, ipKey, nameKey).run();
  const token = randomHex(32);
  const sessionHash = await sha256Hex(token);
  const expires = new Date(Date.now() + SESSION_MS).toISOString();
  await env.CONFIG_DB.prepare(
    "INSERT INTO operator_session (session_hash, expires_at, revoked_at, operator_id, created_at) VALUES (?, ?, NULL, ?, ?)",
  )
    .bind(sessionHash, expires, row.operator_id, Date.now())
    .run();
  const deviceToken = randomHex(32);
  await env.CONFIG_DB.prepare(
    "INSERT INTO operator_trusted_device (device_hash, operator_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
  )
    .bind(await sha256Hex(deviceToken), row.operator_id, Date.now(), Date.now() + TRUSTED_DEVICE_MS)
    .run();
  return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, authenticated: true }, 200, {
    "set-cookie": [
      sessionCookie(token, OPERATOR_SESSION_COOKIE.maxAgeSeconds),
      cookieHeader(TRUSTED_DEVICE_COOKIE, deviceToken, TRUSTED_DEVICE_COOKIE.maxAgeSeconds),
    ],
  });
}

async function trustedDevice(request: Request, env: Env, username: string): Promise<boolean> {
  const token = readCookie(request, TRUSTED_DEVICE_COOKIE.name);
  if (!token || token.length !== 64) return false;
  const row = await env.CONFIG_DB.prepare(
    `SELECT t.expires_at FROM operator_trusted_device t
     JOIN operator o ON o.operator_id = t.operator_id
     WHERE t.device_hash = ? AND o.username = ?`,
  )
    .bind(await sha256Hex(token), username)
    .first<{ expires_at: number }>();
  return Boolean(row && row.expires_at > Date.now());
}

async function usernameWaitMs(env: Env, nameKey: string): Promise<number> {
  const row = await env.CONFIG_DB.prepare("SELECT blocked_until FROM login_throttle WHERE subject = ?")
    .bind(nameKey)
    .first<{ blocked_until: number | null }>();
  if (!row || typeof row.blocked_until !== "number") return 0;
  return Math.max(0, row.blocked_until - Date.now());
}

async function recordUsernameFailure(env: Env, nameKey: string): Promise<void> {
  const now = Date.now();
  const counted = await env.CONFIG_DB.prepare(
    `INSERT INTO login_throttle (subject, window_start, attempts, blocked_until) VALUES (?, ?, 1, NULL)
     ON CONFLICT(subject) DO UPDATE SET
       attempts = CASE WHEN (? - login_throttle.window_start) > ? THEN 1 ELSE login_throttle.attempts + 1 END,
       window_start = excluded.window_start
     RETURNING attempts`,
  )
    .bind(nameKey, now, now, LOGIN_BACKOFF.decayMs)
    .first<{ attempts: number }>();
  const delay = loginBackoffMs(counted?.attempts ?? 1);
  await env.CONFIG_DB.prepare("UPDATE login_throttle SET blocked_until = ? WHERE subject = ?")
    .bind(delay > 0 ? now + delay : null, nameKey)
    .run();
  if (delay > 0) await note(env, "login_throttled");
}

async function logout(request: Request, env: Env): Promise<Response> {
  if (!mutationAllowed(request, env)) return unauthorized();
  const token = readCookie(request, OPERATOR_SESSION_COOKIE.name);
  if (token) {
    const sessionHash = await sha256Hex(token);
    await env.CONFIG_DB.prepare("UPDATE operator_session SET revoked_at = ? WHERE session_hash = ?")
      .bind(new Date().toISOString(), sessionHash)
      .run();
  }
  await note(env, "logout");
  return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, authenticated: false }, 200, {
    "set-cookie": sessionCookie("", 0),
  });
}

interface OperatorRecord {
  operator_id: string;
  username: string;
  created_at: string;
}

/** Safe operator metadata only: never a password hash, salt, session or device token. */
function operatorBody(row: OperatorRecord, caller: OperatorIdentity): Record<string, unknown> {
  return { operatorId: row.operator_id, username: row.username, createdAt: row.created_at, self: row.operator_id === caller.operatorId };
}

function operatorRefused(error: string, status: number, extra: Record<string, unknown> = {}): Response {
  return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error, ...extra }, status);
}

/** True when an insert failed on the operator username's UNIQUE constraint: another request took the name first. */
function usernameTaken(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed: operator\.username\b/i.test(error.message);
}

/**
 * `GET /v0/operators` — every operator account, oldest first (then by username), with `self` true for the caller.
 * Operator session required. Only the id, username, and creation time leave the Worker.
 */
async function listOperatorsRoute(request: Request, env: Env): Promise<Response> {
  const caller = await operatorSession(request, env);
  if (!caller) return unauthorized();
  const rows = await env.CONFIG_DB.prepare(
    "SELECT operator_id, username, created_at FROM operator ORDER BY created_at, username, operator_id",
  ).all<OperatorRecord>();
  return json(
    {
      contractVersion: CONTRACT_VERSION,
      contractRevision: CONTRACT_REVISION,
      operators: rows.results.map((row) => operatorBody(row, caller)),
      limits: {
        maxOperators: OPERATOR_ACCOUNTS.maxOperators,
        passwordMinLength: OPERATOR_ACCOUNTS.passwordMinLength,
        passwordMaxLength: OPERATOR_ACCOUNTS.passwordMaxLength,
      },
    },
    200,
  );
}

/**
 * `POST /v0/operators` `{ username, password }` — a signed-in operator adds another operator. Operator session plus
 * Origin/CSRF. The same username and password rules as first setup; the password is hashed like setup's and never
 * stored, logged, or returned. A taken username is 409 `username_taken` and the existing row is left alone (an insert,
 * never an update). Adds are throttled per calling operator, and the hash shares login's per-address concurrency cap.
 * The insert itself checks the operator cap and that the caller still exists, so a just-removed operator cannot add.
 */
async function addOperatorRoute(request: Request, env: Env): Promise<Response> {
  const caller = await operatorSession(request, env);
  if (!caller || !mutationAllowed(request, env)) return unauthorized();
  const body = await readBody(request);
  if (!newOperatorValid(body)) return operatorRefused("invalid_message", 400);
  const addKey = `add:${await sha256Hex(`add\n${caller.operatorId}`)}`;
  if (await throttleExceeded(env, addKey, OPERATOR_ADD_LIMIT)) {
    await note(env, "operator_add_throttled");
    return operatorRefused("rate_limited", 429);
  }
  const existing = await env.CONFIG_DB.prepare("SELECT 1 AS taken FROM operator WHERE username = ?").bind(body.username).first();
  if (existing) return operatorRefused("username_taken", 409);
  const ip = request.headers.get("cf-connecting-ip") ?? "local";
  if (!beginPasswordCheck(ip)) {
    await note(env, "operator_add_throttled");
    return operatorRefused("rate_limited", 429);
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  let passwordHash: string;
  try {
    passwordHash = await hashPassword(body.password, salt);
  } finally {
    endPasswordCheck(ip);
  }
  const row: OperatorRecord = { operator_id: crypto.randomUUID(), username: body.username, created_at: new Date().toISOString() };
  let inserted = 0;
  try {
    const result = await env.CONFIG_DB.prepare(
      `INSERT INTO operator (operator_id, username, password_hash, password_salt, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5
       WHERE (SELECT COUNT(*) FROM operator) < ?6
         AND EXISTS (SELECT 1 FROM operator WHERE operator_id = ?7)`,
    )
      .bind(row.operator_id, row.username, passwordHash, hex(salt), row.created_at, OPERATOR_ACCOUNTS.maxOperators, caller.operatorId)
      .run();
    inserted = result.meta.changes ?? 0;
  } catch (error) {
    if (!usernameTaken(error)) throw error;
    return operatorRefused("username_taken", 409);
  }
  if (inserted === 0) {
    const stillThere = await env.CONFIG_DB.prepare("SELECT 1 AS present FROM operator WHERE operator_id = ?").bind(caller.operatorId).first();
    if (!stillThere) return unauthorized();
    return operatorRefused("operator_limit", 409);
  }
  await note(env, "operator_added");
  return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, operator: operatorBody(row, caller) }, 201);
}

/**
 * The removal itself. Guards in the statement, so no interleaving of removals can leave the Worker with no operator:
 * the target is not the caller, the caller still exists, and more than one operator exists at the moment of the
 * delete. The session and trusted-device statements run in the same batch (one D1 transaction) and only once the
 * operator row is gone, so a refused removal signs nobody out.
 */
const OPERATOR_DELETE_SQL = `DELETE FROM operator
  WHERE operator_id = ?1
    AND operator_id != ?2
    AND EXISTS (SELECT 1 FROM operator WHERE operator_id = ?2)
    AND (SELECT COUNT(*) FROM operator) > 1`;
const REMOVED_SESSIONS_SQL = `UPDATE operator_session SET revoked_at = ?2
  WHERE operator_id = ?1 AND revoked_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM operator WHERE operator_id = ?1)`;
const REMOVED_DEVICES_SQL = `DELETE FROM operator_trusted_device
  WHERE operator_id = ?1
    AND NOT EXISTS (SELECT 1 FROM operator WHERE operator_id = ?1)`;

/**
 * `POST /v0/operators/:username/delete` — a signed-in operator removes a different operator. Operator session plus
 * Origin/CSRF. Removing yourself is 409 `cannot_delete_self`; another operator has to do it. The last operator cannot
 * be removed (409 `last_operator`). On success that operator's sessions are revoked and its trusted devices deleted at
 * once; no other operator is signed out.
 */
async function deleteOperatorRoute(request: Request, env: Env, username: string): Promise<Response> {
  const caller = await operatorSession(request, env);
  if (!caller || !mutationAllowed(request, env)) return unauthorized();
  if (username === caller.username) return operatorRefused("cannot_delete_self", 409);
  const target = await env.CONFIG_DB.prepare("SELECT operator_id FROM operator WHERE username = ?")
    .bind(username)
    .first<{ operator_id: string }>();
  if (!target) return operatorRefused("not_found", 404, { missing: "operator" });
  if (target.operator_id === caller.operatorId) return operatorRefused("cannot_delete_self", 409);
  const [deleted] = await env.CONFIG_DB.batch([
    env.CONFIG_DB.prepare(OPERATOR_DELETE_SQL).bind(target.operator_id, caller.operatorId),
    env.CONFIG_DB.prepare(REMOVED_SESSIONS_SQL).bind(target.operator_id, new Date().toISOString()),
    env.CONFIG_DB.prepare(REMOVED_DEVICES_SQL).bind(target.operator_id),
  ]);
  if ((deleted?.meta.changes ?? 0) === 0) {
    const callerThere = await env.CONFIG_DB.prepare("SELECT 1 AS present FROM operator WHERE operator_id = ?").bind(caller.operatorId).first();
    // Removed by another operator between the session check and this delete: this caller is no longer an operator.
    if (!callerThere) return unauthorized();
    const targetThere = await env.CONFIG_DB.prepare("SELECT 1 AS present FROM operator WHERE operator_id = ?").bind(target.operator_id).first();
    if (!targetThere) return operatorRefused("not_found", 404, { missing: "operator" });
    // Backstop only: self-delete was refused above, so with the caller and a different target both present the count
    // is at least 2, and a 0-change delete almost always means caller-gone or target-gone. Keep the COUNT guard and
    // the caller-exists clause in OPERATOR_DELETE_SQL anyway; together they are what keeps the table non-empty.
    return operatorRefused("last_operator", 409);
  }
  await note(env, "operator_removed");
  return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, username, deleted: true }, 200);
}

/**
 * The ring rule a read reports for a group: the one the group ring route applies. That is the stored policy when
 * this build knows it, and one idle kit for any other value, which is how the route treats it.
 */
function appliedRingPolicy(stored: string): string {
  return isRingPolicy(stored) ? stored : ONE_IDLE_KIT_RING;
}

/** `GET /v0/readiness?kitId=<id>` reports that kit. Without `kitId` the report is kit-independent (`kit: null`). */
async function readiness(request: Request, env: Env): Promise<Response> {
  if (!(await operatorOk(request, env))) return unauthorized();
  const aiEnv = await geminiCredentialEnv(env);
  // Whether a Talk to AI step could open an AI agent: Gemini, ChatGPT or xAI has a key. Each step names its own.
  const ai = await anyAiVoiceReady(env);
  const kitId = new URL(request.url).searchParams.get("kitId");
  let kit: ReadinessKit | null = null;
  let kitOptedIn = false;
  if (kitId !== null) {
    if (!ID.test(kitId)) return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "invalid_message" }, 400);
    const row = await env.CONFIG_DB.prepare(
      `SELECT k.display_name, k.group_id, k.ai_opt_in, g.ring_policy, a.flow_id, f.revision AS revision, f.definition_json
       FROM kit k
       LEFT JOIN kit_group g ON g.group_id = k.group_id
       LEFT JOIN flow_assignment a ON a.kit_id = k.kit_id
       LEFT JOIN flow_revision f ON f.flow_id = a.flow_id AND f.revision = (
         SELECT MAX(revision) FROM flow_revision WHERE flow_id = a.flow_id AND applied = 1
       )
       WHERE k.kit_id = ?`,
    )
      .bind(kitId)
      .first<{
        display_name: string;
        group_id: string;
        ai_opt_in: number;
        ring_policy: string | null;
        flow_id: string | null;
        revision: number | null;
        definition_json: string | null;
      }>();
    if (!row) return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "not_found" }, 404);
    kitOptedIn = row.ai_opt_in === 1;
    const entry = entryOf(row.definition_json);
    kit = {
      kitId,
      displayName: row.display_name,
      groupId: row.group_id,
      ringPolicy: row.ring_policy === null ? null : appliedRingPolicy(row.ring_policy),
      flowId: row.flow_id,
      revision: row.revision,
      entryStepId: entry.entryStepId,
      entryType: entry.entryType,
      menuOrGreetingBeforeAgent: entry.entryType !== null && entry.entryType !== "agent",
    };
  }
  const body = buildReadiness({
    emergencyMode: env.EMERGENCY_MODE,
    secretPresent: ai,
    apiKeyPresent: apiKeyPresent(aiEnv) || ai,
    kitOptedIn,
    modelSetting: env.GEMINI_LIVE_MODEL,
    kit,
    storesCalls: await captureStoresCalls(env),
  });
  return json(body, 200);
}

/**
 * The step a call starts on, as the step runner sees it: the entry, or, past any Send a text steps that run silently
 * first, the step after them. Reported as the flow's entry so readiness and the phone card describe the call.
 */
function runEntry(flow: { entryStepId?: unknown; steps?: { id?: unknown; type?: unknown; nextStepId?: unknown }[] }): string | null {
  let current = typeof flow.entryStepId === "string" ? flow.entryStepId : null;
  for (let hops = 0; current !== null && hops < 32; hops += 1) {
    const step = flow.steps?.find((item) => item.id === current);
    if (!step || step.type !== "text") return current;
    current = typeof step.nextStepId === "string" ? step.nextStepId : null;
  }
  return current;
}

function entryOf(definition: string | null): { entryStepId: string | null; entryType: StepType | null } {
  if (!definition) return { entryStepId: null, entryType: null };
  try {
    const flow = JSON.parse(definition) as { entryStepId?: unknown; steps?: { id?: unknown; type?: unknown; nextStepId?: unknown }[] };
    const entryStepId = runEntry(flow);
    const type = flow.steps?.find((step) => step.id === entryStepId)?.type;
    const entryType = STEP_TYPES.find((known) => known === type) ?? null;
    return { entryStepId, entryType };
  } catch {
    return { entryStepId: null, entryType: null };
  }
}

async function getFlow(request: Request, env: Env, flowId: string): Promise<Response> {
  if (!(await operatorOk(request, env))) return unauthorized();
  const row = await env.CONFIG_DB.prepare(
    "SELECT revision, definition_json FROM flow_revision WHERE flow_id = ? AND applied = 1 ORDER BY revision DESC LIMIT 1",
  )
    .bind(flowId)
    .first<{ revision: number; definition_json: string }>();
  if (!row) return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "not_found" }, 404);
  // Publication state is the `applied` column, never a copy inside the definition. A stale embedded flag is dropped.
  const { applied: _stale, ...definition } = JSON.parse(row.definition_json) as Record<string, unknown>;
  return json(
    {
      contractVersion: CONTRACT_VERSION,
      contractRevision: CONTRACT_REVISION,
      applied: true,
      flow: { ...definition, revision: row.revision },
    },
    200,
  );
}

function parseDefinition(json: string, revision: number): Record<string, unknown> | null {
  try {
    const { applied: _stale, ...definition } = JSON.parse(json) as Record<string, unknown>;
    return { ...definition, revision };
  } catch {
    return null;
  }
}

/**
 * `GET /v0/dashboard` — one read for the operator dashboard: every kit with its group, assignment, and presence;
 * every flow's latest applied revision plus its newest unapplied revision (the pending draft) when one exists;
 * prompt bodies (operator-authored, read-only); and the kit-independent readiness report. Operator session
 * required. Read-only: it opens no socket, contacts no provider, and writes nothing.
 */
async function dashboardRoute(request: Request, env: Env): Promise<Response> {
  if (!(await operatorOk(request, env))) return unauthorized();
  const aiEnv = await geminiCredentialEnv(env);
  // Whether a Talk to AI step could open an AI agent: Gemini, ChatGPT or xAI has a key. Each step names its own.
  const ai = await anyAiVoiceReady(env);
  const groups = await env.CONFIG_DB.prepare(
    `SELECT g.group_id, g.display_name, g.ring_policy, g.ring_seconds, g.version,
            (SELECT COUNT(*) FROM kit k WHERE k.group_id = g.group_id) AS kit_count
     FROM kit_group g ORDER BY g.group_id`,
  ).all<{ group_id: string; display_name: string; ring_policy: string; ring_seconds: number; version: number; kit_count: number }>();
  const kitRows = await env.CONFIG_DB.prepare(
    `SELECT k.kit_id, k.display_name, k.group_id, k.ai_opt_in, k.audience, a.flow_id,
            (SELECT 1 FROM kit_credential c WHERE c.kit_id = k.kit_id AND c.revoked_at IS NULL) AS has_credential
     FROM kit k LEFT JOIN flow_assignment a ON a.kit_id = k.kit_id ORDER BY k.kit_id`,
  ).all<{ kit_id: string; display_name: string; group_id: string; ai_opt_in: number; audience: string | null; flow_id: string | null; has_credential: number | null }>();
  // Read apart from the kit list so a database that has not had migration 0009 yet still loads the dashboard.
  // Such a Worker reports no `capture` block at all, and the dashboard then shows no recording switch.
  let captureByKit: Map<string, boolean> | null = null;
  try {
    const rows = await env.CONFIG_DB.prepare("SELECT kit_id, capture_opt_in FROM kit").all<{ kit_id: string; capture_opt_in: number }>();
    captureByKit = new Map(rows.results.map((row) => [row.kit_id, row.capture_opt_in === 1]));
  } catch (error) {
    if (!missingCaptureColumn(error)) throw error;
    captureByKit = null;
  }
  // Also read apart, so a database without migration 0018 still loads. Such a Worker reports `firmware: null`.
  let firmwareByKit: Map<string, { version: string | null; reportedAt: string | null }> | null = null;
  try {
    const rows = await env.CONFIG_DB.prepare("SELECT kit_id, firmware_version, firmware_reported_at FROM kit").all<{
      kit_id: string;
      firmware_version: string | null;
      firmware_reported_at: string | null;
    }>();
    firmwareByKit = new Map(rows.results.map((row) => [row.kit_id, { version: row.firmware_version, reportedAt: row.firmware_reported_at }]));
  } catch (error) {
    if (!missingFirmwareColumn(error)) throw error;
    firmwareByKit = null;
  }
  // Background noise filter strength, apart again: a database without migration 0021 reports no `roomFilter` block.
  let roomFilterByKit: Map<string, number | null> | null = null;
  try {
    const rows = await env.CONFIG_DB.prepare("SELECT kit_id, room_filter FROM kit").all<{ kit_id: string; room_filter: number | null }>();
    roomFilterByKit = new Map(rows.results.map((row) => [row.kit_id, row.room_filter]));
  } catch (error) {
    if (!missingRoomFilterColumn(error)) throw error;
    roomFilterByKit = null;
  }
  // Update progress, apart again: a database without migration 0020 reports `update: null` for every phone.
  let updateByKit: Map<string, FirmwareUpdateView> | null = null;
  if (firmwareByKit) {
    try {
      const rows = await env.CONFIG_DB.prepare(
        "SELECT kit_id, firmware_update_version, firmware_update_state, firmware_update_reason, firmware_update_at FROM kit WHERE firmware_update_state IS NOT NULL",
      ).all<{
        kit_id: string;
        firmware_update_version: string;
        firmware_update_state: string;
        firmware_update_reason: string | null;
        firmware_update_at: string;
      }>();
      updateByKit = new Map(
        rows.results.map((row) => [
          row.kit_id,
          { version: row.firmware_update_version, state: row.firmware_update_state, reason: row.firmware_update_reason, at: row.firmware_update_at },
        ]),
      );
    } catch (error) {
      if (!missingFirmwareColumn(error)) throw error;
      updateByKit = null;
    }
  }
  const canStoreCalls = await captureStoresCalls(env);
  const storesCalls = captureByKit !== null && canStoreCalls;
  const revisions = await env.CONFIG_DB.prepare(
    `SELECT r.flow_id, r.revision, r.definition_json, r.applied FROM flow_revision r
     WHERE r.revision = (SELECT MAX(revision) FROM flow_revision WHERE flow_id = r.flow_id AND applied = 1)
        OR r.revision = (SELECT MAX(revision) FROM flow_revision WHERE flow_id = r.flow_id AND applied = 0)
     ORDER BY r.flow_id, r.revision`,
  ).all<{ flow_id: string; revision: number; definition_json: string; applied: number }>();
  const flows = new Map<string, { flowId: string; applied: Record<string, unknown> | null; draft: Record<string, unknown> | null }>();
  for (const row of revisions.results) {
    const entry = flows.get(row.flow_id) ?? { flowId: row.flow_id, applied: null, draft: null };
    const definition = parseDefinition(row.definition_json, row.revision);
    if (row.applied === 1) entry.applied = definition;
    else entry.draft = definition;
    flows.set(row.flow_id, entry);
  }
  // A flow that was never applied is not served to any kit and is not listed. A draft older than the applied
  // revision is superseded and is not a pending draft.
  const flowList = [...flows.values()]
    .filter((flow) => flow.applied !== null)
    .map((flow) => ({
      flowId: flow.flowId,
      applied: flow.applied,
      draft: flow.draft && Number(flow.draft.revision) > Number(flow.applied?.revision) ? flow.draft : null,
    }));
  // One Durable Object read per kit, in parallel. A kit whose object does not answer is reported as unknown, never idle.
  const presences = await Promise.all(
    kitRows.results.map(async (row): Promise<unknown> => {
      try {
        const state = await env.KIT_PRESENCE.getByName(row.kit_id).getPublicState(row.kit_id);
        return state.ok ? state.state : { status: "unknown" };
      } catch {
        return { status: "unknown" };
      }
    }),
  );
  // undefined: no migration 0019 yet, so the read says nothing about builds.
  const latestFirmware = await readLatestFirmware(env);
  const kits = [];
  for (const [index, row] of kitRows.results.entries()) {
    const presence = presences[index] ?? { status: "unknown" };
    const applied = row.flow_id ? flows.get(row.flow_id)?.applied ?? null : null;
    const entry = entryOf(applied ? JSON.stringify(applied) : null);
    kits.push({
      kitId: row.kit_id,
      displayName: row.display_name,
      groupId: row.group_id,
      audience: row.audience ?? "unknown",
      deviceCredential: row.has_credential === 1,
      publicAi: {
        configured: ai,
        optedIn: row.ai_opt_in === 1,
        configuredIsConsent: false,
      },
      ...(captureByKit ? { capture: captureView(captureByKit.get(row.kit_id) === true, storesCalls) } : {}),
      assignment:
        row.flow_id && applied
          ? { flowId: row.flow_id, revision: Number(applied.revision), entryStepId: entry.entryStepId, entryType: entry.entryType, servedRevision: "latest_applied" }
          : null,
      presence,
      // What the kit last reported in `hello`. `version: null` means it never reported one.
      firmware: firmwareByKit ? firmwareView(firmwareByKit.get(row.kit_id), latestFirmware, updateByKit?.get(row.kit_id) ?? null) : null,
      // The background noise filter: the strength set (the default until the owner sets one), and whether the kit's
      // reported firmware takes it. The dashboard shows the control only when it does.
      ...(roomFilterByKit
        ? { roomFilter: roomFilterView(roomFilterByKit.get(row.kit_id) ?? null, firmwareByKit?.get(row.kit_id)?.version ?? null) }
        : {}),
    });
  }
  const prompts = await env.CONFIG_DB.prepare("SELECT prompt_id, body FROM prompt ORDER BY prompt_id").all<{ prompt_id: string; body: string }>();
  return json(
    {
      contractVersion: CONTRACT_VERSION,
      contractRevision: CONTRACT_REVISION,
      groups: groups.results.map((group) => ({
        groupId: group.group_id,
        displayName: group.display_name,
        ringPolicy: appliedRingPolicy(group.ring_policy),
        ringSeconds: group.ring_seconds,
        version: group.version,
        kitCount: group.kit_count,
      })),
      // This Worker has the group create, edit, delete, and move routes, and the whole-group ring route.
      groupEditing: true,
      groupRing: true,
      // This Worker has `POST /v0/kits`, so the dashboard can add a phone.
      kitCreation: true,
      // This Worker has `POST /v0/kits/:kitId/name`, so the dashboard can rename a phone.
      kitRename: true,
      // This Worker has `GET /v0/firmware`, `POST /v0/firmware`, and `POST /v0/firmware/:version/delete`, and
      // `POST /v0/kits/:kitId/firmware/update` to send the newest build to one phone.
      // `firmwareLatest` is the newest uploaded build, null when none is, and absent before migration 0019.
      firmwareBuilds: latestFirmware !== undefined,
      ...(latestFirmware !== undefined ? { firmwareLatest: latestFirmware } : {}),
      // This Worker has `POST /v0/kits/:kitId/room-filter` `{ strength }`, and each kit carries a `roomFilter` block
      // once migration 0021 is in.
      roomFilterSetting: roomFilterByKit !== null,
      // This Worker has `GET /v0/operators`, `POST /v0/operators`, and `POST /v0/operators/:username/delete`.
      operatorAdmin: true,
      // `flowFork: true` means this Worker has the fork route, `POST /v0/kits/:kitId/flow/new`, and
      // `POST /v0/flows/:flowId/delete`. There is no separate flag.
      flowFork: true,
      // This Worker has `POST /v0/flows/:flowId/steps/:stepId/prompt`. The prompt text is a flow draft.
      promptEditing: true,
      kits,
      flows: flowList,
      prompts: prompts.results.map((prompt) => ({ promptId: prompt.prompt_id, text: prompt.body })),
      readiness: buildReadiness({
        emergencyMode: env.EMERGENCY_MODE,
        secretPresent: ai,
        apiKeyPresent: apiKeyPresent(aiEnv) || ai,
        kitOptedIn: false,
        modelSetting: env.GEMINI_LIVE_MODEL,
        kit: null,
        storesCalls: canStoreCalls,
      }),
    },
    200,
  );
}

async function kitRoute(request: Request, env: Env, kitId: string, rest: string): Promise<Response> {
  if (request.method === "GET" && rest === "") return getKit(request, env, kitId);
  if (request.method === "POST" && rest === "/ai-opt-in") return setOptIn(request, env, kitId);
  if (request.method === "POST" && rest === "/capture") return setCapture(request, env, kitId);
  if (request.method === "POST" && rest === "/audience") return setAudience(request, env, kitId);
  if (request.method === "POST" && rest === "/name") return renameKitRoute(request, env, kitId);
  if (request.method === "POST" && rest === "/room-filter") return setRoomFilterRoute(request, env, kitId);
  if (request.method === "DELETE" && rest === "/calls") return deleteKitCallsRoute(request, env, kitId);
  if (request.method === "GET" && rest === "/calls") return listCalls(request, env, kitId, exportDeps);
  if (request.method === "GET" && rest === "/call-log") return listCallLog(request, env, kitId, exportDeps);
  if (request.method === "POST" && rest === "/device-credential") return mintDevice(request, env, kitId);
  if (request.method === "POST" && rest === "/device-credential/revoke") return revokeDevice(request, env, kitId);
  if (request.method === "POST" && rest === "/ring") return ringOneIdleKit(request, env, kitId);
  if (request.method === "POST" && rest === "/ring/cancel") return cancelRing(request, env, kitId);
  if (request.method === "POST" && rest === "/flow") return assignFlowRoute(request, env, kitId);
  if (request.method === "POST" && rest === "/flow/new") return newFlowRoute(request, env, kitId);
  if (request.method === "POST" && rest === "/flow/fork") return forkFlowRoute(request, env, kitId);
  if (request.method === "POST" && rest === "/group") return moveKitRoute(request, env, kitId);
  return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "not_found" }, 404);
}

async function getKit(request: Request, env: Env, kitId: string): Promise<Response> {
  if (!(await operatorOk(request, env))) return unauthorized();
  // Whether a Talk to AI step could open an AI agent: Gemini, ChatGPT or xAI has a key. Each step names its own.
  const ai = await anyAiVoiceReady(env);
  const row = await env.CONFIG_DB.prepare(
    `SELECT k.display_name, k.group_id, k.ai_opt_in, a.flow_id, f.revision AS revision, f.definition_json
     FROM kit k
     LEFT JOIN flow_assignment a ON a.kit_id = k.kit_id
     LEFT JOIN flow_revision f ON f.flow_id = a.flow_id AND f.revision = (
       SELECT MAX(revision) FROM flow_revision WHERE flow_id = a.flow_id AND applied = 1
     )
     WHERE k.kit_id = ?`,
  )
    .bind(kitId)
    .first<{
      display_name: string;
      group_id: string;
      ai_opt_in: number;
      flow_id: string | null;
      revision: number | null;
      definition_json: string | null;
    }>();
  if (!row) return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "not_found" }, 404);
  const presence = await env.KIT_PRESENCE.getByName(kitId).getPublicState(kitId);
  let entryStepId: string | null = null;
  let entryType: string | null = null;
  if (row.definition_json) {
    const flow = JSON.parse(row.definition_json) as { entryStepId?: string; steps?: { id: string; type: string; nextStepId?: unknown }[] };
    entryStepId = runEntry(flow);
    entryType = flow.steps?.find((step) => step.id === entryStepId)?.type ?? null;
  }
  return json(
    {
      contractVersion: CONTRACT_VERSION,
      contractRevision: CONTRACT_REVISION,
      kitId,
      displayName: row.display_name,
      groupId: row.group_id,
      publicAi: {
        configured: ai,
        optedIn: row.ai_opt_in === 1,
        configuredIsConsent: false,
      },
      assignment: row.flow_id
        ? {
            flowId: row.flow_id,
            revision: row.revision,
            callPin: "snapshot_at_call_start",
            entryStepId,
            entryType,
            saveApply: PRODUCT_PROPOSALS.saveApply,
            copyVsSharedRevision: PRODUCT_PROPOSALS.copyVsSharedRevision,
            servedRevision: "latest_applied",
          }
        : null,
      presence: presence.ok ? presence.state : { status: "unknown" },
    },
    200,
  );
}

async function setOptIn(request: Request, env: Env, kitId: string): Promise<Response> {
  if (!(await operatorOk(request, env)) || !mutationAllowed(request, env)) return unauthorized();
  const body = await readBody(request);
  if (!isRecord(body) || typeof body.optedIn !== "boolean") return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "invalid_message" }, 400);
  const kit = await env.CONFIG_DB.prepare("SELECT kit_id FROM kit WHERE kit_id = ?").bind(kitId).first();
  if (!kit) return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "not_found" }, 404);
  // The same on every kit, whatever its audience (no special cases for kids). This is the user's own
  // Worker and the user's own provider account, so whether that provider's terms allow the people who use this phone
  // is the user's to check; switching on requires them to say they have.
  if (body.optedIn && body.providerTermsConfirmed !== true) {
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "provider_terms_required" }, 400);
  }
  const updated = await env.CONFIG_DB.prepare("UPDATE kit SET ai_opt_in = ? WHERE kit_id = ?")
    .bind(body.optedIn ? 1 : 0, kitId)
    .run();
  if ((updated.meta.changes ?? 0) === 0) return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "not_found" }, 404);
  if (!body.optedIn) {
    try {
      const ended = await env.KIT_PRESENCE.getByName(kitId).withdrawAiConsent(kitId);
      if (!ended.ok && (ended.error === "revocation_pending" || ended.error === "revocation_bookkeeping_failed")) {
        const error = ended.error === "revocation_bookkeeping_failed" || ended.state.session ? "revocation_pending" : "notice_failed";
        return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error }, 503);
      }
    } catch {
      return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "revocation_pending" }, 503);
    }
  }
  await note(env, "opt_in_changed", { kitId });
  return json(
    {
      contractVersion: CONTRACT_VERSION,
      contractRevision: CONTRACT_REVISION,
      kitId,
      optedIn: body.optedIn,
      configuredIsConsent: false,
    },
    200,
  );
}

/** True only for the SQLite error a database without migration 0009 gives for the capture columns. */
/** The kit's latest `firmware_status`, as saved by migration 0020's columns. */
interface FirmwareUpdateView {
  version: string;
  state: string;
  reason: string | null;
  at: string;
}

/**
 * A kit's firmware block: what it last reported, whether that is older than the newest uploaded build, whether that
 * firmware can take an update over the air (`takesUpdates`; older kits need one USB flash), and the latest progress
 * report on an update (`update`, null when there is none).
 */
function firmwareView(
  reported: { version: string | null; reportedAt: string | null } | undefined,
  latest: FirmwareBuildView | null | undefined,
  update: FirmwareUpdateView | null,
): { version: string | null; reportedAt: string | null; updateAvailable: boolean; takesUpdates: boolean; update: FirmwareUpdateView | null } {
  const version = reported?.version ?? null;
  return {
    version,
    reportedAt: reported?.reportedAt ?? null,
    updateAvailable: firmwareBehind(version, latest?.version ?? null),
    takesUpdates: firmwareTakesUpdates(version),
    update,
  };
}

function roomFilterView(stored: number | null, reportedVersion: string | null): { strength: number; set: boolean; takesSetting: boolean } {
  return {
    strength: isRoomFilter(stored) ? stored : ROOM_FILTER_DEFAULT,
    set: isRoomFilter(stored),
    takesSetting: firmwareTakesRoomFilter(reportedVersion),
  };
}

function missingRoomFilterColumn(error: unknown): boolean {
  return error instanceof Error && /no such column: room_filter/i.test(error.message);
}

/**
 * `POST /v0/kits/:kitId/room-filter` `{ strength }`. The background noise filter strength for one
 * phone, a whole number from 0 (off) to 100. Saved to the kit row, then sent to the kit at once if it is connected on
 * firmware that takes it (`audio_settings`), and on every later connection. 200
 * `{ kitId, strength, delivered }`: `delivered` is false when the kit is offline or on older firmware, and the setting
 * is still saved. 503 `not_migrated` on a database without migration 0021.
 */
async function setRoomFilterRoute(request: Request, env: Env, kitId: string): Promise<Response> {
  if (!(await operatorOk(request, env)) || !mutationAllowed(request, env)) return unauthorized();
  const body = await readBody(request);
  if (!isRecord(body) || !isRoomFilter(body.strength)) return groupRefused("invalid_message", 400);
  const strength = body.strength;
  let updated: D1Result;
  try {
    updated = await env.CONFIG_DB.prepare("UPDATE kit SET room_filter = ? WHERE kit_id = ?").bind(strength, kitId).run();
  } catch (error) {
    if (missingRoomFilterColumn(error)) return groupRefused("not_migrated", 503);
    throw error;
  }
  if ((updated.meta.changes ?? 0) === 0) return groupRefused("not_found", 404, { missing: "kit" });
  let delivered = false;
  try {
    const sent = await env.KIT_PRESENCE.getByName(kitId).operatorSetRoomFilter(kitId, strength);
    delivered = sent.ok && sent.delivered;
  } catch {
    // Saved; the kit gets it on its next connection.
  }
  await note(env, "kit_room_filter_set", { kitId });
  return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, kitId, strength, delivered }, 200);
}

function missingFirmwareColumn(error: unknown): boolean {
  return error instanceof Error && /no such column: firmware_/i.test(error.message);
}

function missingCaptureColumn(error: unknown): boolean {
  return error instanceof Error && /no such column: capture_/i.test(error.message);
}

/**
 * The user's capture switch for one kit, as the dashboard sees it. It works the same on every kit, whatever its
 * audience (no special cases for kids). `storesCalls` is true only on a Worker that can record: it
 * has the CALL_CAPTURE bucket and the table from migration 0011. Otherwise the switch is kept and nothing is stored.
 */
function captureView(enabled: boolean, storesCalls: boolean): { enabled: boolean; storesCalls: boolean } {
  return { enabled, storesCalls };
}

/**
 * `POST /v0/kits/:kitId/capture` `{ enabled, noticePosted? }`.
 * Switching on needs `noticePosted: true` (a written notice next to the phone), on every kit alike. Switching off
 * needs nothing and clears the stored confirmation, so switching on again asks again. It affects the next call:
 * a call already up keeps the answer it started with.
 */
async function setCapture(request: Request, env: Env, kitId: string): Promise<Response> {
  if (!(await operatorOk(request, env)) || !mutationAllowed(request, env)) return unauthorized();
  const body = await readBody(request);
  const refuse = (error: string, status: number): Response =>
    json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error }, status);
  if (!isRecord(body) || typeof body.enabled !== "boolean") return refuse("invalid_message", 400);
  const kit = await env.CONFIG_DB.prepare("SELECT kit_id FROM kit WHERE kit_id = ?").bind(kitId).first();
  if (!kit) return refuse("not_found", 404);
  if (body.enabled && body.noticePosted !== true) return refuse("notice_required", 400);
  const now = Date.now();
  let changes = 0;
  try {
    const updated = await env.CONFIG_DB.prepare(
      "UPDATE kit SET capture_opt_in = ?, capture_notice_confirmed_at = ? WHERE kit_id = ?",
    )
      .bind(body.enabled ? 1 : 0, body.enabled ? now : null, kitId)
      .run();
    changes = updated.meta.changes ?? 0;
  } catch (error) {
    // Only a missing column means migration 0009 has not run. Any other database failure is a real error.
    if (!missingCaptureColumn(error)) throw error;
    return refuse("capture_unavailable", 503);
  }
  if (changes === 0) return refuse("not_found", 404);
  await note(env, "capture_changed", { kitId });
  return json(
    {
      contractVersion: CONTRACT_VERSION,
      contractRevision: CONTRACT_REVISION,
      kitId,
      capture: captureView(body.enabled, await captureStoresCalls(env)),
      affects: "next_call_only",
    },
    200,
  );
}

/**
 * `DELETE /v0/calls/:callId` (step 4 of the recording plan). Removes one recording: its audio object, then its row.
 * 200 `{ callId, deleted: true }`, or 404 `not_found`. A database without migration 0011 has no recordings, so it
 * answers 404 too. If the row is present and the capture bucket is not bound, the answer is 503 `capture_unavailable`
 * and the row is kept. No body is read.
 */
async function deleteCallRoute(request: Request, env: Env, callId: string): Promise<Response> {
  if (!(await operatorOk(request, env)) || !mutationAllowed(request, env)) return unauthorized();
  let outcome: "deleted" | "not_found" | "unavailable";
  try {
    outcome = await deleteCapture(env, callId);
  } catch (error) {
    if (!isMissingCallCaptureTable(error)) throw error;
    outcome = "not_found";
  }
  if (outcome === "unavailable") {
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "capture_unavailable" }, 503);
  }
  if (outcome === "not_found") return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "not_found" }, 404);
  return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, callId, deleted: true }, 200);
}

/**
 * `DELETE /v0/kits/:kitId/calls`. Removes every recording of one phone. 200 `{ kitId, deleted }` with the number of
 * calls removed (0 when there were none); 404 `not_found` for an unknown phone. The switch is not changed.
 */
async function deleteKitCallsRoute(request: Request, env: Env, kitId: string): Promise<Response> {
  if (!(await operatorOk(request, env)) || !mutationAllowed(request, env)) return unauthorized();
  const kit = await env.CONFIG_DB.prepare("SELECT kit_id FROM kit WHERE kit_id = ?").bind(kitId).first();
  if (!kit) return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "not_found" }, 404);
  let deleted: number | "unavailable" = 0;
  try {
    deleted = await deleteKitCaptures(env, kitId);
  } catch (error) {
    if (!isMissingCallCaptureTable(error)) throw error;
  }
  if (deleted === "unavailable") {
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "capture_unavailable" }, 503);
  }
  return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, kitId, deleted }, 200);
}

/**
 * `POST /v0/kits/:kitId/audience` `{ adultsOnly }`. The owner's own "Only adults use this phone"
 * mark, changed from the phone's card. `true` stores `adult`, `false` stores `unknown`, the same mapping as
 * `POST /v0/kits`. Nothing reads the audience to decide anything: it only drives a warning in
 * the dashboard. It does not change the AI switch or the recording switch.
 */
async function setAudience(request: Request, env: Env, kitId: string): Promise<Response> {
  if (!(await operatorOk(request, env)) || !mutationAllowed(request, env)) return unauthorized();
  const body = await readBody(request);
  const refuse = (error: string, status: number): Response =>
    json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error }, status);
  if (!isRecord(body) || typeof body.adultsOnly !== "boolean") return refuse("invalid_message", 400);
  const audience = body.adultsOnly ? "adult" : "unknown";
  const updated = await env.CONFIG_DB.prepare("UPDATE kit SET audience = ? WHERE kit_id = ?").bind(audience, kitId).run();
  if ((updated.meta.changes ?? 0) === 0) return refuse("not_found", 404);
  await note(env, "audience_changed", { kitId });
  return json(
    { contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, kitId, audience, adultsOnly: body.adultsOnly },
    200,
  );
}

/**
 * `POST /v0/kits/:id/device-credential` — replaces the kit's device credential. An optional body
 * `{ onlyIfNeverConnected: true }` makes it conditional (added November 17, 2026): the kit object's presence is read
 * just before the write, and if any kit has connected as this phone, or the presence cannot be read, nothing is
 * replaced and the reply is 409 `kit_connected` or 503 `presence_unknown`. The dashboard sends it when its last read
 * said no kit had connected, so a stale page cannot cut off a kit that connected since. Sending it again without
 * the condition is the owner's confirmed replace. A kit that connects in the moment between this read and the write
 * is not covered.
 */
async function mintDevice(request: Request, env: Env, kitId: string): Promise<Response> {
  if (!(await operatorOk(request, env)) || !mutationAllowed(request, env)) return unauthorized();
  const body = await readBody(request);
  const condition = isRecord(body) ? body.onlyIfNeverConnected : undefined;
  if (condition !== undefined && typeof condition !== "boolean") {
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "invalid_message" }, 400);
  }
  const kit = await env.CONFIG_DB.prepare("SELECT kit_id FROM kit WHERE kit_id = ?").bind(kitId).first();
  if (!kit) return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "not_found" }, 404);
  if (condition === true) {
    let link: unknown = null;
    try {
      const state = await env.KIT_PRESENCE.getByName(kitId).getPublicState(kitId);
      link = state.ok ? state.state.presence : null;
    } catch {
      link = null;
    }
    if (link === null || link === undefined) {
      return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "presence_unknown" }, 503);
    }
    if (link !== "never_observed") {
      return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "kit_connected" }, 409);
    }
  }
  const token = randomHex(32);
  const hash = await sha256Hex(token);
  const generation = await env.CONFIG_DB.prepare(
    "INSERT INTO kit_credential (kit_id, secret_hash, generation, revoked_at) VALUES (?, ?, 1, NULL) ON CONFLICT(kit_id) DO UPDATE SET secret_hash = excluded.secret_hash, generation = kit_credential.generation + 1, revoked_at = NULL RETURNING generation",
  )
    .bind(kitId, hash)
    .first<{ generation: number }>();
  try {
    const ended = await env.KIT_PRESENCE.getByName(kitId).endLiveAccess(kitId, generation?.generation ?? 1);
    if (!ended.ok && (ended.error === "revocation_pending" || ended.error === "revocation_bookkeeping_failed")) {
      const error = ended.error === "revocation_bookkeeping_failed" || ended.state.session ? "revocation_pending" : "notice_failed";
      return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error, kitId, generation: generation?.generation ?? 1, token }, 503);
    }
  } catch {
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "revocation_pending", kitId, generation: generation?.generation ?? 1, token }, 503);
  }
  await note(env, "device_minted", { kitId });
  return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, kitId, generation: generation?.generation ?? 1, token }, 201);
}

async function revokeDevice(request: Request, env: Env, kitId: string): Promise<Response> {
  if (!(await operatorOk(request, env)) || !mutationAllowed(request, env)) return unauthorized();
  const generation = await env.CONFIG_DB.prepare(
    "UPDATE kit_credential SET revoked_at = ?, generation = generation + 1 WHERE kit_id = ? RETURNING generation",
  )
    .bind(new Date().toISOString(), kitId)
    .first<{ generation: number }>();
  if (!generation) return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "not_found" }, 404);
  try {
    const ended = await env.KIT_PRESENCE.getByName(kitId).endLiveAccess(kitId, generation?.generation ?? 1);
    if (!ended.ok && (ended.error === "revocation_pending" || ended.error === "revocation_bookkeeping_failed")) {
      const error = ended.error === "revocation_bookkeeping_failed" || ended.state.session ? "revocation_pending" : "notice_failed";
      return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error }, 503);
    }
  } catch {
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "revocation_pending" }, 503);
  }
  await note(env, "device_revoked", { kitId });
  return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, revoked: true }, 200);
}

/**
 * Edit creates the next revision, unapplied. The revision number is computed and inserted in one statement, so two
 * concurrent edits get distinct revisions. An optional `baseRevision` makes the edit conditional: if the flow's latest
 * revision is not `baseRevision`, nothing is written and the reply is 409 `revision_conflict`.
 */
async function editFlowRoute(request: Request, env: Env): Promise<Response> {
  if (!(await operatorOk(request, env)) || !mutationAllowed(request, env)) return unauthorized();
  const body = await readBody(request, FLOW_BODY_MAX);
  const { savedPromptTexts, appliedPromptTexts } = await savedPromptTextsFor(env, body);
  const validated = validateFlow(body, { ...flowValidationOptions(env), savedPromptTexts, appliedPromptTexts });
  if (!validated.ok) return flowRejected(validated.errors);
  const base = isRecord(body) ? body.baseRevision : undefined;
  if (base !== undefined && (typeof base !== "number" || !Number.isInteger(base) || base < 0)) {
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "invalid_message" }, 400);
  }
  const flowId = validated.flow.flowId;
  const definition = flowDefinitionJson(validated.flow);
  const tooLarge = flowTooLarge(definition);
  if (tooLarge) return tooLarge;
  const conditional = base === undefined ? "" : " HAVING COALESCE(MAX(revision), 0) = ?4";
  let inserted: { revision: number } | null = null;
  try {
    const statement = env.CONFIG_DB.prepare(
      `INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied)
       SELECT ?1, COALESCE(MAX(revision), 0) + 1, json_set(?2, '$.revision', COALESCE(MAX(revision), 0) + 1), ?3, 0
       FROM flow_revision WHERE flow_id = ?1${conditional}
       RETURNING revision`,
    );
    const bound = base === undefined
      ? statement.bind(flowId, definition, new Date().toISOString())
      : statement.bind(flowId, definition, new Date().toISOString(), base);
    inserted = await bound.first<{ revision: number }>();
  } catch {
    inserted = null;
  }
  if (!inserted) {
    const current = await env.CONFIG_DB.prepare("SELECT MAX(revision) AS revision FROM flow_revision WHERE flow_id = ?")
      .bind(flowId)
      .first<{ revision: number | null }>();
    await note(env, "flow_conflict");
    return json(
      { contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "revision_conflict", currentRevision: current?.revision ?? 0 },
      409,
    );
  }
  await note(env, "flow_edited");
  return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, flowId, revision: inserted.revision, applied: false }, 201);
}

/**
 * Saves one agent step's prompt onto a new unapplied revision. The applied revision and the prompt table stay as
 * they are until Apply. The reply and the audit row do not contain the prompt text.
 */
async function saveAgentPromptRoute(request: Request, env: Env, flowId: string, stepId: string): Promise<Response> {
  if (!(await operatorOk(request, env)) || !mutationAllowed(request, env)) return unauthorized();
  const body = await readBody(request, PROMPT_BODY_MAX);
  if (!isRecord(body) || !Object.prototype.hasOwnProperty.call(body, "text")) {
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "invalid_message" }, 400);
  }
  if (Object.keys(body).some((key) => key !== "text" && key !== "baseRevision")) {
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "invalid_message" }, 400);
  }
  const text = agentPromptText(body.text);
  if (text === undefined) {
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "invalid_prompt_text" }, 400);
  }
  const base = body.baseRevision;
  if (base !== undefined && (typeof base !== "number" || !Number.isInteger(base) || base < 0)) {
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "invalid_message" }, 400);
  }
  const latest = await env.CONFIG_DB.prepare(
    "SELECT revision, definition_json, applied FROM flow_revision WHERE flow_id = ? ORDER BY revision DESC LIMIT 1",
  )
    .bind(flowId)
    .first<{ revision: number; definition_json: string; applied: number }>();
  // A flow with no revision at all, or none applied, is not a flow the owner can edit from here.
  const applied = await env.CONFIG_DB.prepare(
    "SELECT revision FROM flow_revision WHERE flow_id = ? AND applied = 1 ORDER BY revision DESC LIMIT 1",
  )
    .bind(flowId)
    .first<{ revision: number }>();
  if (!latest || !applied) return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "not_found" }, 404);
  let parsed: unknown;
  try {
    parsed = JSON.parse(latest.definition_json) as unknown;
  } catch {
    parsed = null;
  }
  const stepRecord = isRecord(parsed) && Array.isArray(parsed.steps)
    ? parsed.steps.find((item) => isRecord(item) && item.id === stepId)
    : undefined;
  const promptId = isRecord(stepRecord) && typeof stepRecord.promptId === "string" ? stepRecord.promptId : "";
  const table = promptId
    ? await env.CONFIG_DB.prepare("SELECT body FROM prompt WHERE prompt_id = ?").bind(promptId).first<{ body: string }>()
    : null;
  const built = definitionWithAgentPrompt(parsed, stepId, text, table?.body ?? "");
  if (!built.ok) {
    const status = built.error === "not_found" ? 404 : 400;
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: built.error === "invalid_flow" ? "invalid_message" : built.error }, status);
  }
  // A stale baseRevision is a conflict only when this save would write. Identical text stores nothing, so it is
  // unchanged even when baseRevision names an older revision. The type of baseRevision was checked above.
  const staleBase = base !== undefined && base !== latest.revision;
  if (staleBase && !built.unchanged) {
    await note(env, "flow_conflict");
    return json(
      { contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "revision_conflict", currentRevision: latest.revision },
      409,
    );
  }
  if (built.unchanged) {
    return json(
      { contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, flowId, stepId, revision: latest.revision, applied: false, unchanged: true },
      200,
    );
  }
  // The submitted text was checked above. The rest of this definition is the stored revision, which may
  // still hold an invisible character that was legal when it was saved.
  const validated = validateFlow(built.definition, flowValidationOptions(env, true));
  if (!validated.ok) return flowRejected(validated.errors);
  const definition = flowDefinitionJson(validated.flow);
  const tooLarge = flowTooLarge(definition);
  if (tooLarge) return tooLarge;
  const conditional = base === undefined ? "" : " HAVING COALESCE(MAX(revision), 0) = ?4";
  let inserted: { revision: number } | null = null;
  try {
    const statement = env.CONFIG_DB.prepare(
      `INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied)
       SELECT ?1, COALESCE(MAX(revision), 0) + 1, json_set(?2, '$.revision', COALESCE(MAX(revision), 0) + 1), ?3, 0
       FROM flow_revision WHERE flow_id = ?1${conditional}
       RETURNING revision`,
    );
    const bound = base === undefined
      ? statement.bind(flowId, definition, new Date().toISOString())
      : statement.bind(flowId, definition, new Date().toISOString(), base);
    inserted = await bound.first<{ revision: number }>();
  } catch {
    inserted = null;
  }
  if (!inserted) {
    const current = await env.CONFIG_DB.prepare("SELECT MAX(revision) AS revision FROM flow_revision WHERE flow_id = ?")
      .bind(flowId)
      .first<{ revision: number | null }>();
    await note(env, "flow_conflict");
    return json(
      { contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "revision_conflict", currentRevision: current?.revision ?? 0 },
      409,
    );
  }
  await note(env, "prompt_draft_saved");
  return json(
    { contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, flowId, stepId, revision: inserted.revision, applied: false },
    201,
  );
}

async function applyFlowRoute(request: Request, env: Env, flowId: string): Promise<Response> {
  if (!(await operatorOk(request, env)) || !mutationAllowed(request, env)) return unauthorized();
  const body = await readBody(request);
  if (!isRecord(body) || typeof body.revision !== "number" || !Number.isInteger(body.revision) || body.revision < 1) {
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "invalid_message" }, 400);
  }
  // Apply re-validates the stored draft under today's rules (self_reference, emergency built-ins plus the owner's
  // extra list), so a draft saved before a rule or list change cannot be published. A promptText saved before
  // the extra invisible characters were banned is still accepted; a new write of those characters is not.
  const draft = await env.CONFIG_DB.prepare(
    "SELECT definition_json FROM flow_revision WHERE flow_id = ? AND revision = ? AND applied = 0",
  )
    .bind(flowId, body.revision)
    .first<{ definition_json: string }>();
  if (!draft) return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "not_found" }, 404);
  let stored: unknown;
  try {
    stored = { ...(JSON.parse(draft.definition_json) as Record<string, unknown>), revision: body.revision };
  } catch {
    stored = null;
  }
  const revalidated = validateFlow(stored, flowValidationOptions(env, true));
  if (!revalidated.ok) return flowRejected(revalidated.errors);
  const updated = await env.CONFIG_DB.prepare(
    "UPDATE flow_revision SET applied = 1 WHERE flow_id = ? AND revision = ? AND applied = 0",
  )
    .bind(flowId, body.revision)
    .run();
  if ((updated.meta.changes ?? 0) === 0) return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "not_found" }, 404);
  await note(env, "flow_applied");
  return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, flowId, revision: body.revision, applied: true }, 200);
}

function flowValidationOptions(env: Env, storedPrompt = false): { extraEmergencyNumbers: string[]; storedPrompt?: boolean } {
  return {
    extraEmergencyNumbers: parseExtraEmergencyNumbers((env as { EMERGENCY_EXTRA_NUMBERS?: unknown }).EMERGENCY_EXTRA_NUMBERS),
    ...(storedPrompt ? { storedPrompt: true } : {}),
  };
}

/**
 * 400 `flow_too_large` when a later whole-flow save could not post this definition back, else null.
 * `part: "shared"` is only the applied revision's copy, so the client does not ask the user to shorten this phone.
 */
function flowTooLarge(definition: string, part?: "shared"): Response | null {
  if (new TextEncoder().encode(definition).byteLength <= FLOW_DEFINITION_MAX) return null;
  return json(
    {
      contractVersion: CONTRACT_VERSION,
      contractRevision: CONTRACT_REVISION,
      error: "flow_too_large",
      ...(part ? { part } : {}),
    },
    400,
  );
}

/**
 * Agent `promptText` values from a stored definition, or null when that JSON cannot be compared (missing, not JSON,
 * or not a flow with `steps`). The strings are compared, never logged.
 */
function promptTextsFromJson(definitionJson: string | null | undefined): Map<string, string> | null {
  if (typeof definitionJson !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(definitionJson) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.steps)) return null;
  const texts = new Map<string, string>();
  for (const step of parsed.steps) {
    if (isRecord(step) && step.type === "agent" && typeof step.id === "string" && typeof step.promptText === "string") {
      texts.set(step.id, step.promptText);
    }
  }
  return texts;
}

/**
 * The `promptText` of each agent step in the revision a whole-flow save edits: the one `baseRevision` names, else
 * the latest. The applied revision's texts are always passed too: when the edited entry is missing or differs, a
 * label edit can still post that applied prompt back after `maxChars` is lowered. A step that posts the same text
 * back is held to the stored cap. The text is compared, never logged.
 */
async function savedPromptTextsFor(
  env: Env,
  body: unknown,
): Promise<{ savedPromptTexts: Map<string, string>; appliedPromptTexts: Map<string, string> | undefined }> {
  const empty = new Map<string, string>();
  if (!isRecord(body) || typeof body.flowId !== "string" || !ID.test(body.flowId)) {
    return { savedPromptTexts: empty, appliedPromptTexts: undefined };
  }
  const base = Number.isInteger(body.baseRevision) ? (body.baseRevision as number) : null;
  const edited = await env.CONFIG_DB.prepare(
    "SELECT definition_json FROM flow_revision WHERE flow_id = ?1 AND (?2 IS NULL OR revision = ?2) ORDER BY revision DESC LIMIT 1",
  )
    .bind(body.flowId, base)
    .first<{ definition_json: string }>();
  const applied = await env.CONFIG_DB.prepare(
    "SELECT definition_json FROM flow_revision WHERE flow_id = ? AND applied = 1 ORDER BY revision DESC LIMIT 1",
  )
    .bind(body.flowId)
    .first<{ definition_json: string }>();
  return {
    savedPromptTexts: promptTextsFromJson(edited?.definition_json) ?? empty,
    appliedPromptTexts: promptTextsFromJson(applied?.definition_json) ?? undefined,
  };
}

/** Agent steps whose `promptText` fails the strict prompt rules. The text itself is not returned. */
function strictPromptStepIds(definition: unknown): string[] {
  if (!isRecord(definition) || !Array.isArray(definition.steps)) return [];
  const ids: string[] = [];
  for (const step of definition.steps) {
    if (!isRecord(step) || step.type !== "agent" || typeof step.id !== "string" || !("promptText" in step)) continue;
    if (agentPromptText(step.promptText) === undefined) ids.push(step.id);
  }
  return ids;
}

/** 400 `invalid_message` plus the content-free flow error codes. `stepIds` names the steps a strict prompt check refused. */
function flowRejected(errors: FlowError[], definition?: unknown): Response {
  const flowErrors = [...new Set(errors.map((error) => error.code))];
  const stepIds = flowErrors.includes("invalid_prompt_text") ? strictPromptStepIds(definition) : [];
  return json(
    {
      contractVersion: CONTRACT_VERSION,
      contractRevision: CONTRACT_REVISION,
      error: "invalid_message",
      flowErrors,
      ...(stepIds.length > 0 ? { stepIds } : {}),
    },
    400,
  );
}

/**
 * Owner preview of typed speech (R7): synthesizes the Play `text` or Gather `promptText` of one step of the flow's
 * latest APPLIED revision, never a draft, with Workers AI on this Worker's account, cached in this Worker's R2.
 * Returns raw pcm_s16le 24 kHz. Operator session plus Origin/CSRF required, because it spends on the owner's account.
 */
async function speechRoute(request: Request, env: Env, flowId: string, stepId: string): Promise<Response> {
  if (!(await operatorOk(request, env)) || !mutationAllowed(request, env)) return unauthorized();
  const row = await env.CONFIG_DB.prepare(
    "SELECT revision, definition_json FROM flow_revision WHERE flow_id = ? AND applied = 1 ORDER BY revision DESC LIMIT 1",
  )
    .bind(flowId)
    .first<{ revision: number; definition_json: string }>();
  if (!row) return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "not_found" }, 404);
  let parsed: unknown;
  try {
    parsed = { ...(JSON.parse(row.definition_json) as Record<string, unknown>), revision: row.revision };
  } catch {
    parsed = null;
  }
  const validated = validateFlow(parsed, flowValidationOptions(env, true));
  if (!validated.ok) return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "not_found" }, 404);
  const source = speechSourceOf(validated.flow, stepId);
  if (!source) return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "not_found" }, 404);
  const result = await synthesizeSpeech(env, source.text);
  if (!result.ok) {
    const status = result.error === "tts_unconfigured" ? 503 : result.error === "tts_failed" ? 502 : 400;
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: result.error }, status);
  }
  return new Response(result.audio, {
    status: 200,
    headers: {
      "content-type": "audio/pcm;rate=24000",
      "cache-control": "no-store",
      "x-yy-audio-format": result.format,
      "x-yy-flow-revision": String(row.revision),
      "x-yy-speech-cache": result.cached ? "hit" : "miss",
      "x-yy-speech-source": source.kind,
    },
  });
}

async function assignFlowRoute(request: Request, env: Env, kitId: string): Promise<Response> {
  if (!(await operatorOk(request, env)) || !mutationAllowed(request, env)) return unauthorized();
  const body = await readBody(request);
  if (!isRecord(body) || typeof body.flowId !== "string" || !ID.test(body.flowId)) {
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "invalid_message" }, 400);
  }
  // The applied-revision check is in the write itself. A delete that removed the flow already, or one that
  // commits as this statement runs, cannot leave the phone pointing at a flow with no rows: the SELECT
  // inserts nothing when no applied revision exists, and the delete refuses a flow that has an assignment.
  const updated = await env.CONFIG_DB.prepare(
    `INSERT INTO flow_assignment (kit_id, flow_id)
     SELECT ?1, ?2
     WHERE EXISTS (SELECT 1 FROM kit WHERE kit_id = ?1)
       AND EXISTS (SELECT 1 FROM flow_revision WHERE flow_id = ?2 AND applied = 1)
     ON CONFLICT(kit_id) DO UPDATE SET flow_id = excluded.flow_id`,
  )
    .bind(kitId, body.flowId)
    .run();
  if (wrote(updated) === 0) return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "not_found" }, 404);
  const after = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM flow_revision WHERE flow_id = ?").bind(body.flowId).first<{ count: number }>();
  return json({
    contractVersion: CONTRACT_VERSION,
    contractRevision: CONTRACT_REVISION,
    kitId,
    flowId: body.flowId,
    copiedDefinition: false,
    revisionCount: after?.count ?? 0,
  }, 200);
}

const FORK_KEYS = new Set(["sourceFlowId", "baseRevision", "definition", "sourceDraftRevision"]);
const NEW_FLOW_KEYS = new Set(["expectedFlowId", "definition"]);
const FLOW_ID_ATTEMPTS = 4;

function wrote(result: { meta?: { changes?: number } } | undefined): number {
  return result?.meta?.changes ?? 0;
}

function freshFlowId(request: Request, env: Env, attempt: number): string {
  return scriptedFlowId(request, env, attempt) ?? `flow_${randomHex(8)}`;
}

/**
 * Insert time plus 8 hex characters, made once per insert attempt. The statements that accept or undo a new flow
 * row match `created_at` to this value, so a row that already had that flow id, even one stored in the same
 * millisecond, is never taken for this attempt's row or deleted as one. Add a phone and New flow use it. Fork
 * rows store `new Date().toISOString()` instead. This is not an ISO-8601 timestamp.
 */
function flowStamp(): string {
  return `${new Date().toISOString()}.${randomHex(4)}`;
}

function forkDefinition(definition: unknown, flowId: string): unknown {
  if (!isRecord(definition)) return definition;
  return { ...definition, flowId, revision: 1 };
}

/**
 * Drops only the phone and the flow id this request just created. Nothing of this request is kept once this
 * finishes. A flow that any phone is still assigned to, including the starter, is not deleted.
 */
async function abandonPrivateFlow(env: Env, kitId: string, flowId: string): Promise<void> {
  await env.CONFIG_DB.batch([
    env.CONFIG_DB.prepare("DELETE FROM flow_assignment WHERE kit_id = ?1 AND flow_id = ?2").bind(kitId, flowId),
    env.CONFIG_DB.prepare(
      "DELETE FROM kit WHERE kit_id = ?1 AND NOT EXISTS (SELECT 1 FROM flow_assignment WHERE kit_id = ?1)",
    ).bind(kitId),
    env.CONFIG_DB.prepare(
      "DELETE FROM flow_revision WHERE flow_id = ?1 AND NOT EXISTS (SELECT 1 FROM flow_assignment WHERE flow_id = ?1)",
    ).bind(flowId),
  ]);
}

/** True when every agent step's `promptText` is the same text as that step on the source revision, including absent. */
function sameAgentPrompts(definition: unknown, sourceJson: string): boolean {
  let source: unknown;
  try {
    source = JSON.parse(sourceJson) as unknown;
  } catch {
    return false;
  }
  const prompts = (value: unknown): Map<string, string | null> | null => {
    if (!isRecord(value) || !Array.isArray(value.steps)) return null;
    const map = new Map<string, string | null>();
    for (const step of value.steps) {
      if (!isRecord(step) || step.type !== "agent" || typeof step.id !== "string") continue;
      map.set(step.id, typeof step.promptText === "string" ? step.promptText : null);
    }
    return map;
  };
  const next = prompts(definition);
  const previous = prompts(source);
  if (!next || !previous || next.size !== previous.size) return false;
  for (const [id, text] of next) {
    if (!previous.has(id) || previous.get(id) !== text) return false;
  }
  return true;
}

/**
 * Puts this phone back on `sourceFlowId` when the new flow row was not kept, and drops a new flow row that no
 * phone points at. Nothing of this request is kept once this finishes. It removes only the copy this attempt
 * inserted on the source; no other source revision changes. Another phone's assignment is not updated.
 */
async function undoForkAttempt(
  env: Env,
  kitId: string,
  sourceFlowId: string,
  newFlowId: string,
  createdAt: string,
  placeholder?: { revision: number; json: string },
): Promise<void> {
  const statements = [
    env.CONFIG_DB.prepare(
      "UPDATE flow_assignment SET flow_id = ?1 WHERE kit_id = ?2 AND flow_id = ?3",
    ).bind(sourceFlowId, kitId, newFlowId),
    env.CONFIG_DB.prepare(
      `DELETE FROM flow_revision WHERE flow_id = ?1 AND created_at = ?2
         AND NOT EXISTS (SELECT 1 FROM flow_assignment WHERE flow_id = ?1)`,
    ).bind(newFlowId, createdAt),
  ];
  // Only a placeholder this attempt inserted. A row that merely shares the revision number stays.
  if (placeholder) {
    statements.push(
      env.CONFIG_DB.prepare(
        `DELETE FROM flow_revision WHERE flow_id = ?1 AND revision = ?2 AND applied = 0
           AND created_at = ?3 AND definition_json = ?4
           AND NOT EXISTS (SELECT 1 FROM flow_assignment WHERE kit_id = ?5 AND flow_id = ?6)`,
      ).bind(sourceFlowId, placeholder.revision, createdAt, placeholder.json, kitId, newFlowId),
    );
  }
  await env.CONFIG_DB.batch(statements);
}

/**
 * Strict flow rules, then the stored-prompt rules when the only failure is a legacy character and every agent
 * step's `promptText` is unchanged from the source's applied revision. A changed prompt stays strict, matching
 * `POST /v0/flows`. Apply of an already stored revision stays on the stored-prompt rules.
 */
async function validateForkDefinition(
  env: Env,
  definition: unknown,
  sourceFlowId: string,
  baseRevision: number,
): Promise<{ ok: true; flow: ReturnType<typeof validateFlow> & { ok: true } } | { ok: false; response: Response }> {
  const strict = validateFlow(definition, flowValidationOptions(env));
  if (strict.ok) return { ok: true, flow: strict };
  const onlyLegacyPrompt = strict.errors.length > 0 && strict.errors.every((error) => error.code === "invalid_prompt_text");
  if (!onlyLegacyPrompt) return { ok: false, response: flowRejected(strict.errors) };
  const source = await env.CONFIG_DB.prepare(
    "SELECT definition_json FROM flow_revision WHERE flow_id = ? AND revision = ? AND applied = 1",
  )
    .bind(sourceFlowId, baseRevision)
    .first<{ definition_json: string }>();
  if (!source || !sameAgentPrompts(definition, source.definition_json)) return { ok: false, response: flowRejected(strict.errors) };
  const stored = validateFlow(definition, flowValidationOptions(env, true));
  if (!stored.ok) return { ok: false, response: flowRejected(stored.errors) };
  return { ok: true, flow: stored };
}

async function forkConflict(env: Env, kitId: string, sourceFlowId: string): Promise<Response>;
async function forkConflict(
  env: Env,
  kitId: string,
  sourceFlowId: string,
  lock: { baseRevision: number; draftLock: number },
): Promise<Response | null>;
/**
 * The reply when a fork must not write. With `lock`, returns null when this phone shares `sourceFlowId` at that
 * applied revision and draft number, so the caller can refuse an oversize copy only for a request that would run.
 */
async function forkConflict(
  env: Env,
  kitId: string,
  sourceFlowId: string,
  lock?: { baseRevision: number; draftLock: number },
): Promise<Response | null> {
  const kit = await env.CONFIG_DB.prepare("SELECT kit_id FROM kit WHERE kit_id = ?").bind(kitId).first();
  if (!kit) return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "not_found" }, 404);
  const assigned = await env.CONFIG_DB.prepare("SELECT flow_id FROM flow_assignment WHERE kit_id = ?").bind(kitId).first<{ flow_id: string }>();
  const others = await env.CONFIG_DB.prepare(
    "SELECT COUNT(*) AS count FROM flow_assignment WHERE flow_id = ? AND kit_id != ?",
  )
    .bind(sourceFlowId, kitId)
    .first<{ count: number }>();
  if (assigned?.flow_id === sourceFlowId && (others?.count ?? 0) === 0) {
    await note(env, "flow_conflict");
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "not_shared" }, 409);
  }
  const applied = await env.CONFIG_DB.prepare(
    "SELECT MAX(revision) AS revision FROM flow_revision WHERE flow_id = ? AND applied = 1",
  )
    .bind(sourceFlowId)
    .first<{ revision: number | null }>();
  const newest = await env.CONFIG_DB.prepare("SELECT MAX(revision) AS revision FROM flow_revision WHERE flow_id = ?")
    .bind(sourceFlowId)
    .first<{ revision: number | null }>();
  const sharesThisFlow = assigned?.flow_id === sourceFlowId && (others?.count ?? 0) > 0;
  const lockHolds =
    lock !== undefined &&
    sharesThisFlow &&
    applied?.revision === lock.baseRevision &&
    (newest?.revision ?? 0) === lock.draftLock;
  if (lockHolds) return null;
  await note(env, "flow_conflict");
  return json(
    {
      contractVersion: CONTRACT_VERSION,
      contractRevision: CONTRACT_REVISION,
      error: "fork_conflict",
      currentFlowId: assigned?.flow_id ?? null,
      currentRevision: applied?.revision ?? null,
      currentDraftRevision: newest?.revision ?? null,
    },
    409,
  );
}

/**
 * The applied revision, restated at `revision`. The shared flow keeps this copy only so the revision number is
 * not reused. The new flow stores the posted definition, not the shared draft. A revision today's rules reject is
 * stored as its original JSON with the id and revision rewritten.
 */
function appliedPlaceholder(env: Env, baseJson: string, sourceFlowId: string, revision: number): string | null {
  let base: unknown;
  try {
    base = JSON.parse(baseJson) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(base)) return null;
  const validated = validateFlow({ ...base, flowId: sourceFlowId, revision }, flowValidationOptions(env, true));
  if (validated.ok) return JSON.stringify(validated.flow);
  return JSON.stringify({ ...base, flowId: sourceFlowId, revision });
}

/**
 * `POST /v0/kits/:kitId/flow/new` — mints a new flow for this phone. Body `{ expectedFlowId, definition }`.
 * The same session, Origin, and request-header checks as assign. `definition` uses the same validator and body cap
 * as `POST /v0/flows`. One batch writes a server-chosen flow id as revision 1, applied, and points only this phone
 * at it, and only while the phone is still on `expectedFlowId`. The flow it leaves, including any draft, is not
 * changed. A phone already alone and a phone that shares both work. `definition` is validated strictly: a new flow
 * has no saved prompt, so the client's `definition.flowId` is not read. A since-banned character such as U+3164 is
 * refused, not copied. `stepIds` names each agent step whose `promptText` failed that check. Success records
 * `flow_created_for_kit`. A 409 `fork_conflict` whose `currentFlowId` is still `expectedFlowId` means nothing
 * moved. The client retries that case once. A second such 409 means a flow id could not be minted, and nothing changed.
 */
async function newFlowRoute(request: Request, env: Env, kitId: string): Promise<Response> {
  if (!(await operatorOk(request, env)) || !mutationAllowed(request, env)) return unauthorized();
  const body = await readBody(request, FLOW_BODY_MAX);
  if (!isRecord(body) || Object.keys(body).some((key) => !NEW_FLOW_KEYS.has(key))) {
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "invalid_message" }, 400);
  }
  const expectedFlowId = body.expectedFlowId;
  if (typeof expectedFlowId !== "string" || !ID.test(expectedFlowId)) {
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "invalid_message" }, 400);
  }
  let flowId = freshFlowId(request, env, 0);
  const candidate = forkDefinition(body.definition, flowId);
  const validated = validateFlow(candidate, flowValidationOptions(env));
  if (!validated.ok) return flowRejected(validated.errors, candidate);
  const tooLarge = flowTooLarge(JSON.stringify({ ...validated.flow, flowId, revision: 1 }));
  if (tooLarge) return tooLarge;
  for (let attempt = 0; attempt < FLOW_ID_ATTEMPTS; attempt++) {
    if (attempt > 0) flowId = freshFlowId(request, env, attempt);
    const definitionJson = JSON.stringify({ ...validated.flow, flowId, revision: 1 });
    const createdAt = flowStamp();
    const [inserted, moved] = await env.CONFIG_DB.batch([
      env.CONFIG_DB.prepare(
        `INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied)
         SELECT ?1, 1, ?2, ?3, 1
         WHERE NOT EXISTS (SELECT 1 FROM flow_revision WHERE flow_id = ?1)
           AND NOT EXISTS (SELECT 1 FROM flow_assignment WHERE flow_id = ?1)
           AND EXISTS (SELECT 1 FROM kit WHERE kit_id = ?4)
           AND EXISTS (SELECT 1 FROM flow_assignment WHERE kit_id = ?4 AND flow_id = ?5)`,
      ).bind(flowId, definitionJson, createdAt, kitId, expectedFlowId),
      env.CONFIG_DB.prepare(
        `UPDATE flow_assignment SET flow_id = ?1
         WHERE kit_id = ?2
           AND flow_id = ?3
           AND EXISTS (
             SELECT 1 FROM flow_revision
             WHERE flow_id = ?1 AND revision = 1 AND applied = 1 AND created_at = ?4 AND definition_json = ?5
           )`,
      ).bind(flowId, kitId, expectedFlowId, createdAt, definitionJson),
    ]);
    if (wrote(inserted) === 1 && wrote(moved) === 1) {
      await note(env, "flow_created_for_kit", { kitId });
      return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, flowId, revision: 1, kitId }, 201);
    }
    // Nothing of this request is kept. Drop a row this attempt inserted when the phone did not move, then try another id.
    const removed = await env.CONFIG_DB.prepare(
      `DELETE FROM flow_revision WHERE flow_id = ?1 AND created_at = ?2
         AND NOT EXISTS (SELECT 1 FROM flow_assignment WHERE flow_id = ?1)`,
    )
      .bind(flowId, createdAt)
      .run();
    if (wrote(removed) > 0 || wrote(inserted) > 0 || wrote(moved) > 0) continue;
    const taken = await env.CONFIG_DB.prepare(
      `SELECT 1 AS found FROM flow_revision WHERE flow_id = ?1
       UNION SELECT 1 FROM flow_assignment WHERE flow_id = ?1 LIMIT 1`,
    )
      .bind(flowId)
      .first();
    if (taken) continue;
    break;
  }
  const kit = await env.CONFIG_DB.prepare("SELECT kit_id FROM kit WHERE kit_id = ?").bind(kitId).first();
  if (!kit) return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "not_found" }, 404);
  const assigned = await env.CONFIG_DB.prepare("SELECT flow_id FROM flow_assignment WHERE kit_id = ?")
    .bind(kitId)
    .first<{ flow_id: string }>();
  await note(env, "flow_conflict");
  return json(
    {
      contractVersion: CONTRACT_VERSION,
      contractRevision: CONTRACT_REVISION,
      error: "fork_conflict",
      currentFlowId: assigned?.flow_id ?? null,
    },
    409,
  );
}

/**
 * `POST /v0/kits/:kitId/flow/fork` — edits a shared flow for this phone only. Body
 * `{ sourceFlowId, baseRevision, definition, sourceDraftRevision? }`. The same session, Origin, and request-header
 * checks as `POST /v0/kits/:kitId/flow`. `definition` uses the same rules as `POST /v0/flows` (the 30,000-character
 * prompt cap, emergency dial targets, and the other flow rules). An agent `promptText` that is unchanged from the
 * source's applied revision may still hold a character Apply accepts on a stored revision. The body cap is
 * `FLOW_BODY_MAX`, the same as `POST /v0/flows`. The new flow stores that validated definition, not the raw body.
 *
 * One batch, and only when this phone is still on `sourceFlowId`, another phone is on it too, that flow's latest
 * applied revision is `baseRevision`, and its newest revision is `sourceDraftRevision` (or `baseRevision` when that
 * field is omitted). The new flow is inserted as revision 1, applied, and this phone's assignment moves only if
 * that applied row exists. When `sourceDraftRevision` names a newer unapplied revision, the same batch deletes
 * those revisions and, when the delete removes any, inserts one unapplied copy of the applied revision at
 * `sourceDraftRevision + 1`. The new flow stores only the posted `definition`. Anything in the shared draft that
 * `definition` leaves out is deleted. The copy only keeps the revision number from being reused. Its size is
 * measured with `revision` set to 0, as `POST /v0/flows` measures, and every stored revision can be posted back.
 * A copy over that measurement is `flow_too_large` with `part: "shared"`, and only when this
 * request would otherwise have run. Success reports `sharedDraftDiscarded` when unapplied revisions were deleted,
 * and that case records `flow_fork_draft_reset`. A mismatch keeps nothing of this request.
 */
async function forkFlowRoute(request: Request, env: Env, kitId: string): Promise<Response> {
  if (!(await operatorOk(request, env)) || !mutationAllowed(request, env)) return unauthorized();
  const body = await readBody(request, FLOW_BODY_MAX);
  if (!isRecord(body) || Object.keys(body).some((key) => !FORK_KEYS.has(key))) {
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "invalid_message" }, 400);
  }
  const sourceFlowId = body.sourceFlowId;
  const baseRevision = body.baseRevision;
  const sourceDraftRevision = body.sourceDraftRevision;
  if (typeof sourceFlowId !== "string" || !ID.test(sourceFlowId)) {
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "invalid_message" }, 400);
  }
  if (typeof baseRevision !== "number" || !Number.isSafeInteger(baseRevision) || baseRevision < 1) {
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "invalid_message" }, 400);
  }
  if (
    sourceDraftRevision !== undefined &&
    (typeof sourceDraftRevision !== "number" || !Number.isSafeInteger(sourceDraftRevision) || sourceDraftRevision < baseRevision)
  ) {
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "invalid_message" }, 400);
  }
  const draftLock = sourceDraftRevision ?? baseRevision;
  const clearDrafts = sourceDraftRevision !== undefined && sourceDraftRevision > baseRevision;
  const placeholderRevision = clearDrafts ? sourceDraftRevision + 1 : undefined;
  let flowId = freshFlowId(request, env, 0);
  const validated = await validateForkDefinition(env, forkDefinition(body.definition, flowId), sourceFlowId, baseRevision);
  if (!validated.ok) return validated.response;
  const tooLarge = flowTooLarge(JSON.stringify({ ...validated.flow.flow, flowId, revision: 1 }));
  if (tooLarge) return tooLarge;
  let placeholderJson: string | null = null;
  if (clearDrafts && placeholderRevision !== undefined) {
    const applied = await env.CONFIG_DB.prepare(
      "SELECT definition_json FROM flow_revision WHERE flow_id = ? AND revision = ? AND applied = 1",
    )
      .bind(sourceFlowId, baseRevision)
      .first<{ definition_json: string }>();
    if (!applied) return forkConflict(env, kitId, sourceFlowId);
    placeholderJson = appliedPlaceholder(env, applied.definition_json, sourceFlowId, placeholderRevision);
    if (placeholderJson === null) return forkConflict(env, kitId, sourceFlowId);
    // Measured with revision 0, as POST /v0/flows measures, so every stored revision can be posted back.
    // The restatement itself is still checked at revision 1, where validation accepts the document.
    const restated = appliedPlaceholder(env, applied.definition_json, sourceFlowId, 1);
    const measured = restated === null ? null : flowDefinitionJson(JSON.parse(restated) as object);
    const copyTooLarge = measured === null ? null : flowTooLarge(measured, "shared");
    if (copyTooLarge) {
      const blocked = await forkConflict(env, kitId, sourceFlowId, { baseRevision, draftLock });
      if (blocked) return blocked;
      return copyTooLarge;
    }
  }
  for (let attempt = 0; attempt < FLOW_ID_ATTEMPTS; attempt++) {
    if (attempt > 0) flowId = freshFlowId(request, env, attempt);
    if (flowId === sourceFlowId) continue;
    const definitionJson = JSON.stringify({ ...validated.flow.flow, flowId, revision: 1 });
    const createdAt = new Date().toISOString();
    const allowMove = testFault(request, env, attempt, "skip-fork-move") ? 0 : 1;
    const statements = [
      env.CONFIG_DB.prepare(
        `INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied)
         SELECT ?1, 1, ?2, ?3, 1
         WHERE NOT EXISTS (SELECT 1 FROM flow_revision WHERE flow_id = ?1)
           AND NOT EXISTS (SELECT 1 FROM flow_assignment WHERE flow_id = ?1)
           AND EXISTS (SELECT 1 FROM flow_assignment WHERE kit_id = ?4 AND flow_id = ?5)
           AND EXISTS (SELECT 1 FROM flow_assignment WHERE flow_id = ?5 AND kit_id != ?4)
           AND (SELECT MAX(revision) FROM flow_revision WHERE flow_id = ?5 AND applied = 1) = ?6
           AND (SELECT COALESCE(MAX(revision), 0) FROM flow_revision WHERE flow_id = ?5) = ?7`,
      ).bind(flowId, definitionJson, createdAt, kitId, sourceFlowId, baseRevision, draftLock),
      env.CONFIG_DB.prepare(
        `UPDATE flow_assignment SET flow_id = ?1
         WHERE kit_id = ?2
           AND flow_id = ?3
           AND EXISTS (
             SELECT 1 FROM flow_revision
             WHERE flow_id = ?1 AND revision = 1 AND applied = 1 AND created_at = ?7 AND definition_json = ?8
           )
           AND EXISTS (SELECT 1 FROM flow_assignment WHERE flow_id = ?3 AND kit_id != ?2)
           AND (SELECT MAX(revision) FROM flow_revision WHERE flow_id = ?3 AND applied = 1) = ?4
           AND (SELECT COALESCE(MAX(revision), 0) FROM flow_revision WHERE flow_id = ?3) = ?5
           AND ?6 = 1`,
      ).bind(flowId, kitId, sourceFlowId, baseRevision, draftLock, allowMove, createdAt, definitionJson),
    ];
    if (clearDrafts && placeholderJson !== null && placeholderRevision !== undefined) {
      statements.push(
        env.CONFIG_DB.prepare(
          `DELETE FROM flow_revision
           WHERE flow_id = ?1 AND applied = 0 AND revision > ?2 AND revision <= ?3
             AND EXISTS (
               SELECT 1 FROM flow_revision
               WHERE flow_id = ?4 AND revision = 1 AND applied = 1 AND created_at = ?5 AND definition_json = ?6
             )
             AND EXISTS (SELECT 1 FROM flow_assignment WHERE kit_id = ?7 AND flow_id = ?4)`,
        ).bind(sourceFlowId, baseRevision, sourceDraftRevision, flowId, createdAt, definitionJson, kitId),
        env.CONFIG_DB.prepare(
          `INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied)
           SELECT ?1, ?2, ?3, ?4, 0
           WHERE EXISTS (
             SELECT 1 FROM flow_revision
             WHERE flow_id = ?5 AND revision = 1 AND applied = 1 AND created_at = ?4 AND definition_json = ?6
           )
             AND EXISTS (SELECT 1 FROM flow_assignment WHERE kit_id = ?7 AND flow_id = ?5)
             AND NOT EXISTS (
               SELECT 1 FROM flow_revision
               WHERE flow_id = ?1 AND applied = 0 AND revision > ?8 AND revision <= ?9
             )
             AND (SELECT COALESCE(MAX(revision), 0) FROM flow_revision WHERE flow_id = ?1) = ?8
             AND NOT EXISTS (SELECT 1 FROM flow_revision WHERE flow_id = ?1 AND revision = ?2)`,
        ).bind(
          sourceFlowId,
          placeholderRevision,
          placeholderJson,
          createdAt,
          flowId,
          definitionJson,
          kitId,
          baseRevision,
          sourceDraftRevision,
        ),
      );
    }
    const [inserted, moved, cleared, placeholder] = await env.CONFIG_DB.batch(statements);
    const sharedDraftReplaced = wrote(cleared) >= 1 && wrote(placeholder) === 1;
    if (wrote(inserted) === 1 && wrote(moved) === 1 && (!clearDrafts || sharedDraftReplaced)) {
      if (sharedDraftReplaced) await note(env, "flow_fork_draft_reset", { kitId });
      await note(env, "flow_forked", { kitId });
      return json(
        {
          contractVersion: CONTRACT_VERSION,
          contractRevision: CONTRACT_REVISION,
          flowId,
          revision: 1,
          kitId,
          sharedDraftDiscarded: sharedDraftReplaced,
        },
        201,
      );
    }
    // Nothing of this request is kept. The phone is moved back before the new row is deleted, then another id is tried.
    if (wrote(inserted) > 0 || wrote(moved) > 0 || wrote(placeholder) > 0 || wrote(cleared) > 0) {
      const dropPlaceholder =
        wrote(placeholder) === 1 && placeholderJson !== null && placeholderRevision !== undefined
          ? { revision: placeholderRevision, json: placeholderJson }
          : undefined;
      await undoForkAttempt(env, kitId, sourceFlowId, flowId, createdAt, dropPlaceholder);
      continue;
    }
    const taken = await env.CONFIG_DB.prepare(
      `SELECT 1 AS found FROM flow_revision WHERE flow_id = ?1
       UNION SELECT 1 FROM flow_assignment WHERE flow_id = ?1 LIMIT 1`,
    )
      .bind(flowId)
      .first();
    if (taken) continue;
    break;
  }
  return forkConflict(env, kitId, sourceFlowId);
}

/**
 * `POST /v0/flows/:flowId/delete`. One batch: the delete removes this flow's revisions only when no phone is
 * assigned to it in that statement. Assign, fork, and create each refuse a flow with no applied revision in the
 * same statement that writes the assignment, so a phone is not left on a flow this delete removed. Nothing else
 * (another flow, a prompt, a call) is deleted. If the delete changes nothing, the phone count read just after it
 * decides 409 or 404; a phone that leaves in that gap can make a flow that still exists look missing.
 */
async function deleteFlowRoute(request: Request, env: Env, flowId: string): Promise<Response> {
  if (!(await operatorOk(request, env)) || !mutationAllowed(request, env)) return unauthorized();
  const [deleted] = await env.CONFIG_DB.batch([
    env.CONFIG_DB.prepare(
      `DELETE FROM flow_revision WHERE flow_id = ?1
         AND NOT EXISTS (SELECT 1 FROM flow_assignment WHERE flow_id = ?1)`,
    ).bind(flowId),
  ]);
  if (wrote(deleted) === 0) {
    const using = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM flow_assignment WHERE flow_id = ?")
      .bind(flowId)
      .first<{ count: number }>();
    const phoneCount = using?.count ?? 0;
    if (phoneCount > 0) {
      await note(env, "flow_delete_refused");
      return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "flow_in_use", phoneCount }, 409);
    }
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "not_found" }, 404);
  }
  await note(env, "flow_deleted");
  return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, flowId, deleted: true }, 200);
}

interface GroupRecord {
  group_id: string;
  display_name: string;
  ring_policy: string;
  ring_seconds: number;
  version: number;
  kit_count: number;
}

const GROUP_SELECT = `SELECT g.group_id, g.display_name, g.ring_policy, g.ring_seconds, g.version,
  (SELECT COUNT(*) FROM kit k WHERE k.group_id = g.group_id) AS kit_count FROM kit_group g`;

async function readGroup(env: Env, groupId: string): Promise<GroupRecord | null> {
  return env.CONFIG_DB.prepare(`${GROUP_SELECT} WHERE g.group_id = ?`).bind(groupId).first<GroupRecord>();
}

/** The same shape as a row of `groups` in `GET /v0/dashboard`. */
function groupBody(group: GroupRecord): Record<string, unknown> {
  return {
    groupId: group.group_id,
    displayName: group.display_name,
    ringPolicy: appliedRingPolicy(group.ring_policy),
    ringSeconds: group.ring_seconds,
    version: group.version,
    kitCount: group.kit_count,
  };
}

/**
 * True when a write failed on the unique group-name index: another request took the name between this one's check
 * and its write. Any other database failure is not a taken name and is left to fail as a server error. The index
 * folds only A to Z, so for names in other scripts that differ only by case this race is not closed.
 */
function nameIndexViolation(error: unknown): boolean {
  // Only the name index: a clash on the group id (the primary key) or any other constraint is a server error.
  return error instanceof Error && /UNIQUE constraint failed: index '?kit_group_name\b/i.test(error.message);
}

function groupRefused(error: string, status: number, extra: Record<string, unknown> = {}): Response {
  return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error, ...extra }, status);
}

/** A group name is refused when it reads as an emergency service, using the built-in numbers plus the owner's extra list. */
function groupNameOptions(env: Env, taken: string[]): { taken: string[]; extraEmergencyNumbers: string[] } {
  return { taken, extraEmergencyNumbers: flowValidationOptions(env).extraEmergencyNumbers };
}

const GROUP_NAME_STATUS = { invalid_group_name: 400, emergency_name_refused: 400, group_name_taken: 409 } as const;

function validBaseVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

/**
 * `POST /v0/groups` — creates an empty group that rings every phone not in use for the default time. The id is
 * made here, never from the name, so it can never read as a dial target. The name is checked against the other
 * groups; the unique index settles two creates of the same name at once. At most GROUP_LIMITS.maxGroups groups.
 */
async function createGroupRoute(request: Request, env: Env): Promise<Response> {
  if (!(await operatorOk(request, env)) || !mutationAllowed(request, env)) return unauthorized();
  const body = await readBody(request);
  if (!isRecord(body) || "ringPolicy" in body) return groupRefused("invalid_message", 400);
  const names = await env.CONFIG_DB.prepare("SELECT display_name FROM kit_group").all<{ display_name: string }>();
  const named = validateGroupName(body.displayName, groupNameOptions(env, names.results.map((row) => row.display_name)));
  if (!named.ok) return groupRefused(named.error, GROUP_NAME_STATUS[named.error]);
  const groupId = `group_${randomHex(8)}`;
  let created = 0;
  try {
    // The limit is checked in the insert itself, so two creates at once cannot both pass it.
    const inserted = await env.CONFIG_DB.prepare(
      `INSERT INTO kit_group (group_id, display_name, ring_policy, ring_seconds, version)
       SELECT ?1, ?2, ?3, ?4, 1 WHERE (SELECT COUNT(*) FROM kit_group) < ?5`,
    )
      .bind(groupId, named.name, DEFAULT_RING_POLICY, RING_SECONDS.default, GROUP_LIMITS.maxGroups)
      .run();
    created = inserted.meta.changes ?? 0;
  } catch (error) {
    if (!nameIndexViolation(error)) throw error;
    return groupRefused("group_name_taken", 409);
  }
  if (created === 0) return groupRefused("group_limit", 409);
  const group = await readGroup(env, groupId);
  if (!group) return groupRefused("not_found", 404, { missing: "group" });
  await note(env, "group_created");
  return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, group: groupBody(group) }, 201);
}

const KIT_NAME_STATUS = { invalid_kit_name: 400, emergency_name_refused: 400, kit_name_taken: 409 } as const;

/**
 * The one phone-name check, for adding a phone and for renaming one: tidied up and checked by validateKitName against
 * every other phone's name, ignoring case. `ownKitId` leaves that phone's own name out, so a phone can be renamed to
 * its own name in another case. A refusal is the reply to send.
 */
async function checkKitName(env: Env, raw: unknown, ownKitId?: string): Promise<{ ok: true; name: string } | { ok: false; refused: Response }> {
  const names = await env.CONFIG_DB.prepare("SELECT display_name FROM kit WHERE kit_id != ?").bind(ownKitId ?? "").all<{ display_name: string }>();
  const named = validateKitName(raw, groupNameOptions(env, names.results.map((row) => row.display_name)));
  if (!named.ok) return { ok: false, refused: groupRefused(named.error, KIT_NAME_STATUS[named.error]) };
  return named;
}

/**
 * `POST /v0/kits/:kitId/name` `{ displayName }` — renames a phone. The name rules are the ones
 * `POST /v0/kits` applies (checkKitName). Only `display_name` changes: the kit id, its device credential and link, its
 * group, its flow, and its AI and recording switches stay as they were. Recordings store no name: a download made
 * after the rename names its folders with the new name, old calls included.
 *
 * The taken-name check is repeated in the update itself, with SQLite's lower(), so two renames at once to the same
 * name cannot both land for names in A to Z. As with adding, names in other scripts that differ only by case can.
 */
async function renameKitRoute(request: Request, env: Env, kitId: string): Promise<Response> {
  if (!(await operatorOk(request, env)) || !mutationAllowed(request, env)) return unauthorized();
  const body = await readBody(request);
  if (!isRecord(body)) return groupRefused("invalid_message", 400);
  const current = await env.CONFIG_DB.prepare("SELECT display_name FROM kit WHERE kit_id = ?").bind(kitId).first<{ display_name: string }>();
  if (!current) return groupRefused("not_found", 404, { missing: "kit" });
  const named = await checkKitName(env, body.displayName, kitId);
  if (!named.ok) return named.refused;
  const reply = (unchanged: boolean): Response =>
    json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, kitId, displayName: named.name, unchanged }, 200);
  if (named.name === current.display_name) return reply(true);
  const updated = await env.CONFIG_DB.prepare(
    `UPDATE kit SET display_name = ?1 WHERE kit_id = ?2
       AND NOT EXISTS (SELECT 1 FROM kit WHERE lower(display_name) = lower(?1) AND kit_id != ?2)`,
  )
    .bind(named.name, kitId)
    .run();
  if ((updated.meta.changes ?? 0) === 0) {
    const still = await env.CONFIG_DB.prepare("SELECT 1 AS found FROM kit WHERE kit_id = ?").bind(kitId).first();
    return still ? groupRefused("kit_name_taken", 409) : groupRefused("not_found", 404, { missing: "kit" });
  }
  await note(env, "kit_renamed", { kitId });
  return reply(false);
}

/**
 * `POST /v0/kits` — adds a phone. Body
 * `{ displayName, groupId, flowId, adultsOnly? }`. The id is made here, never from the name. The phone starts with
 * AI calls off and no device credential; `adultsOnly: true` stores the audience `adult`, anything else `unknown`.
 * `flowId` is the starter flow. The phone does not share it: the same batch copies that flow's latest applied
 * revision under a new flow id, revision 1, applied, and points only this phone at the copy. Phones that already
 * share the starter, including Desk and Hallway on `flow_agent_first_desk`, are left on it.
 *
 * The copy, the kit row, and the assignment are one batch. Each statement repeats the group, starter, name, and
 * limit checks, and the kit and assignment land only if the copy row with this attempt's stamp was stored, so two
 * adds at once cannot both pass a limit or share the new flow id. It contacts no kit and no provider, and the log
 * line carries only the new kit id.
 *
 * The name check in the WHERE uses SQLite's lower(), which folds only A to Z, while the check before it uses the full
 * name key. So two adds at the same moment of names in other scripts that differ only by case ("Café", "CAFÉ") can
 * both succeed, as with groups (see nameIndexViolation). One at a time, the second is refused.
 */
async function createKitRoute(request: Request, env: Env): Promise<Response> {
  if (!(await operatorOk(request, env)) || !mutationAllowed(request, env)) return unauthorized();
  const body = await readBody(request);
  if (
    !isRecord(body) ||
    typeof body.groupId !== "string" ||
    !ID.test(body.groupId) ||
    typeof body.flowId !== "string" ||
    !ID.test(body.flowId) ||
    (body.adultsOnly !== undefined && typeof body.adultsOnly !== "boolean")
  ) {
    return groupRefused("invalid_message", 400);
  }
  const named = await checkKitName(env, body.displayName);
  if (!named.ok) return named.refused;
  const audience = body.adultsOnly === true ? "adult" : "unknown";
  const starterFlowId = body.flowId;
  // The copy is the starter's newest applied revision, checked under today's strict prompt rules before any write.
  // The batch then copies that revision number, not a newer draft and not a revision that appears later.
  const starter = await env.CONFIG_DB.prepare(
    "SELECT revision, definition_json FROM flow_revision WHERE flow_id = ? AND applied = 1 ORDER BY revision DESC LIMIT 1",
  )
    .bind(starterFlowId)
    .first<{ revision: number; definition_json: string }>();
  if (starter) {
    let parsed: unknown = null;
    try {
      parsed = { ...(JSON.parse(starter.definition_json) as Record<string, unknown>), revision: starter.revision };
    } catch {
      parsed = null;
    }
    // Strict, same as `/flow/new`. A since-banned character is refused and not copied into the new phone's flow.
    const checked = validateFlow(parsed, flowValidationOptions(env));
    if (!checked.ok) return flowRejected(checked.errors, parsed);
    // Server flow ids are `flow_` plus 16 hex characters. Measure the copy json_set will store, not the starter's id.
    const measured = JSON.stringify({
      ...(JSON.parse(starter.definition_json) as Record<string, unknown>),
      flowId: `flow_${"0".repeat(16)}`,
      revision: 1,
    });
    const tooLarge = flowTooLarge(measured);
    if (tooLarge) return tooLarge;
  }
  const starterRevision = starter?.revision ?? -1;
  let created: { kitId: string; flowId: string } | null = null;
  for (let attempt = 0; attempt < FLOW_ID_ATTEMPTS && !created; attempt++) {
    const kitId = `kit_${randomHex(8)}`;
    const flowId = freshFlowId(request, env, attempt);
    const createdAt = flowStamp();
    const allowKit = testFault(request, env, attempt, "skip-kit-insert") ? 0 : 1;
    const [copied, inserted, assigned] = await env.CONFIG_DB.batch([
      env.CONFIG_DB.prepare(
        `INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied)
         SELECT ?1, 1,
           json_set(
             (SELECT definition_json FROM flow_revision
              WHERE flow_id = ?2 AND applied = 1 AND revision = ?9
              ORDER BY revision DESC LIMIT 1),
             '$.flowId', ?1,
             '$.revision', 1
           ),
           ?3, 1
         WHERE NOT EXISTS (SELECT 1 FROM flow_revision WHERE flow_id = ?1)
           AND EXISTS (SELECT 1 FROM flow_revision WHERE flow_id = ?2 AND applied = 1 AND revision = ?9)
           AND EXISTS (SELECT 1 FROM kit_group WHERE group_id = ?4)
           AND NOT EXISTS (SELECT 1 FROM kit WHERE lower(display_name) = lower(?5))
           AND NOT EXISTS (SELECT 1 FROM kit WHERE kit_id = ?8)
           AND (SELECT COUNT(*) FROM kit WHERE group_id = ?4) < ?6
           AND (SELECT COUNT(*) FROM kit) < ?7`,
      ).bind(flowId, starterFlowId, createdAt, body.groupId, named.name, GROUP_LIMITS.maxPhones, KIT_LIMITS.maxKits, kitId, starterRevision),
      env.CONFIG_DB.prepare(
        `INSERT INTO kit (kit_id, display_name, group_id, ai_opt_in, audience)
         SELECT ?1, ?2, ?3, 0, ?4
         WHERE EXISTS (SELECT 1 FROM kit_group WHERE group_id = ?3)
           AND EXISTS (
             SELECT 1 FROM flow_revision
             WHERE flow_id = ?5 AND revision = 1 AND applied = 1 AND created_at = ?6
           )
           AND NOT EXISTS (SELECT 1 FROM kit WHERE lower(display_name) = lower(?2))
           AND NOT EXISTS (SELECT 1 FROM kit WHERE kit_id = ?1)
           AND (SELECT COUNT(*) FROM kit WHERE group_id = ?3) < ?7
           AND (SELECT COUNT(*) FROM kit) < ?8
           AND ?9 = 1`,
      ).bind(kitId, named.name, body.groupId, audience, flowId, createdAt, GROUP_LIMITS.maxPhones, KIT_LIMITS.maxKits, allowKit),
      env.CONFIG_DB.prepare(
        `INSERT INTO flow_assignment (kit_id, flow_id)
         SELECT ?1, ?2
         WHERE EXISTS (SELECT 1 FROM kit WHERE kit_id = ?1)
           AND EXISTS (
             SELECT 1 FROM flow_revision
             WHERE flow_id = ?2 AND revision = 1 AND applied = 1 AND created_at = ?3
           )
           AND NOT EXISTS (SELECT 1 FROM flow_assignment WHERE kit_id = ?1)
           AND NOT EXISTS (SELECT 1 FROM flow_assignment WHERE flow_id = ?2)`,
      ).bind(kitId, flowId, createdAt),
    ]);
    if (wrote(copied) === 1 && wrote(inserted) === 1 && wrote(assigned) === 1) {
      created = { kitId, flowId };
      break;
    }
    // Nothing of this request is kept. A partial copy is removed, then another id is tried.
    if (wrote(copied) > 0 || wrote(inserted) > 0 || wrote(assigned) > 0) {
      await abandonPrivateFlow(env, kitId, flowId);
      continue;
    }
    const taken = await env.CONFIG_DB.prepare("SELECT 1 AS found FROM flow_revision WHERE flow_id = ? LIMIT 1").bind(flowId).first();
    if (taken) continue;
    break;
  }
  if (!created) {
    // Nothing of this request was kept. Say which check refused it, reading the state as it is now.
    const group = await readGroup(env, body.groupId);
    if (!group) return groupRefused("not_found", 404, { missing: "group" });
    const flow = await env.CONFIG_DB.prepare("SELECT 1 AS found FROM flow_revision WHERE flow_id = ? AND applied = 1 LIMIT 1").bind(starterFlowId).first();
    if (!flow) return groupRefused("not_found", 404, { missing: "flow" });
    const now = await env.CONFIG_DB.prepare("SELECT display_name FROM kit").all<{ display_name: string }>();
    if (now.results.some((row) => kitNameKey(row.display_name) === kitNameKey(named.name))) return groupRefused("kit_name_taken", 409);
    // A full group is the more specific reason, so it is named first.
    if (group.kit_count >= GROUP_LIMITS.maxPhones) return groupRefused("group_full", 409);
    if (now.results.length >= KIT_LIMITS.maxKits) return groupRefused("kit_limit", 409);
    // The state changed again between the write and this read, so the reason is not known. Nothing was written,
    // and the same request may pass when sent again.
    return groupRefused("conflict", 409, { retry: true });
  }
  await note(env, "kit_created", { kitId: created.kitId });
  return json(
    {
      contractVersion: CONTRACT_VERSION,
      contractRevision: CONTRACT_REVISION,
      kit: {
        kitId: created.kitId,
        displayName: named.name,
        groupId: body.groupId,
        flowId: created.flowId,
        audience,
        deviceCredential: false,
      },
    },
    201,
  );
}

/**
 * `POST /v0/groups/:groupId` — one Apply for the group form: `displayName` and `ringSeconds`, each optional, made
 * on `baseVersion`. A stale `baseVersion` changes nothing and answers 409 with the version the group has now. The
 * ring policy is not settable: every group rings all of its phones that are not in use. Affects the next ring only.
 */
async function updateGroupRoute(request: Request, env: Env, groupId: string): Promise<Response> {
  if (!(await operatorOk(request, env)) || !mutationAllowed(request, env)) return unauthorized();
  const body = await readBody(request);
  if (!isRecord(body) || !validBaseVersion(body.baseVersion) || "ringPolicy" in body) return groupRefused("invalid_message", 400);
  const current = await readGroup(env, groupId);
  if (!current) return groupRefused("not_found", 404, { missing: "group" });
  if (current.version !== body.baseVersion) return groupRefused("version_conflict", 409, { currentVersion: current.version });
  let displayName = current.display_name;
  if (body.displayName !== undefined) {
    const others = await env.CONFIG_DB.prepare("SELECT display_name FROM kit_group WHERE group_id != ?").bind(groupId).all<{ display_name: string }>();
    const named = validateGroupName(body.displayName, groupNameOptions(env, others.results.map((row) => row.display_name)));
    if (!named.ok) return groupRefused(named.error, GROUP_NAME_STATUS[named.error]);
    displayName = named.name;
  }
  let ringSeconds = current.ring_seconds;
  if (body.ringSeconds !== undefined) {
    if (!ringSecondsValid(body.ringSeconds)) return groupRefused("ring_seconds_out_of_range", 400);
    ringSeconds = body.ringSeconds;
  }
  if (displayName === current.display_name && ringSeconds === current.ring_seconds) {
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, group: groupBody(current), unchanged: true }, 200);
  }
  let changed = 0;
  try {
    const updated = await env.CONFIG_DB.prepare(
      "UPDATE kit_group SET display_name = ?, ring_seconds = ?, version = version + 1 WHERE group_id = ? AND version = ?",
    )
      .bind(displayName, ringSeconds, groupId, body.baseVersion)
      .run();
    changed = updated.meta.changes ?? 0;
  } catch (error) {
    if (!nameIndexViolation(error)) throw error;
    return groupRefused("group_name_taken", 409);
  }
  const after = await readGroup(env, groupId);
  if (!after) return groupRefused("not_found", 404, { missing: "group" });
  // Another edit landed between the read and the write. Nothing of this one was stored.
  if (changed === 0) return groupRefused("version_conflict", 409, { currentVersion: after.version });
  await note(env, "group_updated");
  return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, group: groupBody(after), unchanged: false }, 200);
}

/**
 * `POST /v0/groups/:groupId/delete` — deletes a group only when it has no phones, is not the last group, and is
 * still at `baseVersion`. All three are checked in the delete itself, so a phone moved in at the same moment is
 * never left without a group.
 */
async function deleteGroupRoute(request: Request, env: Env, groupId: string): Promise<Response> {
  if (!(await operatorOk(request, env)) || !mutationAllowed(request, env)) return unauthorized();
  const body = await readBody(request);
  if (!isRecord(body) || !validBaseVersion(body.baseVersion)) return groupRefused("invalid_message", 400);
  const deleted = await env.CONFIG_DB.prepare(
    `DELETE FROM kit_group WHERE group_id = ?1 AND version = ?2
       AND NOT EXISTS (SELECT 1 FROM kit WHERE group_id = ?1)
       AND (SELECT COUNT(*) FROM kit_group) > 1`,
  )
    .bind(groupId, body.baseVersion)
    .run();
  if ((deleted.meta.changes ?? 0) === 0) {
    const current = await readGroup(env, groupId);
    if (!current) return groupRefused("not_found", 404, { missing: "group" });
    if (current.version !== body.baseVersion) return groupRefused("version_conflict", 409, { currentVersion: current.version });
    if (current.kit_count > 0) return groupRefused("group_not_empty", 409);
    return groupRefused("last_group", 409);
  }
  await note(env, "group_deleted");
  return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, groupId, deleted: true }, 200);
}

/**
 * `POST /v0/kits/:kitId/group` — moves one phone to another group. It changes which phones ring together from the
 * next ring. It does not touch the phone's flow assignment, its AI switch, or a call in progress. The group must
 * exist at the moment of the write, so a move can never point a phone at a deleted group.
 */
async function moveKitRoute(request: Request, env: Env, kitId: string): Promise<Response> {
  if (!(await operatorOk(request, env)) || !mutationAllowed(request, env)) return unauthorized();
  const body = await readBody(request);
  if (!isRecord(body) || typeof body.groupId !== "string" || !ID.test(body.groupId)) return groupRefused("invalid_message", 400);
  const groupId = body.groupId;
  const kit = await env.CONFIG_DB.prepare("SELECT group_id FROM kit WHERE kit_id = ?").bind(kitId).first<{ group_id: string }>();
  if (!kit) return groupRefused("not_found", 404, { missing: "kit" });
  const unchanged = kit.group_id === groupId;
  // The size limit is checked in the write itself, so two moves at once cannot both take the last place.
  const moved = await env.CONFIG_DB.prepare(
    `UPDATE kit SET group_id = ?1 WHERE kit_id = ?2 AND EXISTS (SELECT 1 FROM kit_group WHERE group_id = ?1)
       AND (?3 = 1 OR (SELECT COUNT(*) FROM kit WHERE group_id = ?1) < ?4)`,
  )
    .bind(groupId, kitId, unchanged ? 1 : 0, GROUP_LIMITS.maxPhones)
    .run();
  if ((moved.meta.changes ?? 0) === 0) {
    const target = await env.CONFIG_DB.prepare("SELECT 1 AS found FROM kit_group WHERE group_id = ?").bind(groupId).first<{ found: number }>();
    return target ? groupRefused("group_full", 409) : groupRefused("not_found", 404, { missing: "group" });
  }
  if (!unchanged) await note(env, "kit_moved", { kitId });
  return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, kitId, groupId, unchanged }, 200);
}

/**
 * `POST /v0/groups/:groupId/ring` — rings a group by its own settings.
 *
 * `all_idle_kits`: one ring id and one deadline are offered to every phone in the group at once. This route does
 * not read their state first. Each phone's own object accepts or declines: a phone with a call, a ring, or a
 * pick-up in progress is `in_use` and is sent nothing; one with no device link is `offline`. So "phones in use do
 * not ring" is decided where that phone's state lives and cannot be out of date. Each phone that accepts stores
 * the others as its peers; the first pick-up withdraws the ring from them.
 *
 * `one_idle_kit`, and any stored policy this build does not know: phones are tried in id order until one accepts.
 *
 * The ring lasts the group's `ring_seconds`. Nothing retries. A ring never carries a number or dial target.
 */
async function ringGroupRoute(request: Request, env: Env, groupId: string): Promise<Response> {
  if (!(await operatorOk(request, env)) || !mutationAllowed(request, env)) return unauthorized();
  const group = await readGroup(env, groupId);
  if (!group) return groupRefused("not_found", 404, { missing: "group" });
  const members = await env.CONFIG_DB.prepare("SELECT kit_id FROM kit WHERE group_id = ? ORDER BY kit_id").bind(groupId).all<{ kit_id: string }>();
  const kitIds = members.results.map((member) => member.kit_id);
  // A group can still be over the limit: phones added by SQL before adding was checked, or by hand since. Say so; do not ring part of it.
  if (kitIds.length > GROUP_LIMITS.maxPhones) return groupRefused("group_too_large", 409, { maxPhones: GROUP_LIMITS.maxPhones });
  const seconds = ringSecondsValid(group.ring_seconds) ? group.ring_seconds : RING_SECONDS.default;
  const deadline = Date.now() + seconds * 1000;
  const ringId = `ring_${randomHex(8)}`;
  const offer = async (kitId: string, peers: string[]): Promise<"rang" | "in_use" | "offline"> => {
    try {
      const offered = await env.KIT_PRESENCE.getByName(kitId).operatorOfferRing(kitId, ringId, deadline, peers, groupId);
      if (offered.ok) return "rang";
      return offered.error === "busy" ? "in_use" : "offline";
    } catch {
      return "offline";
    }
  };
  const rang: string[] = [];
  const skipped: { kitId: string; why: "in_use" | "offline" }[] = [];
  if (group.ring_policy !== DEFAULT_RING_POLICY) {
    for (const kitId of kitIds) {
      const outcome = await offer(kitId, []);
      if (outcome === "rang") {
        rang.push(kitId);
        break;
      }
      skipped.push({ kitId, why: outcome });
    }
  } else {
    const outcomes = await Promise.all(kitIds.map((kitId) => offer(kitId, kitIds.filter((other) => other !== kitId))));
    for (const [index, kitId] of kitIds.entries()) {
      const outcome = outcomes[index] ?? "offline";
      if (outcome === "rang") rang.push(kitId);
      else skipped.push({ kitId, why: outcome });
    }
  }
  const base = { contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, groupId, retry: false, rang, skipped };
  if (rang.length === 0) return json({ ...base, outcome: "no_answer" }, 200);
  return json({ ...base, outcome: "ringing", ringId, deadline }, 200);
}

/**
 * `POST /v0/groups/:groupId/ring/cancel` — withdraws any ring on each phone now in the group. For a ring this group
 * started, it then withdraws that same ring from the phones it was offered with, so a phone moved to another group
 * while ringing stops too. A ring another group started is not followed: a phone moved in from that group stops,
 * and that group's other phones keep ringing. The one case left to the ring's own time limit: every phone that was
 * ringing has been moved out of the group.
 */
async function cancelGroupRingRoute(request: Request, env: Env, groupId: string): Promise<Response> {
  if (!(await operatorOk(request, env)) || !mutationAllowed(request, env)) return unauthorized();
  const group = await readGroup(env, groupId);
  if (!group) return groupRefused("not_found", 404, { missing: "group" });
  const members = await env.CONFIG_DB.prepare("SELECT kit_id FROM kit WHERE group_id = ? ORDER BY kit_id").bind(groupId).all<{ kit_id: string }>();
  const withdraw = async (kitId: string, ringId?: string): Promise<{ kitId: string; ringId: string; peers: string[]; groupId?: string } | null> => {
    try {
      const result = await env.KIT_PRESENCE.getByName(kitId).operatorCancelRing(kitId, "cancelled", ringId);
      return result.ok && result.withdrawn ? { kitId, ...result.withdrawn } : null;
    } catch {
      return null;
    }
  };
  const here = new Set(members.results.map((member) => member.kit_id));
  const first = (await Promise.all([...here].map((kitId) => withdraw(kitId)))).filter((result) => result !== null);
  const elsewhere = new Map<string, string>();
  for (const result of first) {
    if (result.groupId !== groupId) continue;
    for (const peer of result.peers) if (!here.has(peer)) elsewhere.set(peer, result.ringId);
  }
  const second = (await Promise.all([...elsewhere].map(([kitId, ringId]) => withdraw(kitId, ringId)))).filter((result) => result !== null);
  const cancelled = [...first, ...second].map((result) => result.kitId);
  return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, groupId, cancelled }, 200);
}

async function ringOneIdleKit(request: Request, env: Env, kitId: string): Promise<Response> {
  if (!(await operatorOk(request, env)) || !mutationAllowed(request, env)) return unauthorized();
  const members = await env.CONFIG_DB.prepare(
    // Ordered, so "the first idle kit" is the same kit on every request.
    "SELECT kit_id FROM kit WHERE group_id = (SELECT group_id FROM kit WHERE kit_id = ?) ORDER BY kit_id",
  )
    .bind(kitId)
    .all<{ kit_id: string }>();
  const candidates = [];
  for (const member of members.results) {
    const presence = await env.KIT_PRESENCE.getByName(member.kit_id).getPublicState(member.kit_id);
    const idle = Boolean(presence.ok && presence.state.status === "idle" && !presence.state.session && presence.state.ring === "none");
    candidates.push({ kitId: member.kit_id, idle });
  }
  const chosen = chooseRingTarget(candidates);
  if (!chosen.ok) {
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, outcome: "no_answer", retry: false, kitId: null }, 200);
  }
  const deadline = Date.now() + RING_TIMEOUT_MS;
  const ringId = `ring_${randomHex(8)}`;
  const offered = await env.KIT_PRESENCE.getByName(chosen.kitId).operatorOfferRing(chosen.kitId, ringId, deadline);
  if (!offered.ok) {
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, outcome: "no_answer", retry: false, kitId: null }, 200);
  }
  return json({
    contractVersion: CONTRACT_VERSION,
    contractRevision: CONTRACT_REVISION,
    outcome: "ringing",
    retry: false,
    kitId: chosen.kitId,
    ringId,
    deadline,
  }, 200);
}

async function cancelRing(request: Request, env: Env, kitId: string): Promise<Response> {
  if (!(await operatorOk(request, env)) || !mutationAllowed(request, env)) return unauthorized();
  const kit = await env.CONFIG_DB.prepare("SELECT kit_id FROM kit WHERE kit_id = ?").bind(kitId).first();
  if (!kit) return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "not_found" }, 404);
  const cancelled = await env.KIT_PRESENCE.getByName(kitId).operatorCancelRing(kitId, "cancelled");
  return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, kitId, cancelled: cancelled.ok }, 200);
}

async function kitForBearer(env: Env, request: Request): Promise<{ kitId: string; generation: number } | null> {
  const header = request.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  if (token.length < 32 || token.length > 128) return null;
  const hash = await sha256Hex(token);
  const row = await env.CONFIG_DB.prepare(
    "SELECT kit_id, revoked_at, generation FROM kit_credential WHERE secret_hash = ?",
  )
    .bind(hash)
    .first<{ kit_id: string; revoked_at: string | null; generation: number }>();
  if (!row || row.revoked_at) return null;
  const supplied = request.headers.get("x-yy-kit");
  if (supplied && authorizeDeviceKit(row.kit_id, supplied) === "deny") return null;
  return { kitId: row.kit_id, generation: row.generation };
}

/** The operator a request's session cookie belongs to. Never the session token or any password material. */
interface OperatorIdentity {
  operatorId: string;
  username: string;
}

/**
 * The signed-in operator, or null: no cookie, an unknown, revoked or expired session, or a session whose operator
 * has been removed (the join drops it). Every operator route checks this; `operatorOk` is the yes/no form.
 */
async function operatorSession(request: Request, env: Env): Promise<OperatorIdentity | null> {
  const token = readCookie(request, OPERATOR_SESSION_COOKIE.name);
  if (!token) return null;
  const sessionHash = await sha256Hex(token);
  const row = await env.CONFIG_DB.prepare(
    `SELECT s.expires_at, s.revoked_at, o.operator_id, o.username
     FROM operator_session s
     JOIN operator o ON o.operator_id = s.operator_id
     WHERE s.session_hash = ?`,
  )
    .bind(sessionHash)
    .first<{ expires_at: string; revoked_at: string | null; operator_id: string; username: string }>();
  if (!row || row.revoked_at) return null;
  if (!(Date.parse(row.expires_at) > Date.now())) return null;
  return { operatorId: row.operator_id, username: row.username };
}

async function operatorOk(request: Request, env: Env): Promise<boolean> {
  return (await operatorSession(request, env)) !== null;
}

function mutationAllowed(request: Request, env: Env): boolean {
  return (
    enforceBrowserMutation({
      method: request.method,
      origin: request.headers.get("origin"),
      csrfHeader: request.headers.get(CSRF_HEADER),
      allowedOrigin: env.OPERATOR_ORIGIN,
    }) === "allow"
  );
}

function sessionCookie(token: string, maxAge: number): string {
  return cookieHeader(OPERATOR_SESSION_COOKIE, token, maxAge);
}

function cookieHeader(cookie: { name: string; sameSite: string; path: string }, token: string, maxAge: number): string {
  return `${cookie.name}=${token}; HttpOnly; Secure; SameSite=${cookie.sameSite}; Path=${cookie.path}; Max-Age=${maxAge}`;
}

function bootstrapNotConfigured(): Response {
  // OPERATOR_BOOTSTRAP_TOKEN is missing or shorter than 32 bytes. Setup and reset refuse to run.
  return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "not_configured" }, 503);
}

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return null;
}

async function readBody(request: Request, max = BODY_MAX): Promise<unknown> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > max) return null;
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    total += next.value.byteLength;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(next.value);
  }
  const text = new TextDecoder().decode(concatBytes(chunks));
  if (text.length > max) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function throttleExceeded(env: Env, subject: string, limit: number, windowMs = LOGIN_WINDOW_MS): Promise<boolean> {
  const now = Date.now();
  await env.CONFIG_DB.prepare(
    `INSERT INTO login_throttle (subject, window_start, attempts) VALUES (?, ?, 1)
     ON CONFLICT(subject) DO UPDATE SET
       attempts = CASE WHEN (? - login_throttle.window_start) > ? THEN 1 ELSE login_throttle.attempts + 1 END,
       window_start = CASE WHEN (? - login_throttle.window_start) > ? THEN ? ELSE login_throttle.window_start END`,
  )
    .bind(subject, now, now, windowMs, now, windowMs, now)
    .run();
  const row = await env.CONFIG_DB.prepare("SELECT attempts FROM login_throttle WHERE subject = ?")
    .bind(subject)
    .first<{ attempts: number }>();
  return (row?.attempts ?? 1) > limit;
}

function apiKeyPresent(env: GeminiCredentialEnv): boolean {
  const value = env.GEMINI_API_KEY;
  return typeof value === "string" && value.length > 0;
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function note(env: Env, name: string, fields?: { kitId?: string }): Promise<void> {
  contentFreeEvent(name, fields);
  await recordOperational(env.CONFIG_DB, name);
}

/**
 * Owner lockout recovery: `scripts/reset-operator.mjs` against the owner's own Worker. Throttled per
 * address (shared with setup, 8 per 10 minutes) and capped at RESET_DAILY_CAP attempts per day per bootstrap secret,
 * both counted before the secret is compared. Refuses to run with a bootstrap secret under 32 bytes.
 *
 * Which operator: the optional JSON body `{ "username" }` names it (404 if there is no such operator). With no
 * username, a Worker with exactly one operator resets that one, as before; with more than one it refuses with 400
 * `username_required` rather than guess. Only that operator's password changes, only its sessions are revoked and its
 * trusted devices deleted, and only its own login backoff (its username counter, and its username from this address)
 * is cleared, along with the resetting address's own per-address counter. Other operators stay signed in and keep their
 * counters; other addresses' windows expire on their own.
 */
async function resetOperator(request: Request, env: Env): Promise<Response> {
  if (!mutationAllowed(request, env)) return unauthorized();
  const expected = env.OPERATOR_BOOTSTRAP_TOKEN;
  if (!bootstrapSecretStrong(expected)) return bootstrapNotConfigured();
  const ip = request.headers.get("cf-connecting-ip") ?? "local";
  const ipKey = `boot:${await sha256Hex(`bootstrap\n${ip}`)}`;
  const day = Math.floor(Date.now() / DAY_MS);
  const dayKey = `day:${await sha256Hex(`reset\n${day}\n${await sha256Hex(expected)}`)}`;
  if ((await throttleExceeded(env, ipKey, LOGIN_LIMIT)) || (await throttleExceeded(env, dayKey, RESET_DAILY_CAP, DAY_MS))) {
    await note(env, "reset_throttled");
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "rate_limited" }, 429);
  }
  const presented = request.headers.get("x-yy-bootstrap") ?? "";
  if (!(await timingSafeEqualString(presented, expected))) return unauthorized();
  // No body (or one that is not JSON) names no operator. A JSON body must be an object whose username, if given, is valid.
  const body = await readBody(request);
  if (body !== null && (!isRecord(body) || (body.username !== undefined && (typeof body.username !== "string" || !ID.test(body.username))))) {
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "invalid_message" }, 400);
  }
  const named = isRecord(body) && typeof body.username === "string" ? body.username : null;
  let row: { operator_id: string; username: string } | null;
  if (named !== null) {
    row = await env.CONFIG_DB.prepare("SELECT operator_id, username FROM operator WHERE username = ?")
      .bind(named)
      .first<{ operator_id: string; username: string }>();
  } else {
    // Never LIMIT 1 over several operators: two rows back means the caller has to say which.
    const rows = await env.CONFIG_DB.prepare("SELECT operator_id, username FROM operator ORDER BY created_at, operator_id LIMIT 2").all<{
      operator_id: string;
      username: string;
    }>();
    if (rows.results.length > 1) {
      return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "username_required" }, 400);
    }
    row = rows.results[0] ?? null;
  }
  if (!row) return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "not_found" }, 404);
  const password = randomHex(18);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const passwordHash = await hashPassword(password, salt);
  const now = Date.now();
  const nameKey = `name:${await sha256Hex(`name\n${row.username}`)}`;
  const pairKey = `pair:${await sha256Hex(`pair\n${row.username}\n${ip}`)}`;
  // The resetting address just proved it holds the bootstrap secret, so its own per-address login counter goes too.
  // Other addresses' counters and other operators' name/pair counters are left to expire on their own.
  const addressKey = `ip:${await sha256Hex(`ip\n${ip}`)}`;
  // One D1 batch (one transaction): the new password, and this operator's sessions, devices, and backoff only.
  const [updated] = await env.CONFIG_DB.batch([
    env.CONFIG_DB.prepare("UPDATE operator SET password_hash = ?, password_salt = ? WHERE operator_id = ?").bind(passwordHash, hex(salt), row.operator_id),
    env.CONFIG_DB.prepare("DELETE FROM login_throttle WHERE subject IN (?, ?, ?)").bind(nameKey, pairKey, addressKey),
    env.CONFIG_DB.prepare("DELETE FROM operator_trusted_device WHERE operator_id = ?").bind(row.operator_id),
    env.CONFIG_DB.prepare("UPDATE operator_session SET revoked_at = ? WHERE operator_id = ? AND revoked_at IS NULL").bind(new Date(now).toISOString(), row.operator_id),
  ]);
  // Removed by another operator between the read and the write: there is no password to hand out.
  if ((updated?.meta.changes ?? 0) === 0) {
    return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: "not_found" }, 404);
  }
  await note(env, "operator_reset");
  return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, username: row.username, password }, 200);
}

function unauthorized(): Response {
  contentFreeEvent("auth_failed");
  return json(
    { contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error: AUTH_BOUNDARY.publicAuthError },
    401,
  );
}

/** What the call download routes (call-export.ts) borrow from this file: the same session, origin and log rules. */
const exportDeps: ExportDeps = {
  json: (body, status) =>
    json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, ...(body as Record<string, unknown>) }, status),
  unauthorized,
  operatorOk,
  mutationAllowed,
  readBody: (request) => readBody(request),
  note,
};

/** What the dashboard test call (test-call.ts) borrows from this file: the session check, the throttle and the envelopes. */
const testCallDeps: TestCallDeps = {
  operatorOk,
  throttleExceeded,
  unauthorized,
  json: (body, status) =>
    json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, ...(body as Record<string, unknown>) }, status),
};
// The TestCallRoom Durable Object runs in this module graph too; it gets the same helpers without this module
// exporting them.
provideTestCallDeps(testCallDeps);

function json(body: unknown, status: number, extra?: Record<string, string | string[]>): Response {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  for (const [key, value] of Object.entries(extra ?? {})) {
    for (const item of Array.isArray(value) ? value : [value]) headers.append(key, item);
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
