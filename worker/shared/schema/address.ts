/**
 * Rules for an address the user types. Pure: no
 * network and no DNS. An address saved with an integration is only ever used for that integration, and its secrets are
 * sealed with it, so it cannot be swapped without entering them again. A Send to a webhook step's address is checked
 * with the same rules when the flow is saved and again before each request.
 *
 * What passes: the one scheme the integration uses (`https:` or `wss:`), a public-looking host name with at least one
 * dot, port 443 or any port from 1024 up, no user name or password, no fragment, at most 500 characters.
 * What fails: IP addresses of any kind (v4, v6, or numeric forms a URL parser turns into one), `localhost` and
 * single-label names, local and reserved suffixes (`.local`, `.internal`, `.lan`, `.home.arpa`, `.localhost`,
 * `.invalid`, `.test`, `.example`, `.onion`), and this Worker's own host.
 *
 * Names that resolve to a private address are not caught here; a Worker's outbound fetch does not reach private
 * networks, and the gateway or service at the far end is the user's own.
 */

export type AddressCheck =
  | { ok: true; url: URL }
  | { ok: false; reason: "not_a_url" | "scheme" | "credentials" | "ip_address" | "local_name" | "port" | "fragment" | "too_long" | "own_host" };

const RESERVED_SUFFIXES = [".local", ".localhost", ".internal", ".intranet", ".lan", ".home", ".corp", ".home.arpa", ".invalid", ".test", ".example", ".onion", ".arpa"];

function looksLikeIp(host: string): boolean {
  if (host.startsWith("[") || host.includes(":")) return true;
  // The URL parser already turns 0x7f.1, 2130706433 and 127.1 into dotted quads; a last label of digits only is an IPv4.
  const last = host.split(".").pop() ?? "";
  return /^(0x[0-9a-f]+|[0-9]+)$/i.test(last);
}

export function checkAddress(raw: string, scheme: "https" | "wss", ownHost?: string | null): AddressCheck {
  if (raw.length > 500) return { ok: false, reason: "too_long" };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "not_a_url" };
  }
  if (url.protocol !== `${scheme}:`) return { ok: false, reason: "scheme" };
  if (url.username !== "" || url.password !== "") return { ok: false, reason: "credentials" };
  if (url.hash !== "" || raw.includes("#")) return { ok: false, reason: "fragment" };
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "" || looksLikeIp(host)) return { ok: false, reason: "ip_address" };
  if (!host.includes(".") || host === "localhost" || RESERVED_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return { ok: false, reason: "local_name" };
  }
  if (url.port !== "") {
    const port = Number(url.port);
    if (port !== 443 && port < 1024) return { ok: false, reason: "port" };
  }
  if (ownHost && host === ownHost.toLowerCase()) return { ok: false, reason: "own_host" };
  return { ok: true, url };
}

/** Plain words for each refusal, shown on the set-up form. */
export const ADDRESS_PROBLEMS: Record<Exclude<AddressCheck, { ok: true }>["reason"], string> = {
  not_a_url: "That is not a whole web address.",
  scheme: "The address must start with the scheme shown in the hint.",
  credentials: "Take the user name and password out of the address.",
  ip_address: "Use a host name, not an IP address.",
  local_name: "Use a public host name. Local names such as localhost or .local cannot be reached from the Worker.",
  port: "Use port 443, or a port from 1024 up.",
  fragment: "Take the # part off the end of the address.",
  too_long: "That address is too long.",
  own_host: "That is this Worker's own address.",
};
