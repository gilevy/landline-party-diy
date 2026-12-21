import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useDashboard } from "@/load-context";
import { beginRequest, isCurrentRequest } from "@/port/latest-request";
import type { FirmwareBuild } from "@/port/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

type ListState = { status: "loading" } | { status: "ready"; builds: FirmwareBuild[]; uploads: boolean } | { status: "error"; message: string };
type Note = { ok: boolean; text: string };

function sizeLabel(bytes: number): string {
  return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(2)} MB` : `${Math.round(bytes / 1024)} KB`;
}

function dateLabel(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/**
 * Firmware builds for OTA updates. The owner uploads a build here; the newest one is "latest", and every phone that
 * reported an older version shows "Update available" in the phone list. Uploading sends nothing to any phone.
 * Shown only on an adapter and Worker that can hold builds.
 */
export function FirmwarePage() {
  const { load, port, reload } = useDashboard();
  const available =
    Boolean(port.listFirmware && port.uploadFirmware && port.deleteFirmware) && load.status === "ready" && load.snapshot.firmwareBuilds === true;
  const [list, setList] = useState<ListState>({ status: "loading" });
  const [note, setNote] = useState<Note | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const requestRef = useRef(0);

  const refresh = useCallback(async () => {
    if (!port.listFirmware) return;
    const token = beginRequest(requestRef);
    try {
      const result = await port.listFirmware();
      if (!isCurrentRequest(requestRef, token)) return;
      setList(result.ok ? { status: "ready", builds: result.builds, uploads: result.uploads } : { status: "error", message: result.message });
    } catch {
      if (!isCurrentRequest(requestRef, token)) return;
      setList({ status: "error", message: "The firmware list could not be read. Reload to try again." });
    }
  }, [port]);

  useEffect(() => {
    if (available) void refresh();
  }, [available, refresh]);

  if (load.status === "loading") return <p role="status">Loading…</p>;
  if (!available) {
    return (
      <div className="alert" role="alert">
        <h1>Firmware</h1>
        <p>This Worker cannot hold firmware builds yet. It needs the firmware routes and its latest database migration.</p>
      </div>
    );
  }

  const kits = load.snapshot.kits;
  const behind = kits.filter((kit) => kit.firmware?.updateAvailable === true).length;
  const builds = list.status === "ready" ? list.builds : [];
  const latest = builds[0] ?? null;

  async function remove(version: string) {
    if (!port.deleteFirmware) return;
    setDeleting(version);
    try {
      const result = await port.deleteFirmware(version);
      setNote({ ok: result.ok, text: result.message });
      await refresh();
      await reload();
    } catch {
      setNote({ ok: false, text: "The request failed. It is not known whether the build was deleted. Reload to see the builds as they are now." });
    } finally {
      setDeleting(null);
    }
  }

  return (
    <div className="operators-page firmware-page">
      <header className="qb-hed page-heading">
        <p className="eyebrow">Phone updates</p>
        <h1>Firmware</h1>
        <i className="qb-rule" aria-hidden="true" />
        <p className="lede">
          Upload a firmware build here. The newest build is the latest version for every phone, and each phone on an older
          version shows “Update available” in the phone list. Uploading does not send anything to a phone.
        </p>
      </header>
      <p className={note && !note.ok ? "alert" : "hint"} role="status">
        {note?.text ?? ""}
      </p>
      <section className="operators-section" aria-labelledby="firmware-latest-heading">
        <h2 id="firmware-latest-heading">Latest version</h2>
        <p>
          {latest ? (
            <>
              <strong>{latest.version}</strong>, uploaded {dateLabel(latest.uploadedAt)}.{" "}
              {behind === 0
                ? "No phone has reported an older version."
                : `${behind} ${behind === 1 ? "phone has" : "phones have"} reported an older version.`}
            </>
          ) : list.status === "ready" ? (
            "No build uploaded yet."
          ) : null}
        </p>
      </section>
      <UploadForm
        latest={latest?.version ?? null}
        uploads={list.status !== "ready" || list.uploads}
        onDone={async (result) => {
          setNote(result);
          await refresh();
          await reload();
        }}
      />
      <section className="operators-section" aria-labelledby="firmware-builds-heading">
        <h2 id="firmware-builds-heading">Builds</h2>
        {list.status === "loading" ? <p role="status">Loading builds…</p> : null}
        {list.status === "error" ? (
          <div className="alert" role="alert">
            <p>{list.message}</p>
          </div>
        ) : null}
        {list.status === "ready" && builds.length > 0 ? (
          <div className="fact-wrap">
            <table className="fact-table operators-table">
              <caption className="sr-only">Uploaded firmware builds, newest first</caption>
              <thead>
                <tr>
                  <th scope="col">Version</th>
                  <th scope="col">Uploaded</th>
                  <th scope="col">Size</th>
                  <th scope="col">SHA-256</th>
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {builds.map((build, index) => (
                  <tr key={build.version} data-firmware={build.version}>
                    <th scope="row">
                      <code>{build.version}</code>
                      {index === 0 ? <span className="operator-self"> (latest)</span> : null}
                    </th>
                    <td>{dateLabel(build.uploadedAt)}</td>
                    <td>{sizeLabel(build.sizeBytes)}</td>
                    <td>
                      <code title={build.sha256}>{build.sha256.slice(0, 12)}…</code>
                    </td>
                    <td className="operator-actions">
                      <Button
                        variant="outline"
                        aria-label={`Delete firmware ${build.version}`}
                        disabled={deleting !== null}
                        onClick={() => void remove(build.version)}
                      >
                        {deleting === build.version ? "Deleting…" : "Delete"}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </section>
    </div>
  );
}

function UploadForm({ latest, uploads, onDone }: { latest: string | null; uploads: boolean; onDone: (note: Note) => Promise<void> }) {
  const { port } = useDashboard();
  const ids = useId();
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // Bumped after an upload so the file field remounts empty.
  const [fileField, setFileField] = useState(0);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !port.uploadFirmware) return;
    if (!file) {
      setProblem("Choose the firmware .bin file.");
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      const result = await port.uploadFirmware(file);
      if (result.ok) {
        setFile(null);
        setFileField((value) => value + 1);
        await onDone({ ok: true, text: result.message });
        return;
      }
      setProblem(result.message);
    } catch {
      setProblem("The upload failed. It is not known whether the build was saved. Reload to see the builds as they are now.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="operators-section" aria-labelledby={`${ids}-heading`}>
      <h2 id={`${ids}-heading`}>Upload a build</h2>
      <p className="hint">
        Use the kit app image from the firmware build: <code>yada_yada_kit.bin</code>, up to 4 MB. Its version is read
        from inside the file (YY_FIRMWARE_VERSION in the firmware source).
        {latest ? ` It must be newer than ${latest}.` : ""}
      </p>
      {uploads ? null : (
        <p className="alert" role="alert">
          This Worker has no storage for firmware yet (its FIRMWARE bucket is not set up), so builds cannot be uploaded.
        </p>
      )}
      <form className="group-form operators-form" onSubmit={(event) => void onSubmit(event)}>
        <div>
          <Label htmlFor={`${ids}-file`}>Firmware file</Label>
          <Input
            key={fileField}
            id={`${ids}-file`}
            type="file"
            accept=".bin,application/octet-stream"
            disabled={!uploads}
            onChange={(event) => setFile(event.target.files?.[0] ?? null)}
          />
        </div>
        {problem ? (
          <p className="alert" role="alert">
            {problem}
          </p>
        ) : null}
        <Button type="submit" disabled={busy || !uploads}>
          {busy ? "Uploading…" : "Upload"}
        </Button>
      </form>
    </section>
  );
}
