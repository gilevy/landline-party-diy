// Operator bulk export of DIY call recordings. Docs: docs/EXPORT-RECORDINGS.md.
//
// The only SQL this process can run is the two SELECT statements built below. Both go through
// assertSelectOnly before wrangler sees them. Object transfer is rclone copy from the operator's
// remote into a local directory, then rclone check. Nothing here uploads, and nothing reads rclone
// credentials: those stay in the rclone config or the environment rclone reads itself.
import { chmodSync, closeSync, constants, existsSync, fchmodSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, writeSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseJsonc } from "./predeploy-check.mjs";

export const WORKER_ROOT = fileURLToPath(new URL("..", import.meta.url));
export const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
export const DEFAULT_CONFIG = fileURLToPath(new URL("../wrangler.test.jsonc", import.meta.url));
export const WRANGLER_PATH = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));

export const CALL_ID = /^call_[0-9a-f]{32}$/;
export const KIT_ID = /^[a-z][a-z0-9_]{1,63}$/;
const AUDIO_KEY = /^calls\/[a-z][a-z0-9_]{1,63}\/call_[0-9a-f]{32}\/audio\.wav$/;
const CAPTURE_STATUSES = new Set(["recording", "saved", "not_saved"]);
const KINDS = new Set(["phone", "ai", "in_network", "emergency"]);
export const MAX_ROWS = 20_000;
export const QUERY_LIMIT = MAX_ROWS + 1;
export const WRANGLER_TIMEOUT_MS = 120_000;
export const RCLONE_TIMEOUT_MS = 30 * 60_000;
/** Same short codes and words as shared/schema/flow.ts. Emergency calls are never stored as a party. */
export const EMERGENCY_NUMBERS = ["911", "112", "999", "000", "110", "119", "933", "100", "101", "102", "108", "190", "911911"];
export const EMERGENCY_WORDS = ["emergency", "pstn", "sos", "police", "ambulance", "fire_dept"];
const PREFIX_EXCLUDED = new Set(["000", "100", "101", "110"]);
const NAME_MAX = 40;

export const PRIVACY_REMINDER =
  "Keep the output directory on an encrypted disk. Revoke the read-only R2 token when the export is finished. This script downloads into that directory and does not upload.";

const FORBIDDEN_SQL =
  /\b(insert|update|delete|drop|alter|create|attach|detach|pragma|replace|reindex|vacuum|analyze|begin|commit|rollback|grant|revoke|into|load_extension|truncate|union|intersect|except|explain|values)\b/i;
const REFUSED_FLAG = /secret|token|password|credential|key/i;

export class ExportError extends Error {
  constructor(code, message, exitCode = 1) {
    super(message);
    this.name = "ExportError";
    this.code = code;
    this.exitCode = exitCode;
  }
}

/** Any token that contains one of these, in any case, hides the rest of the line. */
const TOKEN_MARKS = ["pwd", "pass", "secret", "token", "auth", "cookie", "key", "sig", "cred", "session", "connection", "bearer", "jwt", "dsn", "otp", "pw"];

const MARK_RE = new RegExp(TOKEN_MARKS.join("|"), "i");

function tokenHasSecret(token) {
  return MARK_RE.test(token);
}

/** One left-to-right pass. Slashes break tokens, so a filesystem path is not treated as a secret. */
function redactTokenRuns(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const start = i;
    while (i < text.length && isSecretChar(text[i])) i += 1;
    if (i === start) {
      while (i < text.length && !isSecretChar(text[i])) i += 1;
      out += text.slice(start, i);
      continue;
    }
    const token = text.slice(start, i);
    out += shouldRedactToken(token) ? "<redacted>" : token;
  }
  return out;
}

function isSecretChar(ch) {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch === "+" || ch === "-" || ch === "_" || ch === "=";
}

function isWordySegment(token) {
  const parts = token.split(/[-_]/).filter(Boolean);
  if (parts.length < 2) return false;
  return parts.every((part) => /^[a-z]+$/.test(part) || /^\d{1,8}$/.test(part));
}

function shouldRedactToken(token) {
  if (token.length < 32 || token.includes("\u0001")) return false;
  if (isWordySegment(token)) return false;
  let hex = true;
  let lower = false;
  let upper = false;
  let digit = false;
  const sample = token.length > 4096 ? token.slice(0, 4096) : token;
  for (let i = 0; i < sample.length; i += 1) {
    const ch = sample[i];
    const isHex = (ch >= "0" && ch <= "9") || (ch >= "a" && ch <= "f") || (ch >= "A" && ch <= "F");
    if (!isHex) hex = false;
    if (ch >= "a" && ch <= "z") lower = true;
    else if (ch >= "A" && ch <= "Z") upper = true;
    else if (ch >= "0" && ch <= "9") digit = true;
  }
  if (hex) return true;
  if (digit && (lower || upper)) return true;
  if (lower && upper) return true;
  if (!upper && !digit && lower && token.length >= 40 && !token.includes("-") && !token.includes("_")) {
    const seen = new Set();
    for (let i = 0; i < sample.length; i += 1) {
      const ch = sample[i];
      if (ch >= "a" && ch <= "z") seen.add(ch);
    }
    if (seen.size >= 8) return true;
  }
  return false;
}

function looksLikePath(word) {
  const core = word.replace(/^[("']+|[)"',:;]+$/g, "");
  if (core.startsWith("./") || core.startsWith("~/") || core.includes("calls/")) return true;
  const segments = core.split("/").filter(Boolean);
  if (segments.length === 0) return false;
  return /^(?:Users|home|tmp|var|usr|opt|Documents|Exports|recordings|private|Volumes|etc|mnt|media|srv|data|run|Library)$/.test(segments[0]);
}

/** An AWS-style secret is one whitespace-delimited word even when it contains `/` or `+`. Paths stay. */
function redactAwsWords(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === " " || text[i] === "\t") {
      const start = i;
      while (i < text.length && (text[i] === " " || text[i] === "\t")) i += 1;
      out += text.slice(start, i);
      continue;
    }
    const start = i;
    while (i < text.length && text[i] !== " " && text[i] !== "\t") i += 1;
    const word = text.slice(start, i);
    const core = word.replace(/^[("']+|[)"',:;]+$/g, "");
    const compact = core.replace(/[^A-Za-z0-9+/]/g, "");
    const mixed = /[a-z]/.test(compact) && /[A-Z]/.test(compact);
    if (!looksLikePath(core) && (core.includes("/") || core.includes("+")) && compact.length >= 32 && /[A-Za-z]/.test(compact) && (/[0-9]/.test(compact) || mixed)) {
      out += "<redacted>";
    } else out += word;
  }
  return out;
}

function isTokenChar(ch) {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  if (c > 127) return /[\p{L}\p{N}]/u.test(ch);
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || ch === "_" || ch === ".";
}

function flagBoundary(prev) {
  if (prev === undefined) return true;
  if (prev === "/" || prev === "\\" || prev === "*") return false;
  return !isTokenChar(prev);
}

function hiddenTail(text, from, ids) {
  const slice = text.slice(from);
  const kept = [...slice.matchAll(/\u0001(\d+)\u0001/g)]
    .filter((match) => String(ids[Number(match[1])] ?? "").startsWith("call_"))
    .map((match) => match[0])
    .join("");
  const rawCalls = [...slice.matchAll(/\bcall_[0-9a-f]{32}\b/g)].map((match) => match[0]).join("");
  return `<redacted>${kept}${rawCalls}`;
}

function decodeEscape(text, i) {
  const n = text[i + 1];
  if (!n) return null;
  if (n === "n" || n === "r" || n === "t" || n === "b" || n === "f" || n === "v" || n === "0") {
    const chars = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "0": "\0" }[n];
    return { chars, next: i + 2 };
  }
  if (n === "\\" || n === '"' || n === "'") return { chars: n, next: i + 2 };
  if (n === "u" && text[i + 2] === "{") {
    const stop = Math.min(text.length, i + 10);
    let end = -1;
    for (let k = i + 3; k < stop; k += 1) {
      if (text[k] === "}") {
        end = k;
        break;
      }
    }
    const hex = end === -1 ? "" : text.slice(i + 3, end);
    const code = parseInt(hex, 16);
    if (end !== -1 && hex.length > 0 && hex.length <= 6 && /^[0-9a-fA-F]+$/.test(hex) && code <= 0x10ffff) {
      return { chars: String.fromCodePoint(code), next: end + 1 };
    }
  }
  if (n === "u" && /^[0-9a-fA-F]{4}/.test(text.slice(i + 2, i + 6))) {
    return { chars: String.fromCodePoint(parseInt(text.slice(i + 2, i + 6), 16)), next: i + 6 };
  }
  if (n === "x" && /^[0-9a-fA-F]{2}/.test(text.slice(i + 2, i + 4))) {
    return { chars: String.fromCharCode(parseInt(text.slice(i + 2, i + 4), 16)), next: i + 4 };
  }
  return null;
}

/** Detection-only text. A recognized escape is replaced by its character. An invalid code point stays literal. */
function detectionView(text) {
  const view = [];
  const map = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\\") {
      const decoded = decodeEscape(text, i);
      if (decoded) {
        for (const ch of decoded.chars) {
          view.push(ch);
          map.push(i);
        }
        i = decoded.next - 1;
        continue;
      }
    }
    view.push(text[i]);
    map.push(i);
  }
  return { view, map };
}

function escapeRemovedView(text) {
  const view = [];
  const map = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\\") {
      const decoded = decodeEscape(text, i);
      if (decoded) {
        i = decoded.next - 1;
        continue;
      }
      continue;
    }
    view.push(text[i]);
    map.push(i);
  }
  return { view, map };
}

