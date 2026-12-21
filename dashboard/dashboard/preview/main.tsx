import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter, RouterProvider } from "react-router";
import { dashboardRouteObjects } from "@/routes";
import "@/styles.css";
import { withSampleCalls } from "./sample-calls";
import { SamplePreviewAdapter } from "./sample-adapter";

// `?yyCalls=1` adds made-up calls to the first phone, to show its call log. Preview only.
const sample = new SamplePreviewAdapter();
const port = new URLSearchParams(window.location.search).get("yyCalls") === "1" ? withSampleCalls(sample) : sample;
const router = createBrowserRouter(dashboardRouteObjects(port));
const root = document.getElementById("root");
if (!root) throw new Error("missing root");

createRoot(root).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
