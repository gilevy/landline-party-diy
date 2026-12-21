import { reset } from "cloudflare:test";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, beforeEach } from "vitest";
import { network } from "./network";

beforeAll(async () => {
  await reset();
  network.enable();
});

// No test reaches Google's post-call transcription endpoint. A recorded call in any test gets a 400, which the pass
// does not retry, so its live transcript stays as it was. Tests of the pass put their own handler in front of this.
beforeEach(() => {
  network.use(
    http.post("https://generativelanguage.googleapis.com/v1beta/models/*", () => HttpResponse.json({ error: { code: 400 } }, { status: 400 })),
  );
});

afterEach(() => {
  network.resetHandlers();
});

afterAll(() => {
  network.disable();
});
