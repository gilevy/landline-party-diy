import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ConnectAgent } from "../live/connect-agent";

/* The page an app sends the owner to, to approve it as a personal agent. */

const QUERY = "?client_id=llp_client_x&state=s";
const ASKED = {
  clientName: "ChatGPT",
  suggestedName: "ChatGPT",
  returnsTo: "chatgpt.com",
  scopes: ["messages", "ring"],
  phones: [
    { kitId: "kit_kitchen", name: "Kitchen", access: "off", from: "09:00", to: "20:00" },
    { kitId: "kit_hall", name: "Hall", access: "rings", from: "10:00", to: "18:00" },
  ],
};

function show(replies: Record<string, { status: number; body: unknown }> = {}) {
  const sent: { path: string; body: Record<string, unknown> }[] = [];
  const go = vi.fn();
  const fetchImpl = (async (path: string, init: RequestInit) => {
    sent.push({ path, body: JSON.parse(String(init.body)) as Record<string, unknown> });
    const reply = replies[path] ?? (path === "/v0/agents/connect" ? { status: 200, body: ASKED } : { status: 200, body: { redirect: `https://chatgpt.com/cb${path.slice(path.lastIndexOf("/"))}` } });
    return new Response(JSON.stringify(reply.body), { status: reply.status });
  }) as typeof fetch;
  render(<ConnectAgent query={QUERY} fetchImpl={fetchImpl} go={go} />);
  return { sent, go };
}

describe("connecting an agent", () => {
  it("says where access goes, needs a phone, and sends what the owner chose", async () => {
    const { sent, go } = show();
    expect(await screen.findByText("chatgpt.com")).toBeTruthy();
    const connect = screen.getByRole("button", { name: "Connect" }) as HTMLButtonElement;
    expect(connect.disabled).toBe(true);
    await userEvent.click(screen.getByRole("checkbox", { name: /Kitchen/ }));
    expect(screen.getByRole("status").textContent).toContain("Kitchen is closed to agents now. Connecting opens it to messages, and to calls from 09:00 to 20:00.");
    await userEvent.click(screen.getByRole("checkbox", { name: /Ring the phone/ }));
    expect(screen.getByRole("status").textContent).toContain("opens it to messages.");
    await userEvent.clear(screen.getByLabelText("Name"));
    await userEvent.type(screen.getByLabelText("Name"), "Robin's helper");
    await userEvent.click(connect);
    await waitFor(() => expect(go).toHaveBeenCalledWith("https://chatgpt.com/cb/approve"));
    expect(sent.at(-1)).toEqual({ path: "/v0/agents/connect/approve", body: { query: QUERY, name: "Robin's helper", kitIds: ["kit_kitchen"], scopes: ["messages"], shareAnswers: false } });
  });

  it("goes back with a no", async () => {
    const { sent, go } = show();
    await userEvent.click(await screen.findByRole("button", { name: "Don’t connect" }));
    await waitFor(() => expect(go).toHaveBeenCalledWith("https://chatgpt.com/cb/deny"));
    expect(sent.at(-1)?.body).toEqual({ query: QUERY });
  });

  it("offers nothing to approve for a bad link, and a way back only when the Worker gives one", async () => {
    const { go } = show({ "/v0/agents/connect": { status: 400, body: { error: "invalid_client" } } });
    expect((await screen.findByRole("alert")).textContent).toContain("nothing was connected");
    expect(screen.queryByRole("button")).toBeNull();
    expect(go).not.toHaveBeenCalled();
  });

  it("stays on the page and says why when the Worker refuses", async () => {
    const { go } = show({ "/v0/agents/connect/approve": { status: 409, body: { error: "limit_reached", max: 20 } } });
    await userEvent.click(await screen.findByRole("checkbox", { name: /Hall/ }));
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Revoke one first");
    expect(go).not.toHaveBeenCalled();
  });
});
