import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router";
import { dashboardRouteObjects } from "@/routes";
import { SAMPLE_PREVIEW_BANNER, type ReadResult } from "@/port/types";
import "@/styles.css";
import { SamplePreviewAdapter } from "./sample-adapter";

/** Capture-only first sentence. The sample warning is appended and cannot be removed by a URL. */
export const LONG_BANNER_SENTENCE =
  "Local contract fixtures for this desk handset sample preview still are not connected to a kit or provider.";

class LongSentencePreview extends SamplePreviewAdapter {
  override async read(): Promise<ReadResult> {
    const result = await super.read();
    if (!result.ok) return result;
    return {
      ok: true,
      snapshot: {
        ...result.snapshot,
        banner: `${LONG_BANNER_SENTENCE} ${SAMPLE_PREVIEW_BANNER}`,
      },
    };
  }
}

const router = createMemoryRouter(dashboardRouteObjects(new LongSentencePreview()), {
  initialEntries: ["/flows/flow_agent_first_desk/steps/agent_entry"],
});
const root = document.getElementById("root");
if (!root) throw new Error("missing root");

createRoot(root).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
