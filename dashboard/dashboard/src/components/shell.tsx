import type { ReactNode } from "react";
import { Link, NavLink, useLocation } from "react-router";
import { CONTRACT_STATUS, CONTRACT_VERSION, MILESTONE } from "../../../shared/contracts/index";
import { EVENT_FEATURES_BUILD, eventFeaturesEnabled, eventFeaturesMarker } from "@/config/event-features";
import { useDashboard } from "@/load-context";
import { IdText } from "./id-text";
import { Cpu, MessageSquare, Phone, Plug, Users, Workflow } from "lucide-react";
import { BrandLockup } from "./quiet-mark";

export function Shell({
  chatsAvailable,
  screen,
  session = null,
  children,
}: {
  chatsAvailable: boolean;
  screen: "editor" | "page";
  /** The live entry's Sign out button. Other entries have no session to end. */
  session?: ReactNode;
  children: ReactNode;
}) {
  const { load, port } = useDashboard();
  const { pathname } = useLocation();
  // A trailing slash is still the same page. "//" normalises to "" and is still the Phones page.
  // A phone's flow stays under Phones: "page" on the list, "true" while that phone's flow is open.
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  const onPhoneFlow = path.startsWith("/phones/");
  const onPhones = path === "/" || path === "";
  const live = load.status === "ready" && load.snapshot.mode === "local_worker";
  // Only on a Worker that has the operator routes, through an adapter that can call them.
  // Only on the live entry (the page holds a file field) with a Worker that can hold builds.
  const firmwareAvailable = load.status === "ready" && load.snapshot.mode === "local_worker" && load.snapshot.firmwareBuilds === true && Boolean(port.listFirmware);
  const operatorsAvailable = load.status === "ready" && load.snapshot.operatorAdmin === true && Boolean(port.listOperators);
  // The build constant lets a public bundle drop Ring. Each phone's call log stays in both builds. Vitest still uses the override.
  const eventOn = import.meta.env.VITEST ? eventFeaturesEnabled() : EVENT_FEATURES_BUILD;
  return (
    <div className="app qb-shell" data-screen={screen} data-event-features={eventOn ? "on" : "off"} data-yy-event-build={eventFeaturesMarker}>
      <a className="skip" href="#content">
        Skip to content
      </a>
      <header className="shell-header">
        <NavLink to="/" end className="brand" aria-label="LandlineParty DIY">
          <BrandLockup />
        </NavLink>
        <nav className="shell-nav" aria-label="Dashboard">
          {/* Plain links, so the highlight and aria-current always agree. A phone's flow is inside Phones
              but is not the Phones page itself, hence "true" there and "page" only on the list. */}
          <Link
            to="/"
            className={onPhones || onPhoneFlow ? "nav-link active" : "nav-link"}
            aria-current={onPhones ? "page" : onPhoneFlow ? "true" : undefined}
          >
            <Phone className="nav-icon" aria-hidden="true" />
            Phones
          </Link>
          {chatsAvailable ? (
            <NavLink to="/chats" className={({ isActive }) => (isActive ? "nav-link active" : "nav-link")}>
              <MessageSquare className="nav-icon" aria-hidden="true" />
              Chats
            </NavLink>
          ) : null}
          <NavLink to="/flows" className={({ isActive }) => (isActive ? "nav-link active" : "nav-link")}>
            <Workflow className="nav-icon" aria-hidden="true" />
            Flows
          </NavLink>
          <NavLink to="/integrations" className={({ isActive }) => (isActive ? "nav-link active" : "nav-link")}>
            <Plug className="nav-icon" aria-hidden="true" />
            Integrations
          </NavLink>
          {firmwareAvailable ? (
            <NavLink to="/firmware" className={({ isActive }) => (isActive ? "nav-link active" : "nav-link")}>
              <Cpu className="nav-icon" aria-hidden="true" />
              Firmware
            </NavLink>
          ) : null}
          {operatorsAvailable ? (
            <NavLink to="/operators" className={({ isActive }) => (isActive ? "nav-link active" : "nav-link")}>
              <Users className="nav-icon" aria-hidden="true" />
              Operators
            </NavLink>
          ) : null}
        </nav>
        <div className="shell-session">
          <p className="session-note">{live ? "Signed in" : "Not signed in"}</p>
          {session}
        </div>
      </header>
      <div className="shell-main">
        <main id="content" className="content">
          {children}
        </main>
        <footer className="site-footer">
          <p>
            LandlineParty DIY is software for Yada Yada ATA hardware. Hosted LandlineParty is a separate product and is not this
            screen.
          </p>
          <p>
            Contract {CONTRACT_VERSION} · <IdText value={CONTRACT_STATUS} /> · milestone {MILESTONE}.
          </p>
        </footer>
      </div>
    </div>
  );
}
