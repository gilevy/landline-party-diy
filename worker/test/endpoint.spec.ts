import { describe, expect, it } from "vitest";
import { checkAddress } from "../backend/src/integrations/endpoint";

/* The address rules for user-typed addresses (I10), as a table of hostile and ordinary inputs. Pure: no network. */

describe("address rules", () => {
  const accepted: [string, "https" | "wss"][] = [
    ["https://maker.ifttt.com/trigger/call_ended/json/with/key/abcdefghijklmnop", "https"],
    ["https://hooks.zapier.com/hooks/catch/123/abc/", "https"],
    ["https://example.com:8443/hook?x=1", "https"],
    ["https://Example.COM./hook", "https"],
    ["wss://gateway.example.com/voice", "wss"],
    ["wss://gateway.example.com:443/voice", "wss"],
  ];
  for (const [raw, scheme] of accepted) {
    it(`accepts ${raw}`, () => expect(checkAddress(raw, scheme).ok).toBe(true));
  }

  const refused: [string, "https" | "wss", string][] = [
    ["http://example.com/hook", "https", "scheme"],
    ["wss://example.com/hook", "https", "scheme"],
    ["https://example.com/hook", "wss", "scheme"],
    ["ftp://example.com/", "https", "scheme"],
    ["javascript:alert(1)", "https", "scheme"],
    ["not a url", "https", "not_a_url"],
    ["https://user:pass@example.com/", "https", "credentials"],
    ["https://user@example.com/", "https", "credentials"],
    ["https://127.0.0.1/", "https", "ip_address"],
    ["https://10.0.0.8/hook", "https", "ip_address"],
    ["https://169.254.169.254/latest/meta-data", "https", "ip_address"],
    ["https://2130706433/", "https", "ip_address"],
    ["https://0x7f.1/", "https", "ip_address"],
    ["https://127.1/", "https", "ip_address"],
    ["https://[::1]/", "https", "ip_address"],
    ["https://[fd00::1]:8443/", "https", "ip_address"],
    ["https://localhost/", "https", "local_name"],
    ["https://printer/", "https", "local_name"],
    ["https://nas.local/hook", "https", "local_name"],
    ["https://db.internal/", "https", "local_name"],
    ["https://router.lan/", "https", "local_name"],
    ["https://hub.home.arpa/", "https", "local_name"],
    ["https://app.localhost/", "https", "local_name"],
    ["https://x.invalid/", "https", "local_name"],
    ["https://abc.onion/", "https", "local_name"],
    ["https://example.com:22/", "https", "port"],
    ["https://example.com:80/", "https", "port"],
    ["https://example.com/hook#frag", "https", "fragment"],
    [`https://example.com/${"a".repeat(500)}`, "https", "too_long"],
  ];
  for (const [raw, scheme, reason] of refused) {
    it(`refuses ${raw.slice(0, 60)} (${reason})`, () => expect(checkAddress(raw, scheme)).toEqual({ ok: false, reason }));
  }

  it("refuses the Worker's own host", () => {
    expect(checkAddress("https://diy.example.com/v0/integrations", "https", "diy.example.com")).toEqual({ ok: false, reason: "own_host" });
    expect(checkAddress("https://other.example.com/", "https", "diy.example.com").ok).toBe(true);
  });
});
