import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { buildReadiness, type FlowStep } from "../../shared/contracts/index";
import { WorkerHttpAdapter, type WorkerDashboardBody } from "../live/http-adapter";
import { FirmwarePage } from "../live/firmware-page";
import { UPDATE_REPORT_STALE_MS, updateReportLabel } from "@/components/phone-list";
import type { DashboardPort, DashboardSnapshot, FirmwareBuild } from "@/port/types";
import { renderAt } from "./render";
import { snapshotPort } from "./support";

/* Kit firmware version (Nov 28 2026): the first step of OTA updates. The Worker reports what each kit last said. */

const AGENT: FlowStep = { id: "agent_entry", type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: null };

function body(firmware: WorkerDashboardBody["kits"][number]["firmware"] | "absent", extra: Partial<WorkerDashboardBody> = {}): WorkerDashboardBody {
  return {
    ...extra,
    contractVersion: "v0.2",
    contractRevision: 7,
    groups: [{ groupId: "group_front_room", displayName: "Front Room", ringPolicy: "all_idle_kits", ringSeconds: 30, version: 1, kitCount: 1 }],
    kits: [
      {
        kitId: "kit_desk",
        displayName: "Desk Handset",
        groupId: "group_front_room",
        presence: { presence: "fresh", status: "idle" },
        deviceCredential: true,
        assignment: { flowId: "flow_agent_first_desk", revision: 1, entryStepId: "agent_entry", entryType: "agent" },
        ...(firmware === "absent" ? {} : { firmware }),
      },
    ],
    flows: [{ flowId: "flow_agent_first_desk", applied: { schemaVersion: "v0", flowId: "flow_agent_first_desk", name: "Agent first desk", revision: 1, entryStepId: "agent_entry", steps: [AGENT] }, draft: null }],
    prompts: [{ promptId: "prompt_adult_desk", text: "Operator-authored desk prompt." }],
    readiness: buildReadiness({ secretPresent: false, kitOptedIn: false, modelSetting: "gemini-3.8-live" }) as unknown as Record<string, unknown>,
  };
}

async function snapshotFor(firmware: Parameters<typeof body>[0], extra: Partial<WorkerDashboardBody> = {}) {
  const port = new WorkerHttpAdapter({
    fetchImpl: async () => new Response(JSON.stringify(body(firmware, extra)), { status: 200, headers: { "content-type": "application/json" } }),
  });
  const read = await port.read();
  if (!read.ok) throw new Error(read.message);
  return read.snapshot;
}

describe("kit firmware version", () => {
  it("maps the Worker's firmware block, and leaves it out when the Worker cannot report one", async () => {
    expect((await snapshotFor({ version: "1.4.0", reportedAt: "2026-11-28T19:00:00.000Z" })).kits[0]?.firmware).toEqual({
      version: "1.4.0",
      reportedAt: "2026-11-28T19:00:00.000Z",
    });
    expect((await snapshotFor({ version: null, reportedAt: null })).kits[0]?.firmware).toEqual({ version: null, reportedAt: null });
    expect((await snapshotFor({ version: 7 as unknown as string, reportedAt: null })).kits[0]?.firmware).toEqual({ version: null, reportedAt: null });
    expect((await snapshotFor(null)).kits[0]).not.toHaveProperty("firmware");
    expect((await snapshotFor("absent")).kits[0]).not.toHaveProperty("firmware");
  });

  it("shows the version in the phone list", async () => {
    renderAt(snapshotPort(await snapshotFor({ version: "1.4.0", reportedAt: "2026-11-28T19:00:00.000Z" })), "/");
    expect(await screen.findByText("Firmware 1.4.0")).toBeInTheDocument();
  });

  it("says when a kit has not reported a version, and says nothing on a Worker that cannot report one", async () => {
    const shown = renderAt(snapshotPort(await snapshotFor({ version: null, reportedAt: null })), "/");
    expect(await screen.findByText("Firmware not reported yet")).toBeInTheDocument();
    shown.unmount();
    renderAt(snapshotPort(await snapshotFor("absent")), "/");
    expect(await screen.findByRole("link", { name: "Desk Handset" })).toBeInTheDocument();
    expect(screen.queryByText(/^Firmware/)).not.toBeInTheDocument();
  });
});

const BUILD: FirmwareBuild = { version: "1.2.0", sizeBytes: 1_572_864, sha256: "ab".repeat(32), uploadedAt: "2026-11-28T19:00:00.000Z" };