function alnumView(text) {
  const view = [];
  const map = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const c = ch.charCodeAt(0);
    const digit = c >= 48 && c <= 57;
    const letter = (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
    if (!digit && !letter) continue;
    view.push(c >= 65 && c <= 90 ? String.fromCharCode(c + 32) : ch);
    map.push(i);
  }
  return { view, map };
}

function scanView(chars, map, textLength) {
  let cut = textLength;
  const orig = (index) => (map ? map[index] : index);
  const consider = (index) => {
    const at = orig(index);
    if (at < cut) cut = at;
  };
  const len = chars.length;
  let quotes = 0;
  let singles = 0;
  let lastQuote = -1;
  let lastSingle = -1;
  let i = 0;
  while (i < len) {
    const ch = chars[i];
    if (ch === '"') {
      quotes += 1;
      lastQuote = i;
    } else if (ch === "'") {
      singles += 1;
      lastSingle = i;
    }
    if (isTokenChar(ch)) {
      let j = i + 1;
      while (j < len && isTokenChar(chars[j])) j += 1;
      const piece = typeof chars === "string" ? chars.slice(i, j) : chars.slice(i, j).join("");
      if (tokenHasSecret(piece)) consider(i);
      i = j;
      continue;
    }
    if (ch === "-" && flagBoundary(i === 0 ? undefined : chars[i - 1])) {
      const second = chars[i + 1];
      if (second === "u" || second === "p") consider(Math.min(i + 2, len - 1));
      else if (second === "-") {
        let j = i + 2;
        while (j < len && isTokenChar(chars[j]) && chars[j] !== ".") j += 1;
        const name = (typeof chars === "string" ? chars.slice(i + 2, j) : chars.slice(i + 2, j).join("")).toLowerCase();
        if (name === "user" || name === "password") consider(Math.min(j, len - 1));
      }
    }
    i += 1;
  }
  if (quotes % 2 === 1 && lastQuote >= 0) consider(lastQuote);
  if (singles % 2 === 1 && lastSingle >= 0) consider(lastSingle);
  return cut;
}

function scanMarks(chars, map, textLength) {
  const flat = chars.join("");
  let cut = textLength;
  for (const word of TOKEN_MARKS) {
    let from = 0;
    while (from <= flat.length - word.length) {
      const at = flat.indexOf(word, from);
      if (at < 0) break;
      const origin = map[at];
      if (origin < cut) cut = origin;
      from = at + 1;
    }
  }
  return cut;
}

function wordStart(text, cut) {
  if (cut >= text.length || text[cut] === " " || text[cut] === "\t") return cut;
  let i = cut;
  while (i > 0 && text[i - 1] !== " " && text[i - 1] !== "\t") i -= 1;
  return i;
}

/** Earliest original offset any detection view wants hidden, then the start of that word. */
function earliestCut(text) {
  let cut = scanView(text, null, text.length);
  if (text.includes("\\")) {
    const decoded = detectionView(text);
    cut = Math.min(cut, scanView(decoded.view, decoded.map, text.length));
    const removed = escapeRemovedView(text);
    cut = Math.min(cut, scanView(removed.view, removed.map, text.length));
  }
  if (/[^A-Za-z0-9 \t]/.test(text)) {
    const flat = alnumView(text);
    cut = Math.min(cut, scanMarks(flat.view, flat.map, text.length));
  }
  if (cut >= text.length) return text.length;
  return wordStart(text, cut);
}

function redactUrls(text) {
  return text.replace(/:\/\/[^/\s]*@/g, "://<redacted>@");
}

/** Hides credential-shaped text. A path is split on `/`, so it is not one token. Call ids are restored afterwards. */
export function scrub(text) {
  const lines = String(text).split("\n");
  return lines
    .map((line) => {
      try {
        return scrubLine(line);
      } catch {
        return "<redacted>";
      }
    })
    .join("\n");
}

function scrubLine(line) {
  const ids = [];
  const keep = (id) => {
    ids.push(id);
    return `\u0001${ids.length - 1}\u0001`;
  };
  const cut = earliestCut(line);
  const head = line.slice(0, cut);
  let out = head.replace(/\bkit_[a-z0-9_]{1,60}\b/g, keep).replace(/\bcall_[0-9a-f]{32}\b/g, keep);
  out = out.replace(/\bAKIA[0-9A-Z]{16}\b/g, "<redacted>");
  out = redactUrls(out);
  out = redactAwsWords(out);
  out = redactTokenRuns(out);
  if (cut < line.length) out += hiddenTail(line, cut, ids);
  return out.replace(/\u0001(\d+)\u0001/g, (_mark, index) => ids[Number(index)]);
}

/**
 * Accepts one SELECT statement and rejects everything else. String literals are masked first so a
 * quoted word cannot hide a semicolon, and it also cannot trip the keyword check. There is no path
 * that passes operator text through here: the two builders are the only callers that produce SQL.
 */
export function assertSelectOnly(sql) {
  if (typeof sql !== "string") {
    throw new ExportError("sql_refused", "refusing a query that is not a single SELECT", 2);
  }
  const trimmed = sql.trim();
  if (trimmed.length === 0 || /[^\t\x20-\x7e]/.test(trimmed) || /--|\/\*|\*\//.test(trimmed) || /["`]/.test(trimmed)) {
    throw new ExportError("sql_refused", "refusing a query that is not a single SELECT", 2);
  }
  let masked = "";
  let inString = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (inString) {
      if (ch === "'" && trimmed[i + 1] === "'") {
        i += 1;
        continue;
      }
      if (ch === "'") {
        inString = false;
        masked += "''";
      }
      continue;
    }
    if (ch === "'") {
      inString = true;
      continue;
    }
    masked += ch;
  }
  if (inString || masked.includes(";") || !/^select\b/i.test(masked) || FORBIDDEN_SQL.test(masked)) {
    throw new ExportError("sql_refused", "refusing a query that is not a single SELECT", 2);
  }
  return trimmed;
}

function sqlInt(value) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ExportError("bad_time", "a time filter must be a UTC timestamp in milliseconds", 2);
  }
  return String(value);
}

function sqlKit(value) {
  if (typeof value !== "string" || !KIT_ID.test(value)) {
    throw new ExportError("bad_args", "--kit does not match a kit id", 2);
  }
  return value;
}

function filterClauses(alias, filters) {
  const clauses = [];
  // Half-open on started_at: [since, until). Adjacent windows share no call and leave none out.
  if (filters.since != null) clauses.push(`${alias}started_at >= ${sqlInt(filters.since)}`);
  if (filters.until != null) clauses.push(`${alias}started_at < ${sqlInt(filters.until)}`);
  if (filters.kit != null) clauses.push(`${alias}kit_id = '${sqlKit(filters.kit)}'`);
  return clauses;
}

/** True when a call start falls in [since, until). A missing bound is open on that side. */
export function startedInRange(startedAt, since, until) {
  if (since != null && startedAt < since) return false;
  if (until != null && startedAt >= until) return false;
  return true;
}

/** One SELECT of call_capture. Both bounds are started_at, and until is exclusive. */
export function buildManifestQuery(filters) {
  const where = filterClauses("", filters);
  const sql = [
    "SELECT call_id, kit_id, started_at, ended_at, audio_bytes, status, expires_at",
    "FROM call_capture",
    where.length ? `WHERE ${where.join(" AND ")}` : "",
    "ORDER BY started_at, call_id",
    `LIMIT ${QUERY_LIMIT}`,
  ]
    .filter(Boolean)
    .join(" ");
  return assertSelectOnly(sql);
}

/**
 * Answered call_log rows in range, left-joined to call_capture. A row with no saved recording is
 * classified later. other_party is masked before it is written or printed.
 */
