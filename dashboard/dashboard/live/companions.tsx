import type { ApprovalProps, PhoneTarget } from "@/components/computer-companions";
import { Check, Monitor, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import type { CompanionApi, CompanionDevice } from "@/port/types";
import { Button } from "@/components/ui/button";

export function ComputerCompanions({ api, phones = [] }: { api: CompanionApi; phones?: PhoneTarget[] }) {
  const [open, setOpen] = useState(() => window.location.hash === "#companion");
  useEffect(() => {
    if (open && window.location.hash === "#companion") document.getElementById("companion")?.scrollIntoView?.();
  }, [open]);
  useEffect(() => {
    const reveal = () => { if (window.location.hash === "#companion") setOpen(true); };
    window.addEventListener("hashchange", reveal);
    return () => window.removeEventListener("hashchange", reveal);
  }, []);
  return (
    <section id="companion" className="integration-group companion" aria-labelledby="companion-heading">
      <h2 id="companion-heading">Computer Companion</h2>
      <p className="hint">Connect your computer, then choose which actions callers can request. Start with the built-in simulation.</p>
      <Button variant="outline" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? "Hide computers" : "Manage computers"}
      </Button>
      {open && <Pairing api={api} phones={phones} />}
    </section>
  );
}

function Pairing({ api, phones }: { api: CompanionApi; phones: PhoneTarget[] }) {
  const [configured, setConfigured] = useState(false);
  const [devices, setDevices] = useState<CompanionDevice[]>([]);
  const [name, setName] = useState("");
  const [ticket, setTicket] = useState<{ code: string; ttlMs: number; name: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [offline, setOffline] = useState(false);
  const [remove, setRemove] = useState("");

  useEffect(() => {
    if (busy) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const {devices: rows, pinConfigured} = await api.list();
        if (!active) return;
        setConfigured(pinConfigured);
        setDevices(rows);
        setOffline(false);
        if (ticket && rows.some(d => d.name === ticket.name)) {
          setTicket(undefined);
          setName("");
        }
      } catch {
        if (active) setOffline(true);
      }
      if (active) timer = setTimeout(refresh, ticket ? 2000 : 10000);
    }
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [api, busy, ticket]);

  useEffect(() => {
    if (!ticket) return;
    const timer = setTimeout(() => setTicket(undefined), ticket.ttlMs);
    return () => clearTimeout(timer);
  }, [ticket]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await action(); }
    catch (e) { setError(e instanceof Error ? e.message : "Try again."); }
    finally { setBusy(false); }
  }

  const ready = devices.some(d => d.online && d.inventory?.actions?.some(a => configured || a.requirePin === false));
  return (
    <div className="companion-steps">
      <div className="integration-card">
      <h3><Monitor size={20} aria-hidden="true"/> 1. Connect a computer</h3>
      {offline ? <p role="alert">Computer status unavailable. Retrying…</p> : devices.map(({ id, name, online, inventory }) => (
        <div key={id} className="companion-device">
          <strong>{name}</strong> · <span className={online ? "companion-online" : ""}>{online ? "Connected" : "Offline"}</span>
          {online && inventory && <p className="hint">{inventory.servers} {inventory.servers === 1 ? "server" : "servers"} · {inventory.tools} tools · {inventory.actions?.length ?? 0} actions{inventory.failed > 0 && " · Failed servers " + inventory.failed}</p>}
          {online && inventory?.actions?.map(a => <div key={a.id}>
            <p className="companion-action"><Check size={16} /> {a.label} <small>{a.requirePin === false ? "No PIN" : a.hasOwnPin ? "Own PIN" : "PIN required"}</small></p>
            {a.requirePin !== false && configured && <ActionPin label={a.label} hasOwnPin={!!a.hasOwnPin} busy={busy}
              save={pin => run(() => api.setActionPin(id + "." + a.id, pin))} />}
          </div>)}
          {!online && <p className="hint">Run <code>npm start -- demo</code> for the simulation or <code>npm start</code> for your own servers. Keep the terminal open and the computer awake.</p>}
          {online && !inventory?.actions?.length && <p className="hint">No actions enabled. Add actions to servers.json or restart with <code>npm start -- demo</code>.</p>}
          {remove === id ? (
            <div className="integration-actions">
              <Button disabled={busy} onClick={() => void run(async () => { await api.revoke(id); setRemove(""); })}>Confirm unpairing</Button>
              <Button variant="outline" onClick={() => setRemove("")}>Keep paired</Button>
            </div>
          ) : <Button variant="outline" onClick={() => setRemove(id)}>Unpair</Button>}
        </div>
      ))}
      <details open={devices.length === 0 || !!ticket}>
        <summary>{devices.length ? "Pair another computer" : "First time setup"}</summary>
        <p>On your computer, open the <code>companion</code> folder in the project and run <code>npm ci</code> with Node.js 22.18 or newer.</p>
      {ticket ? (
        <div role="status">
          <p>In the companion directory on {ticket.name}, run</p>
          <code className="break-all">npm start -- pair {window.location.origin}</code>
          <p>Paste this private code when prompted. It expires in five minutes.</p>
          <code className="break-all">{ticket.code}</code>
          <p>Next, choose a start command below.</p>
          <Button variant="outline" disabled={busy} onClick={() => void run(async () => { await api.cancel(); setTicket(undefined); })}>Cancel pairing</Button>
        </div>
      ) : (
        <form onSubmit={event => {
          event.preventDefault();
          void run(async () => setTicket({ ...await api.pair(name.trim()), name: name.trim() }));
        }}>
          <label>Computer name <input className="rounded border p-2" value={name} disabled={busy} maxLength={48} placeholder="Omarchy desktop" onChange={event => setName(event.target.value)} /></label>
          <Button type="submit" className="yy-primary" disabled={busy || !name.trim()}>Create pairing code</Button>
          <p className="hint">Creating a code replaces any unused code for this household.</p>
        </form>
      )}
      <p><strong>Try a simulation</strong> · Run <code>npm start -- demo</code> for sample actions without an external account.</p>
      <p className="hint">For your own MCP servers, run <code>npm start</code> instead. Keep the terminal open.</p>
      </details>
      </div>
      <div className="integration-card">
        <h3><ShieldCheck size={20} aria-hidden="true"/> 2. Set a PIN for protected actions</h3>
        <p className="hint">Use a separate household PIN. Never say it aloud. You can skip this step for actions marked “No PIN”. Any caller who reaches them can use them.</p>
        <p className="hint">Under step 1, you can give a protected action its own PIN. It must differ from the household PIN. Choose a different PIN for each sensitive action because actions can share PINs.</p>
        <PinSetup configured={configured} api={api} saved={() => setConfigured(true)} />
      </div>
      <div className="integration-card">
        <h3>3. Choose actions for a phone</h3>
        <p>Enable AI on the phone and choose a configured voice in <strong>Talk to AI</strong>. Select actions and press <strong>Try it</strong>. Ask for one by name. Then <strong>Save draft</strong> and <strong>Apply</strong> on the Flow tab.</p>
        {ready ?
          (phones.length ? phones.map(phone => <a key={phone.path} href={phone.path}>Choose actions for {phone.name}{phone.shared ? " (shared flow)" : ""} →</a>) :
          <a href="/">Choose a phone and add Talk to AI on its Flow tab →</a>) : <p className="hint">Connect a computer with enabled actions. Protected actions also need a PIN.</p>}
      </div>
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

function PinSetup({configured, api, saved}: {configured: boolean; api: CompanionApi; saved(): void}) {
  const [editing, setEditing] = useState(false);
  const [pin, setPin] = useState("");
  const [repeat, setRepeat] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  if (configured && !editing) return <div><p className="companion-online" role="status">PIN set</p><Button variant="outline" onClick={() => setEditing(true)}>Change PIN</Button></div>;
  return <form onSubmit={async event => {
    event.preventDefault();
    if (busy || pin.length !== 5 || pin !== repeat) return;
    setBusy(true);
    try { await api.setPin(pin); saved(); setEditing(false); setError(false); }
    catch { setError(true); }
    finally { setPin(""); setRepeat(""); setBusy(false); }
  }}>
    <label>5-digit PIN <input className="field-control" autoComplete="new-password" type="password" inputMode="numeric" maxLength={5} value={pin} onChange={e => setPin(e.target.value.replace(/\D/g, ""))}/></label>
    <label>Repeat PIN <input className="field-control" autoComplete="new-password" type="password" inputMode="numeric" maxLength={5} value={repeat} onChange={e => setRepeat(e.target.value.replace(/\D/g, ""))}/></label>
    <Button type="submit" className="yy-primary" disabled={busy || pin.length !== 5 || repeat !== pin}>Save PIN</Button>
    {repeat.length === 5 && repeat !== pin && <p role="alert">The PINs don’t match.</p>}
    {error && <p role="alert">PIN could not be saved. Choose a PIN different from all action PINs and check your connection.</p>}
  </form>;
}

// One action's own PIN. The dashboard only learns whether it is set.
function ActionPin({label, hasOwnPin, busy, save}: {label: string; hasOwnPin: boolean; busy: boolean; save(pin: string | null): Promise<void>}) {
  const [editing, setEditing] = useState(false);
  const [pin, setPin] = useState("");
  const [repeat, setRepeat] = useState("");
  if (!editing) return <div className="integration-actions">
    <Button variant="outline" disabled={busy} aria-label={(hasOwnPin ? "Change own PIN for " : "Set own PIN for ") + label} onClick={() => setEditing(true)}>{hasOwnPin ? "Change own PIN" : "Set own PIN"}</Button>
    {hasOwnPin && <Button variant="outline" disabled={busy} aria-label={"Use household PIN for " + label} onClick={() => void save(null)}>Use household PIN</Button>}
  </div>;
  return <form onSubmit={event => {
    event.preventDefault();
    if (busy || pin.length !== 5 || pin !== repeat) return;
    void save(pin);
    setPin(""); setRepeat(""); setEditing(false);
  }}>
    <label>5-digit PIN for {label} <input className="field-control" autoComplete="new-password" type="password" inputMode="numeric" maxLength={5} value={pin} onChange={e => setPin(e.target.value.replace(/\D/g, ""))}/></label>
    <label>Repeat PIN for {label} <input className="field-control" autoComplete="new-password" type="password" inputMode="numeric" maxLength={5} value={repeat} onChange={e => setRepeat(e.target.value.replace(/\D/g, ""))}/></label>
    <div className="integration-actions">
      <Button type="submit" className="yy-primary" disabled={busy || pin.length !== 5 || repeat !== pin}>Save PIN</Button>
      <Button variant="outline" onClick={() => { setPin(""); setRepeat(""); setEditing(false); }}>Cancel</Button>
    </div>
    {repeat.length === 5 && repeat !== pin && <p role="alert">The PINs don’t match.</p>}
  </form>;
}

export function ApprovalPanel({approval, decide}: ApprovalProps) {
  const [pin, setPin] = useState("");
  const [sent, setSent] = useState(false);
  return <section className="companion-approval" aria-label="Approve computer action">
        <p className="eyebrow">Computer approval</p>
        <h3>{approval.label}</h3>
        {sent ? <p role="status">Waiting for the result…</p> : <>
          {approval.attempts > 0 && <p role="alert">Incorrect PIN. Try again.</p>}
          <label>Enter your 5-digit PIN. Never say it aloud.
            <input autoFocus className="field-control" type="password" inputMode="numeric" value={pin} autoComplete="off" maxLength={5}
              onChange={e => setPin(e.target.value.replace(/[^0-9]/g, ""))}
              onKeyDown={e => { if (e.key === "Enter") e.preventDefault(); }} />
          </label>
          <div className="integration-actions">
            <Button disabled={pin.length !== 5} onClick={() => { decide(pin); setPin(""); setSent(true); }}>Approve once</Button>
            <Button variant="outline" onClick={() => { decide(null); setPin(""); setSent(true); }}>Decline</Button>
          </div>
        </>}
      </section>;
}

export const companionUI = { Setup: ComputerCompanions, Approval: ApprovalPanel };
