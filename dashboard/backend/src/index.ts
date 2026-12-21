import { CONTRACT_VERSION } from "../../shared/contracts/version";
import { contentFreeEvent } from "./security/redact";

export { CallSession } from "./do/call-session";
export { KitPresence } from "./do/kit-presence";

const NO_ROUTES = JSON.stringify({
  contractVersion: CONTRACT_VERSION,
  error: "no_http_routes_in_bootstrap",
});

export default {
  async fetch(request: Request, _env: Env, _ctx: ExecutionContext): Promise<Response> {
    contentFreeEvent("http_rejected", {
      method: request.method,
      dropped: true,
    });
    return new Response(NO_ROUTES, {
      status: 404,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  },
} satisfies ExportedHandler<Env>;