export function buildGapQuery(filters) {
  const where = ["l.outcome = 'answered'", ...filterClauses("l.", filters)];
  const sql = [
    "SELECT l.call_id AS call_id, l.kit_id AS kit_id, l.started_at AS started_at, l.ended_at AS ended_at,",
    "l.direction AS direction, l.kind AS kind, l.outcome AS outcome, l.other_party AS other_party,",
    "c.status AS capture_status, c.expires_at AS capture_expires_at",
    "FROM call_log l",
    "LEFT JOIN call_capture c ON c.call_id = l.call_id AND c.kit_id = l.kit_id",
    `WHERE ${where.join(" AND ")}`,
    "ORDER BY l.started_at, l.call_id",
    `LIMIT ${QUERY_LIMIT}`,
  ].join(" ");
  return assertSelectOnly(sql);
}

function daysInMonth(year, month) {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month] ?? 0;
}

/** A real UTC calendar day, or null. Date.parse is not used: it would roll 2026-02-30 into March. */
function utcMidnight(year, month, day) {
  if (year < 2000 || year > 9999 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null;
  return Date.UTC(year, month - 1, day);
}

/**
 * A UTC instant. A calendar day is that midnight. An ISO instant must be `...Z` with an uppercase
 * Z. Lowercase z, numeric offsets, and locale strings are refused. Both bounds use this same
 * instant; the SQL treats until as exclusive.
 */
export function parseBound(value) {
  if (typeof value !== "string" || value.length === 0 || /[a-z]/.test(value)) {
    throw new ExportError("bad_time", "--since and --until need a UTC instant such as 2026-11-01T00:00:00Z", 2);
  }
  if (/^\d+$/.test(value)) {
    if (value.length !== 13) {
      throw new ExportError("bad_time", "--since and --until need a UTC instant or 13-digit Unix milliseconds", 2);
    }
    const ms = Number(value);
    const year = new Date(ms).getUTCFullYear();
    if (!Number.isSafeInteger(ms) || year < 2000 || year > 9999) {
      throw new ExportError("bad_time", "--since and --until must be in the year 2000 or later", 2);
    }
    return ms;
  }
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (day) {
    const year = Number(day[1]);
    const month = Number(day[2]);
    const date = Number(day[3]);
    if (year < 2000 || year > 9999) {
      throw new ExportError("bad_time", "--since and --until must be in the year 2000 or later", 2);
    }
    const ms = utcMidnight(year, month, date);
    if (ms == null) throw new ExportError("bad_time", "--since and --until need a real UTC calendar day", 2);
    return ms;
  }
  const instant = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/.exec(value);
  if (!instant) {
    throw new ExportError("bad_time", "--since and --until need a UTC instant such as 2026-11-01T00:00:00Z", 2);
  }
  const year = Number(instant[1]);
  const month = Number(instant[2]);
  const date = Number(instant[3]);
  const hour = Number(instant[4]);
  const minute = Number(instant[5]);
  const second = Number(instant[6]);
  const fraction = instant[7] ? instant[7].padEnd(3, "0") : "0";
  if (year < 2000 || year > 9999) {
    throw new ExportError("bad_time", "--since and --until must be in the year 2000 or later", 2);
  }
  if (utcMidnight(year, month, date) == null || hour > 23 || minute > 59 || second > 59) {
    throw new ExportError("bad_time", "--since and --until need a real UTC instant", 2);
  }
  return Date.UTC(year, month - 1, date, hour, minute, second, Number(fraction));
}

function takeValue(argv, index, name) {
  const token = argv[index];
  const eq = token.indexOf("=");
  if (eq !== -1) return { value: token.slice(eq + 1), next: index };
  const value = argv[index + 1];
  if (typeof value !== "string" || value.length === 0 || value.startsWith("-")) {
    throw new ExportError("bad_args", `${name} needs a value`, 2);
  }
  return { value, next: index + 1 };
}

function canonicalFlag(name) {
  if (name === "-c") return "--config";
  if (name === "-h") return "--help";
  return name;
}

/** Flags only. SQL, a local D1, and credential fields are refused so they cannot reach a command. */
export function parseArgs(argv) {
  if (!Array.isArray(argv)) throw new ExportError("bad_args", "unrecognized argument", 2);
  const parsed = {
    help: false,
    dryRun: false,
    force: false,
    allowConfig: false,
    redownloadMismatched: true,
    allowGlobalWrangler: false,
    config: null,
    out: null,
    remote: null,
    since: null,
    until: null,
    kit: null,
    databaseId: null,
  };
  const seen = new Set();
  const see = (name) => {
    const canon = canonicalFlag(name);
    if (seen.has(canon)) throw new ExportError("bad_args", "a flag was given twice", 2);
    seen.add(canon);
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (typeof token !== "string" || !token.startsWith("-")) throw new ExportError("bad_args", "unrecognized argument", 2);
    const eq = token.indexOf("=");
    const name = eq === -1 ? token : token.slice(0, eq);
    if (REFUSED_FLAG.test(name)) throw new ExportError("bad_args", "credentials are not accepted as arguments", 2);
    if (name === "--sql" || name === "--command" || name === "--file" || name === "--local" || name === "--upload") {
      throw new ExportError("bad_args", "the SELECT statements and the remote database are fixed by this script", 2);
    }
    see(name);
    const known = name === "--help" || name === "-h" || name === "--dry-run" || name === "--force" || name === "--allow-config" || name === "--allow-global-wrangler" || name === "--no-redownload" || name === "--out" || name === "--remote" || name === "--config" || name === "-c" || name === "--since" || name === "--until" || name === "--database-id" || name === "--kit";
    if (!known) throw new ExportError("bad_args", `unknown flag ${name}`, 2);
    if (name === "--help" || name === "-h") {
      if (eq !== -1) throw new ExportError("bad_args", "unrecognized argument", 2);
      parsed.help = true;
      continue;
    }
    if (name === "--dry-run" || name === "--force" || name === "--allow-config" || name === "--allow-global-wrangler" || name === "--no-redownload") {
      if (eq !== -1) throw new ExportError("bad_args", "unrecognized argument", 2);
      if (name === "--dry-run") parsed.dryRun = true;
      else if (name === "--force") parsed.force = true;
      else if (name === "--allow-config") parsed.allowConfig = true;
      else if (name === "--allow-global-wrangler") parsed.allowGlobalWrangler = true;
      else parsed.redownloadMismatched = false;
      continue;
    }
    const valued = takeValue(argv, i, name);
    i = valued.next;
    if (valued.value.length === 0) throw new ExportError("bad_args", `${name} needs a value`, 2);
    if (name === "--out") parsed.out = valued.value;
    else if (name === "--remote") parsed.remote = valued.value;
    else if (name === "--config" || name === "-c") parsed.config = valued.value;
    else if (name === "--since") parsed.since = parseBound(valued.value);
    else if (name === "--until") parsed.until = parseBound(valued.value);
    else if (name === "--database-id") parsed.databaseId = assertDatabaseId(valued.value);
    else if (name === "--kit") {
      if (!KIT_ID.test(valued.value)) throw new ExportError("bad_args", "--kit does not match a kit id", 2);
      parsed.kit = valued.value;
    } else throw new ExportError("bad_args", "unrecognized argument", 2);
  }
  return parsed;
}

export function assertDatabaseId(value) {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw new ExportError("bad_args", "--database-id must be the D1 database UUID", 2);
  }
  const id = value.toLowerCase();
  if (id === "00000000-0000-0000-0000-000000000000") {
    throw new ExportError("bad_args", "--database-id must be the real D1 database UUID", 2);
  }
  return id;
}

export function assertRemote(remote, bucketName) {
  if (typeof remote !== "string") {
    throw new ExportError("bad_args", "--remote must be an rclone remote such as r2calls:bucket", 2);
  }
  const value = remote.trim().replace(/\/+$/, "");
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}:[A-Za-z0-9._/-]*$/.test(value) || value.includes("..")) {
    throw new ExportError("bad_args", "--remote must be an rclone remote such as r2calls:bucket", 2);
  }
  const bucket = value.slice(value.indexOf(":") + 1);
  if (bucketName && bucket !== bucketName) {
    throw new ExportError("bad_args", "--remote must name the CALL_CAPTURE bucket", 2);
  }
  return value;
}

