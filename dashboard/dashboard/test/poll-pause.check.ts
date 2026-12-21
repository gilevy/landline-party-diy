import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { pollPausesForEditor } from "../live/poll-pause";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("live poller", () => {
  it("pauses on every step editor route, including a trailing slash", () => {
    const routes = readFileSync(join(root, "src/routes.tsx"), "utf8");
    const main = readFileSync(join(root, "live/main.tsx"), "utf8");
    const poller = readFileSync(join(root, "live/live-poller.tsx"), "utf8");
    expect(main).toContain("<LivePoller />");
    expect(poller).toContain("pollPausesForEditor(location.pathname)");
    const paths = [...routes.matchAll(/path: "([^"]*\/steps\/:stepId)"/g)].map((match) => match[1]!);
    expect(paths.length).toBeGreaterThan(0);
    for (const path of paths) {
      const url = `/${path.replace(":kitId", "kit_desk_handset").replace(":flowId", "flow_x").replace(":stepId", "agent_entry")}`;
      expect(pollPausesForEditor(url)).toBe(true);
      expect(pollPausesForEditor(`${url}/`)).toBe(true);
    }
    expect(pollPausesForEditor("/phones/kit_desk_handset/flow")).toBe(false);
    expect(pollPausesForEditor("/phones/kit_desk_handset/flow/preview")).toBe(false);
    expect(pollPausesForEditor("/calls")).toBe(false);
  });
});
