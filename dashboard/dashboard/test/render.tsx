import type { ReactNode } from "react";
import { render } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { dashboardRouteObjects, type LivePages } from "@/routes";
import type { DashboardPort } from "@/port/types";

export function renderAt(port: DashboardPort, path: string | string[] = "/", index = 0, probe?: ReactNode, livePages?: LivePages) {
  const initialEntries = Array.isArray(path) ? path : [path];
  const router = createMemoryRouter(dashboardRouteObjects(port, probe, livePages), { initialEntries, initialIndex: index });
  const view = render(<RouterProvider router={router} />);
  return { router, ...view };
}
