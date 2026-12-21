import { act, render } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DashboardProvider, type DashboardContextValue } from "@/load-context";
import { LIVE_POLL_MS, LivePoller } from "../live/live-poller";

afterEach(() => {
  vi.useRealTimers();
});

describe("live poller", () => {
  it("pauses on a step editor, including a trailing slash, and reads again off that route", async () => {
    vi.useFakeTimers();
    const reload = vi.fn(async () => ({ outcome: "paused" as const }));
    const router = createMemoryRouter(
      [
        {
          path: "*",
          element: (
            <DashboardProvider value={{ reload } as unknown as DashboardContextValue}>
              <LivePoller />
            </DashboardProvider>
          ),
        },
      ],
      { initialEntries: ["/phones/kit_desk_handset/flow/steps/agent_entry"] },
    );
    render(<RouterProvider router={router} />);

    async function waitOnePoll() {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(LIVE_POLL_MS);
      });
    }

    await waitOnePoll();
    expect(reload).not.toHaveBeenCalled();

    await act(async () => {
      await router.navigate("/phones/kit_desk_handset/flow/steps/agent_entry/");
    });
    await waitOnePoll();
    expect(reload).not.toHaveBeenCalled();

    await act(async () => {
      await router.navigate("/flows/flow_agent_first_desk/steps/agent_entry/");
    });
    await waitOnePoll();
    expect(reload).not.toHaveBeenCalled();

    await act(async () => {
      await router.navigate("/phones/kit_desk_handset/flow");
    });
    await waitOnePoll();
    expect(reload).toHaveBeenCalledTimes(1);

    await act(async () => {
      await router.navigate("/phones/kit_desk_handset");
    });
    await waitOnePoll();
    expect(reload).toHaveBeenCalledTimes(2);
  });
});