/** Case-folded on macOS. The script does not run on Windows; the win32 fold is only used when a caller passes that platform. */
export function isInsideRepo(child, parent, platform = process.platform) {
  const fold = (entry) => (platform === "darwin" || platform === "win32" ? entry.toLowerCase() : entry);
  const rel = path.relative(fold(path.resolve(parent)), fold(path.resolve(child)));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function realPathOf(target) {
  try {
    return realpathSync(target);
  } catch {
    return null;
  }
}

/**
 * A local directory outside the checkout. Existing symlinks are resolved. A dangling symlink is
 * refused. Comparison uses realpath and ignores case on macOS. The script does not run on Windows.
 */
export function assertLocalOutput(out, repoRoot = REPO_ROOT, platform = process.platform) {
  if (typeof out !== "string" || out.trim() === "" || out.includes("\0") || out.includes(":")) {
    throw new ExportError("bad_args", "--out must be a local directory outside this repository", 2);
  }
  const resolved = path.resolve(out);
  const root = path.parse(resolved).root;
  if (resolved === root || resolved.includes(":")) {
    throw new ExportError("bad_args", "--out must be a local directory outside this repository", 2);
  }
  let cursor = root;
  const parts = resolved.slice(root.length).split(path.sep).filter(Boolean);
  const pending = [];
  for (const part of parts) {
    if (pending.length > 0) {
      pending.push(part);
      continue;
    }
    const next = path.join(cursor, part);
    let stat;
    try {
      stat = lstatSync(next);
    } catch {
      pending.push(part);
      continue;
    }
    if (stat.isSymbolicLink()) {
      const real = realPathOf(next);
      if (!real) throw new ExportError("bad_args", "--out must not be a dangling symlink", 2);
      cursor = real;
    } else cursor = next;
  }
  if (pending.length > 0) cursor = path.resolve(cursor, ...pending);
  const repoReal = realPathOf(repoRoot) ?? path.resolve(repoRoot);
  if (cursor.includes(":") || isInsideRepo(cursor, repoReal, platform)) {
    throw new ExportError("bad_args", "--out must be a local directory outside this repository", 2);
  }
  return cursor;
}

/** An existing directory with anything in it needs --force, so a rerun is deliberate. */
export function assertOutputReady(out, force) {
  let stat;
  try {
    stat = lstatSync(out);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) {
    const real = realPathOf(out);
    if (!real) throw new ExportError("bad_args", "--out must not be a dangling symlink", 2);
    stat = lstatSync(real);
  }
  if (!stat.isDirectory()) throw new ExportError("bad_args", "--out must be a directory", 2);
  if (readdirSync(out).length > 0 && !force) {
    throw new ExportError("bad_args", "--out is not empty; pass --force to use it again", 2);
  }
}

export function assertCallsDir(out) {
  const calls = path.join(out, "calls");
  let stat;
  try {
    stat = lstatSync(calls);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) throw new ExportError("bad_args", "calls/ must be a real directory", 2);
}

export function readCaptureConfig(configPath) {
  let config;
  try {
    config = parseJsonc(readFileSync(configPath, "utf8"));
  } catch {
    throw new ExportError("bad_config", "the wrangler config could not be read", 2);
  }
  const databases = Array.isArray(config.d1_databases) ? config.d1_databases : [];
  const database = databases.find((entry) => entry && entry.binding === "CONFIG_DB");
  const buckets = Array.isArray(config.r2_buckets) ? config.r2_buckets : [];
  const bucket = buckets.find((entry) => entry && entry.binding === "CALL_CAPTURE");
  const databaseName = database && typeof database.database_name === "string" ? database.database_name : "";
  const databaseId = database && typeof database.database_id === "string" ? database.database_id : "";
  const bucketName = bucket && typeof bucket.bucket_name === "string" ? bucket.bucket_name : "";
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(databaseName)) {
    throw new ExportError("bad_config", "CONFIG_DB database_name is missing from the wrangler config", 2);
  }
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(bucketName)) {
    throw new ExportError("bad_config", "CALL_CAPTURE bucket_name is missing from the wrangler config", 2);
  }
  return { databaseName, databaseId, bucketName };
}

export function isRealDatabaseId(value) {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) && value.toLowerCase() !== "00000000-0000-0000-0000-000000000000";
}

export function databaseIdWarning(databaseId, override) {
  if (override || databaseId == null || databaseId === "") return null;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(databaseId) && databaseId !== "00000000-0000-0000-0000-000000000000") {
    return null;
  }
  return "database_id in the wrangler config is still a placeholder; set it or pass --database-id with --allow-config";
}

export function resolveOptions(parsed, paths = {}) {
  if (!parsed.out || !parsed.remote) throw new ExportError("bad_args", "--out and --remote are required", 2);
  const repoRoot = paths.repoRoot ?? REPO_ROOT;
  const configPath = path.resolve(parsed.config ?? DEFAULT_CONFIG);
  let configReal = null;
  let defaultReal = null;
  try {
    configReal = realpathSync(configPath);
    defaultReal = realpathSync(DEFAULT_CONFIG);
  } catch {
    throw new ExportError("bad_config", "the wrangler config could not be read", 2);
  }
  if ((configReal !== defaultReal || parsed.databaseId) && !parsed.allowConfig) {
    throw new ExportError("bad_config", "pass --allow-config to use another wrangler file or --database-id", 2);
  }
  const capture = readCaptureConfig(configReal);
  const out = assertLocalOutput(parsed.out, repoRoot, paths.platform);
  assertOutputReady(out, parsed.force === true);
  const remote = assertRemote(parsed.remote, capture.bucketName);
  if (parsed.since != null && parsed.until != null && parsed.since >= parsed.until) {
    throw new ExportError("bad_time", "--since must be earlier than --until", 2);
  }
  const resolvedDatabaseId = parsed.databaseId ?? capture.databaseId;
  if (!parsed.dryRun && !isRealDatabaseId(resolvedDatabaseId)) {
    throw new ExportError("bad_config", "database_id in the wrangler config is still a placeholder; set it or pass --database-id with --allow-config", 2);
  }
  return {
    dryRun: parsed.dryRun === true,
    force: parsed.force === true,
    allowConfig: parsed.allowConfig === true,
    redownloadMismatched: parsed.redownloadMismatched !== false,
    allowGlobalWrangler: parsed.allowGlobalWrangler === true,
    configPath: configReal,
    resolvedDatabaseId,
    out,
    remote,
    since: parsed.since ?? null,
    until: parsed.until ?? null,
    kit: parsed.kit ?? null,
    databaseName: capture.databaseName,
    databaseId: capture.databaseId,
    databaseArg: parsed.databaseId ?? capture.databaseName,
    bucketName: capture.bucketName,
    includeFile: path.join(out, "include.txt"),
    now: paths.now ?? Date.now(),
  };
}

function endOfJson(text) {
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") depth += 1;
    else if (ch === "}" || ch === "]") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function isBannerLine(trimmed) {
  if (/^(?:wrangler|Resource location:|Executing on (?:remote|local) database|Cloudflare collects anonymous telemetry)/i.test(trimmed)) return true;
  if (/^update available\b/i.test(trimmed)) return true;
  if (/^[\u2600-\u27BF\u{1F300}-\u{1FAFF}✨⛅🌀📋▲╭│╰─]/u.test(trimmed)) return true;
  return false;
}

/** Banner lines only before the first JSON value, so a row whose text is "Update available" stays. */
function stripBanners(text) {
  const lines = text.split("\n");
  const kept = [];
  let seenJson = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!seenJson && trimmed.startsWith("{") || (!seenJson && trimmed.startsWith("["))) seenJson = true;
    if (!seenJson && trimmed && isBannerLine(trimmed)) continue;
    if (!seenJson && (trimmed.startsWith("{") || trimmed.startsWith("["))) seenJson = true;
    kept.push(line);
  }
  return kept.join("\n");
}

/** Every complete top-level JSON value, in order. Wrangler banners can contain an earlier `{`. */
export function topLevelJsonValues(text) {
  const found = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch !== "{" && ch !== "[") continue;
    const end = endOfJson(text.slice(i));
    if (end < 0) continue;
    const slice = text.slice(i, i + end);
    try {
      JSON.parse(slice);
      found.push(slice);
      i += end - 1;
    } catch {
      // A `{` inside a banner is not a value. Keep scanning.
    }
  }
  return found;
}

function parseJsonValue(stdout) {
  const text = stripBanners(String(stdout).replace(/^\uFEFF/, ""));
  const values = topLevelJsonValues(text);
  if (values.length === 0) throw new ExportError("d1_refused", "D1 output was not JSON");
  return JSON.parse(values[values.length - 1]);
}