describe("firmware updates (step 2)", () => {
  it("maps the latest build and each kit's update flag, and leaves both out for an older Worker", async () => {
    const snapshot = await snapshotFor({ version: "1.0.0", reportedAt: null, updateAvailable: true }, { firmwareBuilds: true, firmwareLatest: BUILD });
    expect(snapshot.firmwareBuilds).toBe(true);
    expect(snapshot.firmwareLatest).toEqual(BUILD);
    expect(snapshot.kits[0]?.firmware).toEqual({ version: "1.0.0", reportedAt: null, updateAvailable: true });
    const older = await snapshotFor({ version: "1.0.0", reportedAt: null });
    expect(older.firmwareBuilds).toBe(false);
    expect(older).not.toHaveProperty("firmwareLatest");
    expect(older.kits[0]?.firmware).not.toHaveProperty("updateAvailable");
  });

  it("shows Update available with the latest version on a phone that is behind, and nothing on one that is current", async () => {
    const behind = renderAt(snapshotPort(await snapshotFor({ version: "1.0.0", reportedAt: null, updateAvailable: true }, { firmwareBuilds: true, firmwareLatest: BUILD })), "/");
    expect(await screen.findByText("Update available (1.2.0)")).toBeInTheDocument();
    behind.unmount();
    renderAt(snapshotPort(await snapshotFor({ version: "1.2.0", reportedAt: null, updateAvailable: false }, { firmwareBuilds: true, firmwareLatest: BUILD })), "/");
    expect(await screen.findByText("Firmware 1.2.0")).toBeInTheDocument();
    expect(screen.queryByText(/Update available/)).not.toBeInTheDocument();
  });

  it("uploads the file as raw bytes with the request header, and says each refusal plainly", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    let reply: { status: number; body: unknown } = { status: 201, body: { build: BUILD, latest: BUILD } };
    const port = new WorkerHttpAdapter({
      fetchImpl: async (input, init) => {
        calls.push({ url: String(input), init });
        return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
      },
    });
    const file = new Blob([new Uint8Array([0xe9, 1, 2, 3])]);
    const ok = await port.uploadFirmware(file);
    expect(ok).toMatchObject({ ok: true, latest: BUILD });
    expect(ok.message).toContain("Nothing was sent to any phone");
    expect(calls[0]?.url).toBe("/v0/firmware");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.init?.body).toBe(file);
    expect(new Headers(calls[0]?.init?.headers).get("x-yy-request")).toBe("1");
    expect(new Headers(calls[0]?.init?.headers).get("content-type")).toBe("application/octet-stream");
    const cases: [number, Record<string, unknown>, RegExp][] = [
      [409, { error: "version_not_newer", latest: "1.2.0" }, /newer than 1\.2\.0/],
      [409, { error: "version_reused", version: "1.3.0" }, /1\.3\.0 was uploaded before with different contents/],
      [400, { error: "invalid_version", version: "1.3" }, /\(1\.3\) is not like 1\.2\.0/],
      [400, { error: "not_esp_image" }, /not an ESP32 app image/],
      [400, { error: "wrong_chip" }, /different chip/],
      [400, { error: "not_kit_firmware" }, /not the kit's app/],
      [400, { error: "firmware_truncated" }, /cut short/],
      [400, { error: "firmware_corrupt" }, /damaged/],
      [400, { error: "firmware_unsigned" }, /not signed/],
      [400, { error: "bad_signature" }, /signature does not match/],
      [400, { error: "untrusted_signature", version: "1.3.0" }, /not signed with the kits' signing key/],
      [503, { error: "signing_key_not_configured" }, /no firmware signing key set/],
      [503, { error: "store_failed" }, /could not store/],
      [413, { error: "firmware_too_large", maxBytes: 4194304 }, /over the 4 MB limit/],
      [503, { error: "not_configured" }, /no storage for firmware/],
    ];
    for (const [status, refusal, text] of cases) {
      reply = { status, body: refusal };
      const result = await port.uploadFirmware(file);
      expect(result.ok, String(refusal.error)).toBe(false);
      expect(result.message).toMatch(text);
      expect(result.message).toContain("Nothing was uploaded.");
    }
  });

  it("lists builds on the Firmware page, uploads a chosen file, and deletes a build", async () => {
    const snapshot: DashboardSnapshot = {
      ...(await snapshotFor({ version: "1.0.0", reportedAt: null, updateAvailable: true }, { firmwareBuilds: true, firmwareLatest: BUILD })),
    };
    let builds: FirmwareBuild[] = [BUILD];
    const canUpload = true;
    const uploads: { size: number }[] = [];
    const deletes: string[] = [];
    const port: DashboardPort = {
      ...snapshotPort(snapshot),
      async listFirmware() {
        return { ok: true, builds, latest: builds[0] ?? null, uploads: canUpload };
      },
      async uploadFirmware(image) {
        uploads.push({ size: image.size });
        const version = "1.3.0";
        const build = { ...BUILD, version };
        builds = [build, ...builds];
        return { ok: true, latest: build, message: `Firmware ${version} uploaded.` };
      },
      async deleteFirmware(version) {
        deletes.push(version);
        builds = builds.filter((build) => build.version !== version);
        return { ok: true, latest: builds[0] ?? null, message: `Firmware ${version} deleted.` };
      },
    };
    const user = userEvent.setup();
    renderAt(port, "/firmware", 0, undefined, { firmware: <FirmwarePage /> });
    expect(await screen.findByRole("heading", { name: "Firmware" })).toBeInTheDocument();
    expect(await screen.findByText("1 phone has reported an older version.", { exact: false })).toBeInTheDocument();
    const table = await screen.findByRole("table", { name: /Uploaded firmware builds/ });
    expect(within(table).getByText("1.2.0")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Upload" }));
    expect(await screen.findByText("Choose the firmware .bin file.")).toBeInTheDocument();
    await user.upload(screen.getByLabelText("Firmware file"), new File([new Uint8Array(2048)], "yada.bin", { type: "application/octet-stream" }));
    await user.click(screen.getByRole("button", { name: "Upload" }));
    expect(await screen.findByText("Firmware 1.3.0 uploaded.")).toBeInTheDocument();
    expect(uploads).toEqual([{ size: 2048 }]);
    await waitFor(() => expect(within(screen.getByRole("table", { name: /Uploaded firmware builds/ })).getByText("1.3.0")).toBeInTheDocument());

    await user.click(screen.getByRole("button", { name: "Delete firmware 1.3.0" }));
    expect(await screen.findByText("Firmware 1.3.0 deleted.")).toBeInTheDocument();
    expect(deletes).toEqual(["1.3.0"]);
  });

  it("explains, and turns the form off, when the Worker has no storage for builds", async () => {
    const snapshot = await snapshotFor({ version: "1.0.0", reportedAt: null, updateAvailable: false }, { firmwareBuilds: true, firmwareLatest: null });
    const port: DashboardPort = {
      ...snapshotPort(snapshot),
      async listFirmware() {
        return { ok: true, builds: [], latest: null, uploads: false };
      },
      async uploadFirmware() {
        throw new Error("must not upload");
      },
      async deleteFirmware() {
        throw new Error("must not delete");
      },
    };
    renderAt(port, "/firmware", 0, undefined, { firmware: <FirmwarePage /> });
    expect(await screen.findByText(/no storage for firmware yet/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Upload" })).toBeDisabled();
    expect(screen.getByLabelText("Firmware file")).toBeDisabled();
  });
});

describe("firmware update button (step 4)", () => {
  it("posts to the kit's update route with the request header, and says each refusal plainly", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    let reply: { status: number; body: unknown } = { status: 202, body: { kitId: "kit_desk", version: "1.2.0", from: "1.0.0" } };
    const port = new WorkerHttpAdapter({
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init });
        return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
      },
    });
    const sent = await port.updateKitFirmware("kit_desk");
    expect(sent).toEqual({ ok: true, message: expect.stringContaining("Update to 1.2.0 sent.") });
    expect(calls[0]?.url).toBe("/v0/kits/kit_desk/firmware/update");
    expect(calls[0]?.init?.method).toBe("POST");
    expect((calls[0]?.init?.headers as Record<string, string>)["x-yy-request"]).toBe("1");
    for (const [error, text] of [
      ["offline", /not connected/],
      ["not_reported", /not reported its firmware/],
      ["firmware_too_old", /USB flash/],
      ["no_build", /No firmware build/],
      ["build_not_trusted", /not signed with this Worker's signing key/],
      ["signing_key_not_configured", /FIRMWARE_SIGNING_KEY/],
      ["not_configured", /FIRMWARE bucket/],
      ["not_migrated", /migrations/],
      ["not_found", /no longer on this Worker/],
    ] as const) {
      reply = { status: error === "no_build" || error === "not_found" ? 404 : error.startsWith("not_") && error !== "not_reported" ? 503 : error === "signing_key_not_configured" ? 503 : 409, body: { error } };
      const result = await port.updateKitFirmware("kit_desk");
      expect(result.ok, error).toBe(false);
      expect(result.message).toMatch(text);
      expect(result.message).toContain("Nothing was sent to the phone.");
    }
    for (const status of [500, 502]) {
      reply = { status, body: {} };
      expect((await port.updateKitFirmware("kit_desk")).message).toMatch(/not known whether the update was sent/);
    }
    const dropped = new WorkerHttpAdapter({ fetchImpl: async () => { throw new TypeError("Failed to fetch"); } });
    expect(await dropped.updateKitFirmware("kit_desk")).toEqual({ ok: false, message: expect.stringMatching(/not known whether the update was sent/) });
    reply = { status: 401, body: { error: "unauthorized" } };
    expect((await port.updateKitFirmware("kit_desk")).ok).toBe(false);
  });

  it("maps takesUpdates and the phone's latest update report", async () => {
    const update = { version: "1.2.0", state: "waiting", reason: "line_busy", at: new Date().toISOString() };
    const snapshot = await snapshotFor(
      { version: "1.0.0", reportedAt: null, updateAvailable: true, takesUpdates: true, update } as never,
      { firmwareBuilds: true, firmwareLatest: BUILD },
    );
    expect(snapshot.kits[0]?.firmware).toEqual({ version: "1.0.0", reportedAt: null, updateAvailable: true, takesUpdates: true, update });
    renderAt(snapshotPort(snapshot), "/");
    expect(await screen.findByText("Update 1.2.0: waiting for the handset to be hung up.")).toBeInTheDocument();
  });

  it("says a too-old phone needs a USB flash instead of showing Update", async () => {
    const snapshot = await snapshotFor({ version: "0.1.0", reportedAt: null, updateAvailable: true, takesUpdates: false } as never, { firmwareBuilds: true, firmwareLatest: BUILD });
    renderAt({ ...snapshotPort(snapshot), async updateKitFirmware() { throw new Error("must not send"); } }, "/");
    expect(await screen.findByText("Needs one USB flash before it can update over Wi-Fi.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Update / })).not.toBeInTheDocument();
  });

  it("shows a refusal as an error, and a thrown request as not known", async () => {
    const snapshot = await snapshotFor({ version: "1.0.0", reportedAt: null, updateAvailable: true }, { firmwareBuilds: true, firmwareLatest: BUILD });
    let throwNext = false;
    const port: DashboardPort = {
      ...snapshotPort(snapshot),
      async updateKitFirmware() {
        if (throwNext) throw new Error("boom");
        return { ok: false, message: "This phone is not connected right now." };
      },
    };
    const user = userEvent.setup();
    renderAt(port, "/");
    await user.click(await screen.findByRole("button", { name: "Update Desk Handset" }));
    expect(await screen.findByText("This phone is not connected right now.")).toHaveClass("firmware-update-error");
    throwNext = true;
    await user.click(screen.getByRole("button", { name: "Update Desk Handset" }));
    expect(await screen.findByText(/not known whether the update was sent/)).toBeInTheDocument();
  });

  it("shows Update next to Update available, sends it for that phone, and does not open the phone", async () => {
    const snapshot = await snapshotFor({ version: "1.0.0", reportedAt: null, updateAvailable: true }, { firmwareBuilds: true, firmwareLatest: BUILD });
    const sent: string[] = [];
    const port: DashboardPort = {
      ...snapshotPort(snapshot),
      async updateKitFirmware(kitId) {
        sent.push(kitId);
        return { ok: true, message: "Update to 1.2.0 sent." };
      },
    };
    const user = userEvent.setup();
    renderAt(port, "/");
    await user.click(await screen.findByRole("button", { name: "Update Desk Handset" }));
    expect(await screen.findByText("Update to 1.2.0 sent.")).toBeInTheDocument();
    expect(sent).toEqual(["kit_desk"]);
    expect(screen.getByRole("link", { name: "Desk Handset" })).toBeInTheDocument();
  });

  it("has no Update button on a phone that is current, or without the route", async () => {
    const current = await snapshotFor({ version: "1.2.0", reportedAt: null, updateAvailable: false }, { firmwareBuilds: true, firmwareLatest: BUILD });
    const shown = renderAt({ ...snapshotPort(current), async updateKitFirmware() { throw new Error("must not send"); } }, "/");
    expect(await screen.findByText("Firmware 1.2.0")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Update / })).not.toBeInTheDocument();
    shown.unmount();
    renderAt(snapshotPort(await snapshotFor({ version: "1.0.0", reportedAt: null, updateAvailable: true }, { firmwareBuilds: true, firmwareLatest: BUILD })), "/");
    expect(await screen.findByText("Update available (1.2.0)")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Update / })).not.toBeInTheDocument();
  });
});

