import { DurableObject } from "cloudflare:workers";
import { acceptTestCall, testCallDeps, type TestCallSlots } from "../http/test-call";

/**
 * Where every dashboard test call runs: one object, named `test-call` (`TEST_CALL_ROOM`), for the whole Worker. The Worker checks
 * who is asking first (`testCallRoute`), then passes the browser's upgrade here. Running in a Durable Object, the
 * call's CPU allowance is reset by each message, as a kit's call is in `KitPresence`, so a five-minute call fits on
 * the Workers Free plan too. Being one object also makes "one test call at a time" hold everywhere.
 *
 * It stores nothing. The live-call count is in memory only: the object stays awake while a call's sockets are open,
 * and if it is ever restarted, the open sockets go with it, so a fresh count of zero is right.
 */
export class TestCallRoom extends DurableObject<Env> {
  private readonly slots: TestCallSlots = { live: 0 };

  async fetch(request: Request): Promise<Response> {
    return acceptTestCall(request, this.env, testCallDeps(), this.slots);
  }

  /** Test calls live now. Used by the tests; reachable only through the `TEST_CALL` binding, and it reveals a count only. */
  async liveCalls(): Promise<number> {
    return this.slots.live;
  }
}
