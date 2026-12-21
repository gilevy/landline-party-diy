import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter, RouterProvider } from "react-router";
import { dashboardRouteObjects } from "@/routes";
import { UnconfiguredAdapter } from "@/port/unconfigured-adapter";
import "@/styles.css";

const port = new UnconfiguredAdapter();
const router = createBrowserRouter(dashboardRouteObjects(port));
const root = document.getElementById("root");
if (!root) throw new Error("missing root");

createRoot(root).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