describe("firmware update report (step 4)", () => {
  const at = "2026-11-30T19:00:00.000Z";
  const now = Date.parse(at) + 60_000;
  it("says each state in plain words, maps reason words, and keeps unknown ones", () => {
    expect(updateReportLabel({ version: "1.2.0", state: "waiting", reason: null, at }, now)).toBe("Update 1.2.0: waiting for the line to be free.");
    expect(updateReportLabel({ version: "1.2.0", state: "downloading", reason: null, at }, now)).toBe("Update 1.2.0: downloading.");
    expect(updateReportLabel({ version: "1.2.0", state: "restarting", reason: null, at }, now)).toBe("Update 1.2.0: installed, restarting.");
    expect(updateReportLabel({ version: "1.2.0", state: "failed", reason: "download_failed", at }, now)).toMatch(/^Update 1\.2\.0 failed: the download did not finish \(.+\)\. The phone kept its current version\.$/);
    expect(updateReportLabel({ version: "1.2.0", state: "refused", reason: "invalid_image", at }, now)).toMatch(/not signed with the key it trusts/);
    expect(updateReportLabel({ version: "1.2.0", state: "refused", reason: "something_new", at }, now)).toMatch(/: something_new/);
    expect(updateReportLabel({ version: "1.2.0", state: "rolled_back", reason: null, at }, now)).toMatch(/went back to its previous version/);
  });

  it("calls an old in-progress report stale, but not a final one", () => {
    const later = Date.parse(at) + UPDATE_REPORT_STALE_MS + 1;
    expect(updateReportLabel({ version: "1.2.0", state: "waiting", reason: null, at }, later)).toMatch(/no news from the phone \(last report .+\)\. Press Update to send it again\./);
    expect(updateReportLabel({ version: "1.2.0", state: "failed", reason: null, at }, later)).toMatch(/failed/);
  });

  it("hides the report once the phone runs that version, or is no longer behind", async () => {
    const update = { version: "1.2.0", state: "restarting", reason: null, at: new Date().toISOString() };
    const done = renderAt(snapshotPort(await snapshotFor({ version: "1.2.0", reportedAt: null, updateAvailable: false, update } as never, { firmwareBuilds: true, firmwareLatest: BUILD })), "/");
    expect(await screen.findByText("Firmware 1.2.0")).toBeInTheDocument();
    expect(screen.queryByText(/Update 1\.2\.0:/)).not.toBeInTheDocument();
    done.unmount();
    const same = renderAt(snapshotPort(await snapshotFor({ version: "1.2.0", reportedAt: null, updateAvailable: true, update } as never, { firmwareBuilds: true, firmwareLatest: { ...BUILD, version: "1.3.0" } })), "/");
    expect(await screen.findByText("Update available (1.3.0)")).toBeInTheDocument();
    expect(screen.queryByText(/Update 1\.2\.0:/)).not.toBeInTheDocument();
    same.unmount();
    const failed = { ...update, version: "1.1.0", state: "failed" };
    renderAt(snapshotPort(await snapshotFor({ version: "1.3.0", reportedAt: null, updateAvailable: false, update: failed } as never, { firmwareBuilds: true, firmwareLatest: BUILD })), "/");
    expect(await screen.findByText("Firmware 1.3.0")).toBeInTheDocument();
    expect(screen.queryByText(/Update 1\.1\.0 failed/)).not.toBeInTheDocument();
  });

  it("disables the button and says Sending while the request runs, and stays on the phone list", async () => {
    const snapshot = await snapshotFor({ version: "1.0.0", reportedAt: null, updateAvailable: true }, { firmwareBuilds: true, firmwareLatest: BUILD });
    let release: (value: { ok: boolean; message: string }) => void = () => undefined;
    const port: DashboardPort = {
      ...snapshotPort(snapshot),
      updateKitFirmware: () => new Promise((resolve) => (release = resolve)),
    };
    const user = userEvent.setup();
    renderAt(port, "/");
    await user.click(await screen.findByRole("button", { name: "Update Desk Handset" }));
    const busy = await screen.findByRole("button", { name: "Sending update to Desk Handset" });
    expect(busy).toBeDisabled();
    expect(busy).toHaveTextContent("Sending…");
    release({ ok: true, message: "Update to 1.2.0 sent." });
    expect(await screen.findByText("Update to 1.2.0 sent.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Your phones" })).toBeInTheDocument();
  });
});
