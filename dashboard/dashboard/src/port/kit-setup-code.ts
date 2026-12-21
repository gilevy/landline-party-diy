/*
 * The kit's setup code: the Worker host, the credential generation and the kit token as one piece of text, which the
 * kit's Wi-Fi setup page takes in one box. "yy1:" HOST ":" GENERATION ":" TOKEN. The format and its limits are the
 * kit's own (firmware/include/yy_portal.h), and `kitSetupCode` in worker/scripts/operator-client.mjs builds the same
 * text; test/kit-setup-code.check.ts holds the two together. The code holds the token, so it is as secret as the
 * token: nothing here stores it or writes it anywhere.
 */

/** The parts of a page address that decide whether a kit can be pointed at it. `window.location` fits. */
export interface KitHostSource {
  protocol: string;
  hostname: string;
  port: string;
}

const HOST_LABEL = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const TOKEN = /^[\x21-\x7e]{16,256}$/;

/**
 * A bare host name the kit accepts: at most 96 characters, at least one dot, no port. The kit connects over TLS on
 * the default port only, so the page must itself be on https, and an IP address (a last label that is all digits) is
 * not a name a certificate would cover.
 */
export function kitHost(source: KitHostSource): { ok: true; host: string } | { ok: false; error: "worker_host_not_usable_by_kit" } {
  const host = source.hostname;
  const labels = host.split(".");
  const usable =
    source.protocol === "https:" &&
    source.port === "" &&
    host.length <= 96 &&
    labels.length >= 2 &&
    labels.every((label) => HOST_LABEL.test(label)) &&
    !/^[0-9]+$/.test(labels[labels.length - 1]!);
  return usable ? { ok: true, host } : { ok: false, error: "worker_host_not_usable_by_kit" };
}

export type KitSetupCodeError = "worker_host_not_usable_by_kit" | "generation_not_usable_by_kit" | "token_not_usable_by_kit";

export function kitSetupCode(input: {
  source: KitHostSource;
  generation: unknown;
  token: unknown;
}): { ok: true; setupCode: string } | { ok: false; error: KitSetupCodeError } {
  const host = kitHost(input.source);
  if (!host.ok) return host;
  const { generation, token } = input;
  if (typeof generation !== "number" || !Number.isInteger(generation) || generation < 1 || generation > 4294967295) {
    return { ok: false, error: "generation_not_usable_by_kit" };
  }
  if (typeof token !== "string" || !TOKEN.test(token)) return { ok: false, error: "token_not_usable_by_kit" };
  return { ok: true, setupCode: `yy1:${host.host}:${generation}:${token}` };
}
