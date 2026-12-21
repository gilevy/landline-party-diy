import { createContext, useEffect, useState, type ComponentType } from "react";
import { Monitor, ChevronDown } from "lucide-react";
import type { CompanionApi, TestCallEvent } from "@/port/types";
import { Button } from "./ui/button";

export type ApprovalProps = {
  approval: Extract<TestCallEvent, {type:"approval"}>;
  decide(pin: string | null): void;
};

export type PhoneTarget = {name: string; path: string; shared: boolean};
export const CompanionUI = createContext<{
  Setup: ComponentType<{api: CompanionApi; phones?: PhoneTarget[]}>;
  Approval: ComponentType<ApprovalProps>;
} | null>(null);

export function ActionPicker({api, selected, onChange}: {api: CompanionApi; selected: string[]; onChange(actions: string[]): void}) {
  const [open, setOpen] = useState(selected.length > 0 || window.location.hash === "#computer-actions");
  useEffect(() => {
    if (window.location.hash === "#computer-actions") document.getElementById("computer-actions")?.scrollIntoView?.({block:"center"});
  }, []);
  const [state, setState] = useState<Awaited<ReturnType<CompanionApi["list"]>>>();
  const [failed, setFailed] = useState(false);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!open) return;
    let active = true;
    const refresh = () => void api.list().then(result => {
      if (active) { setState(result); setFailed(false); }
    }).catch(() => { if (active) setFailed(true); });
    refresh();
    window.addEventListener("focus", refresh);
    return () => {active = false; window.removeEventListener("focus", refresh);};
  }, [api, open, version]);
  const actions = state?.devices.flatMap(d => d.online ? (d.inventory?.actions ?? []).map(a => ({
    ref: d.id + "." + a.id, device:d.name, label:a.label, protectedAction:a.requirePin !== false, ownPin:a.requirePin !== false && a.hasOwnPin === true,
  })) : []) ?? [];
  const missing = selected.filter(id => !actions.some(a => a.ref === id));
  return <section id="computer-actions" className="companion-picker">
    <button type="button" aria-expanded={open} className="companion-toggle" onClick={() => setOpen(!open)}>
      <Monitor size={20}/> Computer actions <span>{selected.length ? selected.length + " selected" : "Optional"}</span><ChevronDown size={18}/>
    </button>
    {open && <>
      <p className="hint">Choose up to 12 actions. Your AI provider receives selected labels and approved results. These may be spoken and recorded. Each action can run once per call. Anyone who reaches this step can use actions marked “No PIN”.</p>
      {failed ? <p role="alert">Could not reach the Worker.</p> : !state ? <p>Looking for computers…</p> : <>
        {!state.devices.length && <p>Pair a computer to get started. The included demo works without an external account.</p>}
        {state.devices.filter(d => !d.online || !d.inventory?.actions?.length).map(d => <p key={d.id}>{d.name} · {d.online ? "No actions enabled" : "Offline"}</p>)}
        {!state.pinConfigured && actions.some(a => a.protectedAction) && <p>Set a household PIN to enable protected actions.</p>}
        {actions.map(({ref,label,device,protectedAction,ownPin}) => (
          <label key={ref} className="companion-choice">
            <input type="checkbox" checked={selected.includes(ref)} disabled={!selected.includes(ref) && ((protectedAction && !state.pinConfigured) || selected.length >= 12)}
              onChange={e => onChange(e.target.checked ? [...selected,ref] : selected.filter(id => id !== ref))}/>
            <span>{label}<small>{device} · {ownPin ? "Own PIN required" : protectedAction ? "PIN required" : "No PIN · Any caller"}</small></span>
          </label>
        ))}
        {missing.length > 0 && <p role="alert">{missing.length} unavailable. Reconnect the computer or select the updated actions. <Button variant="outline" onClick={() => onChange(selected.filter(id => !missing.includes(id)))}>Remove unavailable</Button></p>}
        {!!selected.length && <p className="hint">Try it uses this selection immediately, including real actions. Save and apply to enable it on all phones using this flow. Separate copies start with no actions.</p>}
      </>}
      <div className="integration-actions"><a href="/integrations#companion" target="_blank" rel="noreferrer">Set up a computer in a new tab ↗</a>
        <Button variant="outline" onClick={() => setVersion(v => v + 1)}>Refresh actions</Button></div>
    </>}
  </section>;
}