/** Wrangler `--json` is one statement result. A write, reported by D1, is refused. */
export function parseD1Results(stdout) {
  const parsed = parseJsonValue(stdout);
  const statements = Array.isArray(parsed) ? parsed : [parsed];
  if (statements.length !== 1) throw new ExportError("d1_refused", "expected one SELECT result");
  const statement = statements[0];
  if (!statement || typeof statement !== "object") throw new ExportError("d1_refused", "D1 did not return a result");
  if (statement.success === false) throw new ExportError("d1_refused", "D1 reported that the SELECT failed");
  const meta = statement.meta && typeof statement.meta === "object" ? statement.meta : {};
  const wrote = Number(meta.rows_written);
  if (meta.changed_db === true || meta.changed_db === 1 || (Number.isFinite(wrote) && wrote > 0)) {
    throw new ExportError("d1_refused", "D1 wrote rows; this script only runs SELECT");
  }
  if (!Array.isArray(statement.results)) throw new ExportError("d1_refused", "D1 result had no rows array");
  if (statement.results.length > MAX_ROWS) {
    throw new ExportError("d1_refused", "too many rows; narrow --since and --until");
  }
  return statement.results;
}

function coerceInt(value) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^(0|[1-9]\d*)$/.test(value)) {
    const n = Number(value);
    if (Number.isSafeInteger(n)) return n;
  }
  return null;
}

function requiredInt(value) {
  const n = coerceInt(value);
  if (n == null) throw new ExportError("bad_row", "a row field was not an integer");
  return n;
}

function optionalInt(value) {
  if (value == null) return null;
  return requiredInt(value);
}

function byTime(a, b) {
  if (a.started_at !== b.started_at) return a.started_at - b.started_at;
  return a.call_id < b.call_id ? -1 : a.call_id > b.call_id ? 1 : 0;
}

function requireIds(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) throw new ExportError("bad_row", "a row was not a record");
  if (typeof row.call_id !== "string" || !CALL_ID.test(row.call_id) || typeof row.kit_id !== "string" || !KIT_ID.test(row.kit_id)) {
    throw new ExportError("bad_row", "a call_id or kit_id did not match the expected shape");
  }
}

/** Manifest rows, restricted to the capture columns. Extra fields from D1 are dropped. */
export function normalizeCaptureRows(rows) {
  const calls = rows.map((row) => {
    requireIds(row);
    if (typeof row.status !== "string" || !CAPTURE_STATUSES.has(row.status)) {
      throw new ExportError("bad_row", "a capture status was not recording, saved, or not_saved");
    }
    return {
      call_id: row.call_id,
      kit_id: row.kit_id,
      started_at: requiredInt(row.started_at),
      ended_at: optionalInt(row.ended_at),
      audio_bytes: optionalInt(row.audio_bytes),
      status: row.status,
      expires_at: requiredInt(row.expires_at),
    };
  });
  calls.sort(byTime);
  const seen = new Set();
  for (const call of calls) {
    if (seen.has(call.call_id)) throw new ExportError("bad_row", "the manifest listed a call id twice");
    seen.add(call.call_id);
  }
  return calls;
}

export function audioKey(call) {
  return `calls/${call.kit_id}/${call.call_id}/audio.wav`;
}

/** Saved calls only. transcript.json is optional on the bucket; listing it still lets rclone copy one when it exists. */
export function includeList(calls) {
  const lines = [];
  for (const call of calls.filter((item) => item.status === "saved").sort(byTime)) {
    const base = `calls/${call.kit_id}/${call.call_id}`;
    lines.push(`${base}/audio.wav`, `${base}/transcript.json`);
  }
  for (const line of lines) {
    if (!/^calls\/[a-z][a-z0-9_]{1,63}\/call_[0-9a-f]{32}\/(audio\.wav|transcript\.json)$/.test(line)) {
      throw new ExportError("bad_row", "an include key did not match calls/<kit>/<call>/audio.wav");
    }
  }
  return lines;
}

