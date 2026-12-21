// Frozen copy of scrub() at 18d26e1, for the differential redaction test.
const NAME_EXEMPT = new Set([
  "keyboard",
  "monkey",
  "donkey",
  "tokenizer",
  "hotkey",
  "turkey",
  "keyword",
  "nosuchkey",
  "invalidaccesskeyid",
]);
const SENSITIVE_WORDS = [
  "authorization",
  "credential",
  "password",
  "passphrase",
  "passcode",
  "passwd",
  "secret",
  "cookie",
  "sessionid",
  "session",
  "token",
  "signature",
  "bearer",
  "connection",
  "auth",
  "key",
  "jwt",
  "dsn",
  "otp",
  "pwd",
  "pass",
  "sig",
  "pw",
];
const SENSITIVE_SUFFIXES = ["credential", "password", "secret", "cookie", "token", "key"];

function isSensitiveName(name) {
  const bare = name.replace(/^["']+|["']+$/g, "").replace(/^--/, "").toLowerCase();
  if (NAME_EXEMPT.has(bare)) return false;
  const segments = bare.split(/[^a-z0-9]+/).filter(Boolean);
  return segments.some((segment) => {
    if (NAME_EXEMPT.has(segment)) return false;
    if (SENSITIVE_WORDS.some((word) => segment === word || segment === `${word}s`)) return true;
    if (SENSITIVE_WORDS.some((word) => word !== "auth" && segment.startsWith(word) && /^\d+$/.test(segment.slice(word.length)))) return true;
    return SENSITIVE_SUFFIXES.some((word) => segment.length > word.length && segment.endsWith(word));
  });
}

function consumesHeader(name) {
  const bare = name.toLowerCase();
  return bare.endsWith("authorization") || bare.includes("cookie");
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

function redactSensitiveAssignments(text, ids = []) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const quoted = ch === '"' || ch === "'";
    const start = quoted ? i + 1 : i;
    if (!quoted && !isNameStart(ch)) {
      const startChar = i;
      while (i < text.length && text[i] !== '"' && text[i] !== "'" && !isNameStart(text[i])) i += 1;
      out += text.slice(startChar, i);
      continue;
    }
    let j = start;
    while (j < text.length && isNameChar(text[j])) j += 1;
    if (j === start) {
      out += text.slice(i, i + 1);
      i += 1;
      continue;
    }
    const name = text.slice(start, j);
    let k = j;
    if (quoted && text[k] === ch) k += 1;
    while (k < text.length && (text[k] === " " || text[k] === "\t")) k += 1;
    if ((text[k] === "=" || text[k] === ":") && isSensitiveName(name)) {
      k += 1;
      while (k < text.length && (text[k] === " " || text[k] === "\t")) k += 1;
      if (consumesHeader(name)) {
        const kept = [...text.slice(k).matchAll(/\u0001(\d+)\u0001/g)]
          .filter((match) => String(ids[Number(match[1])] ?? "").startsWith("call_"))
          .map((match) => match[0])
          .join("");
        out += `${name}=<redacted>${kept}`;
        i = text.length;
        continue;
      }
      if (text[k] === '"' || text[k] === "'") {
        const quote = text[k];
        k += 1;
        while (k < text.length && text[k] !== quote) k += 1;
        if (k < text.length) k += 1;
      } else {
        while (k < text.length && text[k] !== " " && text[k] !== "\t") k += 1;
      }
      out += `${name}=<redacted>`;
      i = k;
      continue;
    }
    out += text.slice(i, j);
    i = j;
  }
  return out;
}

function isNameStart(ch) {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z");
}

function isNameChar(ch) {
  return isNameStart(ch) || (ch >= "0" && ch <= "9") || ch === "_" || ch === "-" || ch === ".";
}

function keepShortFlag(flag, value) {
  if (flag !== "-p") return false;
  if (/^\d{1,5}$/.test(value)) return true;
  return looksLikePath(value);
}

function redactUserFlags(text) {
  return text.replace(/(^|\s)(-[up])(\s*)(\S+)/g, (match, lead, flag, space, value) => {
    if (flag === "-u" && space === "" && !value.includes(":")) return match;
    if (flag === "-p" && space === "" && /^(?:ath|erm|rint0?|rintf|rune|thread|edantic(?:-errors)?|ipe|ie|g)$/.test(value)) return match;
    if (keepShortFlag(flag, value)) return match;
    return `${lead}${flag}${space}<redacted>`;
  });
}

function redactUrls(text) {
  return text.replace(/:\/\/[^/\s]*@/g, "://<redacted>@");
}

function redactCliFlags(text) {
  const joined = text.replace(/(^|\s)(--[A-Za-z0-9-]{1,80})[ \t]*[=:][ \t]*(?=\S)/g, (match, lead, name) =>
    isSensitiveName(name) ? `${lead}${name} ` : match,
  );
  const once = joined.replace(/(^|\s)(--[A-Za-z0-9-]{1,80})(?:=|\s+)(?!--)\S+/g, (match, lead, name) =>
    isSensitiveName(name) ? `${lead}${name} <redacted>` : match,
  );
  return once.replace(/(?=--)(?<=(?:^|\s)(--[A-Za-z0-9-]{1,80})\s+)--\S+/g, (value, name) =>
    isSensitiveName(name) ? "<redacted>" : value,
  );
}

/**
 * Hides credential-shaped text. The scan is linear: repeats are bounded, and long tokens are
 * walked once. Call ids are restored afterwards. A path is split on `/`, so it is not one token.
 */
export function scrub(text) {
  const lines = String(text).split("\n");
  return lines.map(scrubLine).join("\n");
}

function scrubLine(line) {
  const ids = [];
  const keep = (id) => {
    ids.push(id);
    return `\u0001${ids.length - 1}\u0001`;
  };
  let out = line.replace(/\bkit_[a-z0-9_]{1,60}\b/g, keep).replace(/\bcall_[0-9a-f]{32}\b/g, keep);
  out = out.replace(/\bBearer\s+\S+/gi, "Bearer <redacted>");
  out = out.replace(/\bAKIA[0-9A-Z]{16}\b/g, "<redacted>");
  out = out.replace(/(?:X-Amz-)?Credential=[^\s&]{1,400}/gi, "Credential=<redacted>");
  out = out.replace(/(?:X-Amz-)?Signature=[^\s&]{1,400}/gi, "Signature=<redacted>");
  out = out.replace(/\bCLOUDFLARE_API_KEY=\S{1,400}/g, "CLOUDFLARE_API_KEY=<redacted>");
  out = out.replace(/\bCLOUDFLARE_API_TOKEN=\S{1,400}/g, "CLOUDFLARE_API_TOKEN=<redacted>");
  out = redactSensitiveAssignments(out, ids);
  out = redactCliFlags(out);
  out = redactUserFlags(out);
  out = redactUrls(out);
  out = redactAwsWords(out);
  out = redactTokenRuns(out);
  return out.replace(/\u0001(\d+)\u0001/g, (_mark, index) => ids[Number(index)]);
}