function csvCell(value) {
  if (value == null) return "";
  const text = String(value);
  const safe = /^[=+\-@]/.test(text) ? `'${text}` : text;
  if (/[",\n\r]/.test(safe)) return `"${safe.replaceAll('"', '""')}"`;
  return safe;
}

function csvLine(values) {
  return values.map(csvCell).join(",");
}

export function manifestCsv(calls) {
  const header = "call_id,kit_id,started_at,ended_at,audio_bytes,status,expires_at";
  const lines = calls.map((call) =>
    csvLine([call.call_id, call.kit_id, call.started_at, call.ended_at, call.audio_bytes, call.status, call.expires_at]),
  );
  return `${header}\n${lines.join("\n")}${lines.length ? "\n" : ""}`;
}

export function manifestJson(calls, meta) {
  return `${JSON.stringify(
    {
      database: meta.databaseName,
      bucket: meta.bucketName,
      since: meta.since ?? null,
      until: meta.until ?? null,
      kit: meta.kit ?? null,
      calls,
    },
    null,
    2,
  )}\n`;
}

/**
 * saved count against audio.wav files. A saved call whose expires_at has passed is still required:
 * the daily sweep deletes the object and the row together, so a leftover saved row should still be here.
 * reason `expired` tells the operator why a missing file may already be gone.
 */
export function verifyExport(calls, files, now) {
  const saved = calls.filter((call) => call.status === "saved");
  const expected = new Map(saved.map((call) => [audioKey(call), call]));
  const present = new Map();
  const unexpected = [];
  for (const file of files) {
    if (!file || typeof file.path !== "string" || !AUDIO_KEY.test(file.path) || !expected.has(file.path)) {
      unexpected.push(file && typeof file.path === "string" ? file.path : "unknown");
      continue;
    }
    present.set(file.path, file.bytes);
  }
  const missing = [];
  const mismatched = [];
  for (const call of saved) {
    const key = audioKey(call);
    if (!present.has(key)) {
      missing.push({
        call_id: call.call_id,
        kit_id: call.kit_id,
        key,
        reason: call.expires_at != null && call.expires_at <= now ? "expired" : "missing",
      });
      continue;
    }
    const actual = present.get(key);
    if (call.audio_bytes == null || actual !== call.audio_bytes) {
      mismatched.push({
        call_id: call.call_id,
        kit_id: call.kit_id,
        key,
        expected_bytes: call.audio_bytes,
        actual_bytes: actual,
      });
    }
  }
  const audioFiles = files.length;
  const ok = missing.length === 0 && mismatched.length === 0 && unexpected.length === 0 && audioFiles === saved.length;
  return { ok, saved: saved.length, audio_files: audioFiles, missing, mismatched, unexpected };
}

function isEmergencyDigits(digits) {
  if (digits.length === 0) return false;
  if (EMERGENCY_NUMBERS.includes(digits)) return true;
  if (digits.length > 6) return false;
  return EMERGENCY_NUMBERS.some(
    (code) => !PREFIX_EXCLUDED.has(code) && digits.endsWith(code) && digits.length - code.length <= 3 && digits.length > code.length,
  );
}

/** Decimal digits, including Arabic-Indic and Devanagari, as ASCII. Mirrors call-log.ts. */
function asciiDigits(value) {
  let out = "";
  for (const char of value.normalize("NFKC")) {
    if (char >= "0" && char <= "9") {
      out += char;
      continue;
    }
    const code = char.codePointAt(0);
    if (code === undefined || !/\p{Nd}/u.test(char)) {
      out += char;
      continue;
    }
    let start = code;
    while (start > 0 && /\p{Nd}/u.test(String.fromCodePoint(start - 1))) start -= 1;
    const digit = code - start;
    out += digit >= 0 && digit <= 9 ? String(digit) : "";
  }
  return out;
}

function isEmergencyName(value) {
  const tokens = value.toLowerCase().split(/[^a-z]+/).filter((token) => token.length > 0);
  return EMERGENCY_WORDS.some((word) => word.split("_").every((part) => tokens.includes(part)));
}

/**
 * The same mask as the Worker's maskOtherParty: format characters stripped, non-ASCII digits
 * mapped to ASCII, an emergency number or word dropped, and a longer number kept as its last 4.
 */
export function maskParty(value) {
  if (typeof value !== "string") return null;
  const stripped = asciiDigits(value.replace(/\p{Cf}/gu, "").replace(/[\u0000-\u001f\u007f]/g, "")).trim();
  if (!stripped) return null;
  const digits = stripped.replace(/\D/g, "");
  if (isEmergencyDigits(digits)) return null;
  const uri = /^(?:sip|sips|tel):/i.test(stripped);
  if (uri && digits.length === 0) return null;
  const phonePunctuation = /[+\-().]/.test(stripped);
  const onlyPhoneChars = /^[+\d\s().\-]+$/.test(stripped);
  const looksLikeNumber = uri || onlyPhoneChars || (phonePunctuation && digits.length >= 4) || /^[+\d]/.test(stripped);
  if (looksLikeNumber && digits.length > 0 && digits.length < 4) return null;
  if (digits.length >= 5 || (looksLikeNumber && digits.length >= 4)) return digits.slice(-4);
  if (stripped.includes("@")) return null;
  if (isEmergencyName(stripped)) return null;
  const name = [...stripped].slice(0, NAME_MAX).join("").trim();
  return name.length > 0 ? name : null;
}

function normalizeGapRow(row) {
  requireIds(row);
  if (row.outcome !== "answered") throw new ExportError("bad_row", "the gap query returned a call that was not answered");
  const captureStatus = row.capture_status;
  if (captureStatus != null && !CAPTURE_STATUSES.has(captureStatus)) {
    throw new ExportError("bad_row", "a capture status was not recording, saved, or not_saved");
  }
  return {
    call_id: row.call_id,
    kit_id: row.kit_id,
    started_at: requiredInt(row.started_at),
    ended_at: optionalInt(row.ended_at),
    direction: row.direction === "in" || row.direction === "out" ? row.direction : null,
    kind: KINDS.has(row.kind) ? row.kind : null,
    outcome: "answered",
    other_party: maskParty(row.other_party),
    capture_status: captureStatus ?? null,
    capture_expires_at: optionalInt(row.capture_expires_at),
  };
}

/**
 * `null` when the call still has a saved recording inside its retention window.
 * A saved row past `expires_at` is `saved_past_expiry` until verification says the file is not here.
 */
export function gapStatus(row, now) {
  if (row.capture_status == null) return "missing";
  if (row.capture_status === "not_saved") return "not_saved";
  if (row.capture_status === "recording") return "recording";
  if (row.capture_status === "saved") {
    if (row.capture_expires_at != null && row.capture_expires_at <= now) return "saved_past_expiry";
    return null;
  }
  throw new ExportError("bad_row", "a capture status was not recording, saved, or not_saved");
}

/**
 * `saved_past_expiry` only when this run's manifest included the call, the file matched, and the
 * transfer succeeded. Anything else past expiry is `expired`, or `unverified` when the check did
 * not cover it.
 */
export function reconcileGap(entries, verify, context = {}) {
  const failed = new Set([...(verify.missing ?? []).map((item) => item.call_id), ...(verify.mismatched ?? []).map((item) => item.call_id)]);
  const savedIds = context.savedIds ?? null;
  const transferOk = context.transferOk !== false;
  return entries.map((entry) => {
    if (entry.capture_status !== "saved_past_expiry") return entry;
    const inManifest = savedIds == null ? false : savedIds.has(entry.call_id);
    if (inManifest && transferOk && !failed.has(entry.call_id)) return entry;
    if (inManifest && !failed.has(entry.call_id)) return { ...entry, capture_status: "unverified" };
    if (!inManifest) return { ...entry, capture_status: "unverified" };
    return { ...entry, capture_status: "expired" };
  });
}

export function gapEntries(rows, now) {
  const entries = [];
  const seen = new Set();
  for (const row of rows.map(normalizeGapRow)) {
    if (seen.has(row.call_id)) throw new ExportError("bad_row", "the gap report listed a call id twice");
    seen.add(row.call_id);
    const capture_status = gapStatus(row, now);
    if (capture_status == null) continue;
    entries.push({
      call_id: row.call_id,
      kit_id: row.kit_id,
      started_at: row.started_at,
      ended_at: row.ended_at,
      direction: row.direction,
      kind: row.kind,
      outcome: row.outcome,
      capture_status,
      other_party: row.other_party,
    });
  }
  entries.sort(byTime);
  return entries;
}

export function gapSummary(entries) {
  const counts = { missing: 0, not_saved: 0, recording: 0, expired: 0, unverified: 0, saved_past_expiry: 0 };
  for (const entry of entries) {
    if (counts[entry.capture_status] == null) counts[entry.capture_status] = 0;
    counts[entry.capture_status] += 1;
  }
  return counts;
}

export function formatGapSummary(entries) {
  const counts = gapSummary(entries);
  const without = counts.missing + counts.not_saved + counts.recording + counts.expired + counts.unverified;
  return `gap ${without} answered calls without a saved recording: missing ${counts.missing}, not_saved ${counts.not_saved}, recording ${counts.recording}, expired ${counts.expired}, unverified ${counts.unverified}; saved_past_expiry ${counts.saved_past_expiry}`;
}

export function formatGapLine(entry) {
  return [entry.call_id, entry.kit_id, entry.capture_status, entry.started_at, entry.ended_at ?? "", entry.other_party ?? ""].join(" ");
}

export function gapCsv(entries) {
  const header = "call_id,kit_id,started_at,ended_at,direction,kind,outcome,capture_status,other_party";
  const lines = entries.map((entry) =>
    csvLine([
      entry.call_id,
      entry.kit_id,
      entry.started_at,
      entry.ended_at,
      entry.direction,
      entry.kind,
      entry.outcome,
      entry.capture_status,
      entry.other_party,
    ]),
  );
  return `${header}\n${lines.join("\n")}${lines.length ? "\n" : ""}`;
}

export function gapJson(entries) {
  return `${JSON.stringify({ calls: entries }, null, 2)}\n`;
}

/** audio.wav files under calls/<kit>/<call>/. Symlinks are skipped. transcript.json is never opened. */
export function listAudioFiles(root) {
  const callsDir = path.join(root, "calls");
  if (!existsSync(callsDir)) return [];
  const rootStat = lstatSync(callsDir);
  if (rootStat.isSymbolicLink()) throw new ExportError("bad_args", "calls/ must be a real directory", 2);
  if (!rootStat.isDirectory()) return [];
  const found = [];
  for (const kit of readdirSync(callsDir, { withFileTypes: true })) {
    if (!kit.isDirectory() || kit.isSymbolicLink() || !KIT_ID.test(kit.name)) continue;
    const kitDir = path.join(callsDir, kit.name);
    for (const call of readdirSync(kitDir, { withFileTypes: true })) {
      if (!call.isDirectory() || call.isSymbolicLink() || !CALL_ID.test(call.name)) continue;
      const audioPath = path.join(kitDir, call.name, "audio.wav");
      let stat;
      try {
        stat = lstatSync(audioPath);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      found.push({ path: `calls/${kit.name}/${call.name}/audio.wav`, bytes: stat.size });
    }
  }
  return found;
}

function wranglerArgs(options, sql) {
  return ["d1", "execute", options.databaseArg ?? options.databaseName, "--remote", "--json", "--command", assertSelectOnly(sql), "-c", options.configPath];
}

export function parseCheckReport(text) {
  const differed = [];
  for (const line of String(text).split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length < 2) continue;
    const kind = trimmed[0];
    const file = trimmed.slice(1).trim();
    if ((kind === "*" || kind === "-") && file.length > 0) differed.push(file);
  }
  return differed;
}

/** The source is the remote and the destination is the local directory. copy and check only. */
export function assertDownloadArgs(args, remote, out) {
  if (!Array.isArray(args) || (args[0] !== "copy" && args[0] !== "check") || args[1] !== remote || args[2] !== out) {
    throw new ExportError("upload_refused", "object transfer must read the rclone remote and write the local directory", 2);
  }
  if (String(out).includes(":") || args.includes("sync") || args.includes("move") || args.includes("copyto")) {
    throw new ExportError("upload_refused", "object transfer must read the rclone remote and write the local directory", 2);
  }
}

export function buildPlan(options) {
  const manifestSql = buildManifestQuery(options);
  const gapSql = buildGapQuery(options);
  const copyArgs = [
    "copy",
    options.remote,
    options.out,
    "--include-from",
    options.includeFile,
    "--size-only",
    "--retries",
    "3",
    "--low-level-retries",
    "10",
    "--stats-one-line",
  ];
  const checkArgs = ["check", options.remote, options.out, "--include-from", options.includeFile, "--one-way", "--combined", "-"];
  const redownloadArgs = [
    "copy",
    options.remote,
    options.out,
    "--include-from",
    path.join(options.out, "redownload.txt"),
    "--ignore-times",
    "--retries",
    "3",
    "--low-level-retries",
    "10",
    "--stats-one-line",
  ];
  assertDownloadArgs(copyArgs, options.remote, options.out);
  assertDownloadArgs(checkArgs, options.remote, options.out);
  assertDownloadArgs(redownloadArgs, options.remote, options.out);
  return {
    manifestSql,
    gapSql,
    manifest: { command: "wrangler", args: wranglerArgs(options, manifestSql) },
    gap: { command: "wrangler", args: wranglerArgs(options, gapSql) },
    copy: { command: "rclone", args: copyArgs },
    check: { command: "rclone", args: checkArgs },
    redownload: { command: "rclone", args: redownloadArgs },
    databaseName: options.databaseName,
    databaseArg: options.databaseArg ?? options.databaseName,
    bucketName: options.bucketName,
    configPath: options.configPath,
    out: options.out,
    remote: options.remote,
    since: options.since ?? null,
    until: options.until ?? null,
    kit: options.kit ?? null,
  };
}

function quoteArg(arg) {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) return arg;
  return `'${String(arg).replaceAll("'", `'\\''`)}'`;
}

function formatCommand(spec) {
  return [spec.command, ...spec.args].map(quoteArg).join(" ");
}

function formatInstant(label, value) {
  if (value == null) return `${label} (none)`;
  return `${label} ${new Date(value).toISOString()} (${value})`;
}

export function formatDatabaseLine(options) {
  if (options.databaseArg && options.databaseArg !== options.databaseName) return `database id ${options.databaseArg}`;
  const id = options.resolvedDatabaseId ?? options.databaseId ?? "";
  return id ? `database ${options.databaseName} id ${id}` : `database ${options.databaseName}`;
}

export function formatDryRun(plan) {
  const idWarning = databaseIdWarning(plan.databaseId, plan.databaseArg !== plan.databaseName ? plan.databaseArg : null);
  return [
    PRIVACY_REMINDER,
    "Dry run. The queries and rclone commands below were not executed.",
    formatDatabaseLine(plan),
    ...(plan.databaseArg && plan.databaseArg !== plan.databaseName
      ? ["--database-id selects a database by id and requires --allow-config."]
      : []),
    `bucket ${plan.bucketName}`,
    `config ${plan.configPath}`,
    `output ${plan.out}`,
    `remote ${plan.remote}`,
    ...(idWarning ? [idWarning] : []),
    formatInstant("since", plan.since),
    formatInstant("until", plan.until),
    "range started_at >= since AND started_at < until",
    plan.kit == null ? "kit (all)" : `kit ${plan.kit}`,
    "",
    "manifest query:",
    plan.manifestSql,
    "",
    "gap query:",
    plan.gapSql,
    "",
    "wrangler manifest:",
    formatCommand(plan.manifest),
    "",
    "wrangler gap:",
    formatCommand(plan.gap),
    "",
    "rclone copy, remote then local directory. Size is only the resume check:",
    formatCommand(plan.copy),
    "",
    "rclone check, size and hash when the remote has one:",
    formatCommand(plan.check),
    "",
    "rclone copy of files the check marked different, ignoring size:",
    formatCommand(plan.redownload),
    "",
    "Credentials stay in the rclone config or the environment rclone reads. They are not arguments above.",
    "The SELECT guard runs in this process only. It does not limit the Cloudflare token wrangler uses.",
    PRIVACY_REMINDER,
    "",
  ].join("\n");
}

const ENV_COMMON = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TMPDIR",
  "TMP",
  "TEMP",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "SSL_CERT_PATH",
  "NODE_EXTRA_CA_CERTS",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "https_proxy",
  "http_proxy",
  "no_proxy",
];
const ENV_WRANGLER = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_API_KEY", "CLOUDFLARE_ACCOUNT_ID"];
const ENV_RCLONE = ["RCLONE_CONFIG", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_PROFILE", "AWS_REGION", "AWS_DEFAULT_REGION"];

function copyEnv(source, keys, env) {
  for (const key of keys) {
    if (typeof source[key] === "string" && source[key].length > 0) env[key] = source[key];
  }
}

/**
 * One allowlist per child. Wrangler gets Cloudflare credentials. rclone gets its config and AWS
 * variables. Debug switches such as RCLONE_VERBOSE are not copied. PATH is the parent's PATH.
 */
export function childEnv(source = process.env, { role = "wrangler" } = {}) {
  const env = {};
  copyEnv(source, ENV_COMMON, env);
  if (role === "wrangler") copyEnv(source, ENV_WRANGLER, env);
  if (role === "rclone") {
    copyEnv(source, ENV_RCLONE, env);
    for (const key of Object.keys(source)) {
      if (/^RCLONE_CONFIG_[A-Z0-9_]+$/.test(key) && typeof source[key] === "string") env[key] = source[key];
    }
    env.RCLONE_LOG_LEVEL = "NOTICE";
  }
  if (typeof source.PATH === "string") env.PATH = source.PATH;
  env.WRANGLER_SEND_METRICS = "false";
  return env;
}

export function materializeCommand(spec, { allowGlobal = false, wranglerPath = WRANGLER_PATH } = {}) {
  if (spec.command === "wrangler" && !allowGlobal) {
    if (!existsSync(wranglerPath)) {
      throw new ExportError("wrangler_missing", "the repo wrangler is not installed; run npm ci in worker/, or pass --allow-global-wrangler", 2);
    }
    return { command: process.execPath, args: [wranglerPath, ...spec.args], role: "wrangler" };
  }
  if (spec.command === "wrangler") return { command: "wrangler", args: spec.args, role: "wrangler" };
  if (spec.command === "rclone") return { command: "rclone", args: spec.args, role: "rclone" };
  return { command: spec.command, args: spec.args, role: "other" };
}

export function assertSupportedPlatform(platform = process.platform) {
  if (platform === "win32") throw new ExportError("unsupported", "this export script does not run on Windows", 2);
}

export function ensurePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

export function writeFileNoFollow(file, text) {
  let current = null;
  try {
    current = lstatSync(file);
  } catch {
    current = null;
  }
  if (current?.isSymbolicLink()) throw new ExportError("bad_args", "refusing to write through a symlink", 2);
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW || 0);
  const fd = openSync(file, flags, 0o600);
  try {
    writeSync(fd, text);
    fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }
}

export function assertNoSymlinksUnder(dir) {
  let stat;
  try {
    stat = lstatSync(dir);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) throw new ExportError("bad_args", "refusing to follow a symlink in the output directory", 2);
  if (!stat.isDirectory()) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new ExportError("bad_args", "refusing to follow a symlink in the output directory", 2);
    if (entry.isDirectory()) assertNoSymlinksUnder(path.join(dir, entry.name));
  }
}

function assertSpawnedQuery(spec, sql) {
  if (!spec || spec.command !== "wrangler" || !Array.isArray(spec.args)) {
    throw new ExportError("sql_refused", "refusing a query that is not a single SELECT", 2);
  }
  if (spec.args.includes("--local") || spec.args.includes("--file") || !spec.args.includes("--remote")) {
    throw new ExportError("sql_refused", "refusing a query that is not a single SELECT", 2);
  }
  const index = spec.args.indexOf("--command");
  const commandSql = index >= 0 ? spec.args[index + 1] : "";
  if (commandSql !== sql || assertSelectOnly(commandSql) !== sql) {
    throw new ExportError("sql_refused", "refusing a query that is not a single SELECT", 2);
  }
  for (const arg of spec.args) {
    if (typeof arg !== "string" || arg.includes("\0") || arg.includes("\n")) {
      throw new ExportError("sql_refused", "refusing a query that is not a single SELECT", 2);
    }
  }
}

const TEXT_KEEP = 900;
const LINE_LIMIT = 1024 * 1024;

function renderKeptLine(line) {
  if (line.length > LINE_LIMIT) return `[line of ${line.length} characters omitted]`;
  return scrub(line);
}

function trimPartialTail(text) {
  let end = text.length;
  while (end > 0 && isSecretChar(text[end - 1])) end -= 1;
  return text.slice(0, end);
}

function trimPartialHead(text) {
  let start = 0;
  while (start < text.length && isSecretChar(text[start])) start += 1;
  return text.slice(start);
}

function childText(result) {
  const raw = `${result.stderr ?? ""}\n${result.stdout ?? ""}`;
  if (raw.length <= TEXT_KEEP * 2) return scrub(raw).trim();
  const headEnd = TEXT_KEEP;
  const tailStart = raw.length - TEXT_KEEP;
  const head = [];
  const tail = [];
  const kept = [];
  let gap = false;
  let i = 0;
  while (i <= raw.length) {
    const nl = raw.indexOf("\n", i);
    const end = nl === -1 ? raw.length : nl;
    const overlapsHead = i < headEnd;
    const overlapsTail = end > tailStart;
    if (overlapsHead || overlapsTail) {
      if (gap && kept.length > 0) kept.push("…");
      gap = false;
      const rendered = renderKeptLine(raw.slice(i, end));
      kept.push(rendered);
      if (overlapsHead) head.push(rendered);
      if (overlapsTail) tail.push(rendered);
    } else {
      gap = true;
    }
    if (nl === -1) break;
    i = end + 1;
  }
  const combined = kept.join("\n");
  if (combined.length <= TEXT_KEEP * 2) return combined.trim();
  const headJoined = head.join("\n");
  const tailJoined = tail.join("\n");
  const headCut = headJoined.slice(0, TEXT_KEEP);
  const tailCut = tailJoined.slice(-TEXT_KEEP);
  const headText = headCut.length < headJoined.length ? trimPartialTail(headCut) : headCut;
  const tailText = tailCut.length < tailJoined.length ? trimPartialHead(tailCut) : tailCut;
  if (tail.length === 0) return headText.trim();
  return `${headText}\n…\n${tailText}`.trim();
}

function formatVerifyLines(report) {
  const lines = [
    `verify saved ${report.saved} audio files ${report.audio_files} rclone copy ${report.rclone_copy} check ${report.rclone_check}`,
  ];
  for (const item of report.missing) lines.push(`missing ${item.call_id} ${item.kit_id} ${item.key} ${item.reason}`);
  for (const item of report.mismatched) {
    lines.push(`mismatched ${item.call_id} ${item.kit_id} expected ${item.expected_bytes} actual ${item.actual_bytes}`);
  }
  for (const item of report.unexpected) lines.push(`unexpected ${item}`);
  return lines;
}

export function usage() {
  return [
    "Export saved call recordings from the CALL_CAPTURE bucket.",
    "Pass credentials only through the rclone config or the environment rclone reads.",
    "",
    "node scripts/export-recordings.mjs --out <local-dir> --remote <remote:bucket> [options]",
    "",
    "--out <dir>            local directory outside this repository",
    "--remote <name>        rclone remote named with the CALL_CAPTURE bucket",
    "-c, --config <f>       wrangler config (default wrangler.test.jsonc; other files need --allow-config)",
    "--allow-config         use a wrangler config other than wrangler.test.jsonc",
    "--database-id <uuid>   D1 id; requires --allow-config",
    "--since <time>         started_at is at or after this UTC instant",
    "--until <time>         started_at is before this UTC instant",
    "--kit <kit-id>         one kit",
    "--force                use an output directory that already has files",
    "--no-redownload        do not fetch files again after a failed check",
    "--allow-global-wrangler  use wrangler from PATH instead of this repo's copy",
    "--dry-run              print the SELECT statements and rclone commands, then exit",
    "",
    "Times are YYYY-MM-DD (UTC midnight), YYYY-MM-DDTHH:MM:SSZ, or 13-digit Unix milliseconds. The year must be 2000 or later.",
    "The range is half-open on started_at: [since, until). --until 2026-11-02 excludes that midnight.",
    PRIVACY_REMINDER,
  ].join("\n");
}

/**
 * Dry-run prints the plan and does not spawn. A real run writes the manifest, copies saved objects,
 * checks them, and writes the gap report. rclone is skipped when the manifest has no saved calls,
 * so an empty include file is never handed to rclone.
 */
export async function runQuery(spec, sql, io) {
  assertSpawnedQuery(spec, sql);
  const result = await io.spawn(spec);
  if (result.code !== 0) throw new ExportError("d1_failed", childText(result) || "the query failed");
  return parseD1Results(result.stdout);
}

export async function runExport(options, io) {
  const plan = buildPlan(options);
  assertOutputReady(options.out, options.force === true);
  if (options.dryRun) {
    return { exitCode: 0, text: formatDryRun({ ...plan, databaseId: options.databaseId, resolvedDatabaseId: options.resolvedDatabaseId }) };
  }
  const rawIo = io;
  const gate = () => {
    if (rawIo.isInterrupted?.()) throw new ExportError("interrupted", "interrupted", 128);
  };
  io = {
    ...rawIo,
    mkdir: (dir) => {
      gate();
      return rawIo.mkdir(dir);
    },
    spawn: async (spec) => {
      gate();
      const result = await rawIo.spawn(spec);
      gate();
      return result;
    },
    writeFile: (file, text) => {
      gate();
      return rawIo.writeFile(file, text);
    },
    chmod: rawIo.chmod
      ? (dir) => {
          gate();
          return rawIo.chmod(dir);
        }
      : undefined,
  };
  if (!options.allowGlobalWrangler) {
    materializeCommand({ command: "wrangler", args: ["d1"] }, { allowGlobal: false, wranglerPath: options.wranglerPath ?? WRANGLER_PATH });
  }
  const dbLine = formatDatabaseLine(options);
  if (io.log) io.log(`${dbLine}\n`);
  const lines = [
    PRIVACY_REMINDER,
    ...(io.log ? [] : [dbLine]),
    `bucket ${options.bucketName}`,
    `output ${options.out}`,
    `remote ${options.remote}`,
  ];
  await io.mkdir(options.out);
  if (io.chmod) io.chmod(options.out);
  assertCallsDir(options.out);
  assertNoSymlinksUnder(options.out);
  // Both queries use the same started_at window. Rows outside it are dropped here too.
  const calls = normalizeCaptureRows(await runQuery(plan.manifest, plan.manifestSql, io)).filter((call) =>
    startedInRange(call.started_at, options.since, options.until),
  );
  let gapRows = [];
  let gapOk = true;
  try {
    gapRows = (await runQuery(plan.gap, plan.gapSql, io)).filter((row) => startedInRange(Number(row.started_at), options.since, options.until));
  } catch (error) {
    if (error?.code === "interrupted") throw error;
    gapOk = false;
    lines.push(error instanceof ExportError ? error.message : "the gap query failed");
  }
  io.writeFile(path.join(options.out, "manifest.json"), manifestJson(calls, options));
  io.writeFile(path.join(options.out, "manifest.csv"), manifestCsv(calls));
  const includes = includeList(calls);
  io.writeFile(options.includeFile, includes.length ? `${includes.join("\n")}\n` : "");
  const savedCount = calls.filter((call) => call.status === "saved").length;
  lines.push(
    includes.length === 0
      ? `manifest ${calls.length} calls, ${savedCount} saved. Nothing to download.`
      : `manifest ${calls.length} calls, ${savedCount} saved`,
  );

  let copyCode = "skipped";
  let checkCode = "skipped";
  let recovered = false;
  if (includes.length === 0) {
    lines.push("rclone was not run");
  } else {
    assertNoSymlinksUnder(path.join(options.out, "calls"));
    assertDownloadArgs(plan.copy.args, options.remote, options.out);
    const copyRun = await io.spawn(plan.copy);
    copyCode = copyRun.code;
    const copyText = childText(copyRun);
    if (copyText) lines.push(copyText);
    assertDownloadArgs(plan.check.args, options.remote, options.out);
    let checkRun = await io.spawn(plan.check);
    const includeSet = new Set(includes);
    const differed = parseCheckReport(checkRun.stdout).filter((key) => includeSet.has(key));
    if (checkRun.code !== 0 && options.redownloadMismatched !== false && differed.length > 0) {
      io.writeFile(path.join(options.out, "redownload.txt"), `${differed.join("\n")}\n`);
      assertDownloadArgs(plan.redownload.args, options.remote, options.out);
      const again = await io.spawn(plan.redownload);
      checkRun = await io.spawn(plan.check);
      if (again.code === 0 && checkRun.code === 0) {
        copyCode = 0;
        recovered = true;
        lines.push("recovered files that failed the first check");
      } else if (again.code !== 0) copyCode = again.code;
      const againText = childText(again);
      if (againText) lines.push(againText);
    }
    checkCode = checkRun.code;
    const checkText = childText(checkRun);
    if (checkText) lines.push(checkText);
  }

  const files = (io.listAudio ?? listAudioFiles)(options.out);
  const verify = verifyExport(calls, files, options.now);
  const transferOk = (copyCode === "skipped" || copyCode === 0) && (checkCode === "skipped" || checkCode === 0);
  const report = { ...verify, ok: verify.ok && transferOk, recovered, rclone_copy: copyCode, rclone_check: checkCode };
  io.writeFile(path.join(options.out, "verify-report.json"), `${JSON.stringify(report, null, 2)}\n`);
  lines.push(...formatVerifyLines(report));

  if (gapOk) {
    try {
      const savedIds = new Set(calls.filter((call) => call.status === "saved").map((call) => call.call_id));
      const entries = reconcileGap(gapEntries(gapRows, options.now), verify, { savedIds, transferOk });
      io.writeFile(path.join(options.out, "gap-report.json"), gapJson(entries));
      io.writeFile(path.join(options.out, "gap-report.csv"), gapCsv(entries));
      lines.push(formatGapSummary(entries));
      for (const entry of entries) lines.push(formatGapLine(entry));
    } catch (error) {
      gapOk = false;
      lines.push(error instanceof ExportError ? error.message : "the gap report failed");
    }
  }
  lines.push(PRIVACY_REMINDER);
  return { exitCode: report.ok && gapOk ? 0 : 1, text: `${lines.join("\n")}\n` };
}
