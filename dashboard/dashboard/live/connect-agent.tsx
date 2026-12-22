import { useEffect, useState, type FormEvent } from "react";
import { BrandLockup } from "@/components/quiet-mark";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/** Where an app sends the owner to approve it: the Worker's OAuth authorization endpoint (worker/backend/src/agents/sign-in.ts). */
export const CONNECT_PATH = "/agents/connect";

type Scope = "messages" | "ring";

interface Asked {
  clientName: string;
  suggestedName: string;
  /** The host the browser goes to afterwards. The app picks its own name, so this is what tells the owner who it is. */
  returnsTo: string;
  scopes: Scope[];
  phones: { kitId: string; name: string; access: "off" | "messages" | "rings"; from: string; to: string }[];
}

type Answer = { ok: true; body: Record<string, unknown> } | { ok: false; error: string; redirect?: string };

const PROBLEMS: Record<string, string> = {
  invalid_agent: "Give the agent a name of up to 40 letters and numbers, at least one phone, and something it may do.",
  limit_reached: "This Worker already has as many agents as it allows. Revoke one first.",
  not_migrated: "This Worker's database needs its newest migrations before an agent can sign in.",
  unauthorized: "You are signed out. Reload this page and sign in again.",
};

async function ask(step: "" | "/approve" | "/deny", body: Record<string, unknown>, fetchImpl: typeof fetch): Promise<Answer> {
  try {
    const response = await fetchImpl(`/v0/agents/connect${step}`, {
      method: "POST",
      credentials: "same-origin",
      redirect: "error",
      headers: { "content-type": "application/json", "x-yy-request": "1" },
      body: JSON.stringify(body),
    });
    const read = (await response.json()) as Record<string, unknown>;
    if (response.ok) return { ok: true, body: read };
    return { ok: false, error: String(read.error ?? "unsupported"), ...(typeof read.redirect === "string" ? { redirect: read.redirect } : {}) };
  } catch {
    return { ok: false, error: "unreachable" };
  }
}

const isLocal = (host: string) => /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);

/** Shown signed in, at an address an app made. Nothing is granted until Connect, and the Worker checks it all again. */
export function ConnectAgent({ query, fetchImpl = fetch, go = (url) => window.location.assign(url) }: { query: string; fetchImpl?: typeof fetch; go?: (url: string) => void }) {
  const [asked, setAsked] = useState<Asked | null>(null);
  const [refused, setRefused] = useState<{ error: string; redirect?: string } | null>(null);
  const [scopes, setScopes] = useState<Scope[]>([]);
  const [kitIds, setKitIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    void ask("", { query }, fetchImpl).then((answer) => {
      if (!current) return;
      if (!answer.ok) return setRefused(answer);
      const body = answer.body as unknown as Asked;
      setAsked(body);
      setScopes(body.scopes);
    });
    return () => {
      current = false;
    };
  }, [query, fetchImpl]);

  async function send(step: "/approve" | "/deny", body: Record<string, unknown>) {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    const answer = await ask(step, { query, ...body }, fetchImpl);
    if (answer.ok) return go(String(answer.body.redirect));
    setBusy(false);
    setProblem(PROBLEMS[answer.error] ?? "The Worker did not accept that. Try again, or start over from the app.");
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void send("/approve", { name: String(form.get("name") ?? ""), kitIds, scopes, shareAnswers: form.get("share") === "on" });
  }

  const flip = <T,>(list: T[], item: T) => (list.includes(item) ? list.filter((one) => one !== item) : [...list, item]);
  const opened = asked?.phones.filter((phone) => phone.access === "off" && kitIds.includes(phone.kitId)) ?? [];
  const hours = [...new Set(opened.map((phone) => `${phone.from} to ${phone.to}`))].join(" or ");

  return (
    <div className="app qb-signin" data-screen="page">
      <div className="qb-ribbon" aria-hidden="true" />
      <main id="content" className="content qb-signin-main">
        <div className="qb-hero">
          <BrandLockup />
          <p className="eyebrow">Personal agents</p>
          <h1>Connect an agent</h1>
          <i className="qb-rule" aria-hidden="true" />
          {asked ? (
            <p className="lede">
              An app that calls itself <strong>{asked.clientName}</strong> wants to reach your phones. If you connect it, it
              gets its access at <strong>{asked.returnsTo}</strong>
              {isLocal(asked.returnsTo) ? ", which is an app on this computer" : ""}. Only go on if you just started this yourself.
            </p>
          ) : null}
        </div>
        {!asked && !refused ? <p role="status">Checking what the app asked for…</p> : null}
        {refused ? (
          <div className="alert" role="alert">
            <p>{PROBLEMS[refused.error] ?? "This link from the app is not complete or not valid, so nothing was connected. Start again from the app."}</p>
            {refused.redirect ? (
              <Button variant="outline" onClick={() => go(refused.redirect ?? "")}>
                Back to the app
              </Button>
            ) : null}
          </div>
        ) : null}
        {asked ? (
          <form className="qb-form connect-agent" onSubmit={onSubmit}>
            <div>
              <Label htmlFor="agent-name">Name</Label>
              <Input id="agent-name" name="name" defaultValue={asked.suggestedName} maxLength={40} autoComplete="off" required aria-describedby="agent-name-hint" />
              <p className="hint" id="agent-name-hint">People hear this when it calls: “A call from {asked.suggestedName || "Robin's helper"}, an AI.”</p>
            </div>
            <fieldset>
              <legend>Phones it can reach</legend>
              {asked.phones.length === 0 ? <p className="hint">Add a phone to this Worker first.</p> : null}
              {asked.phones.map((phone) => (
                <label key={phone.kitId} className="connect-choice">
                  <input type="checkbox" checked={kitIds.includes(phone.kitId)} onChange={() => setKitIds(flip(kitIds, phone.kitId))} />
                  <span>
                    {phone.name}
                    {phone.access === "messages" ? <span className="hint"> Takes messages only</span> : null}
                    {phone.access === "rings" ? <span className="hint"> Rings from {phone.from} to {phone.to}</span> : null}
                  </span>
                </label>
              ))}
              {opened.length > 0 ? (
                <p className="hint" role="status">
                  {opened.map((phone) => phone.name).join(", ")} {opened.length === 1 ? "is" : "are"} closed to agents now. Connecting opens{" "}
                  {opened.length === 1 ? "it" : "them"} {scopes.includes("ring") ? `to messages, and to calls from ${hours}` : "to messages"}.
                </p>
              ) : null}
            </fieldset>
            <fieldset>
              <legend>What it can do</legend>
              <label className="connect-choice">
                <input type="checkbox" checked={scopes.includes("messages")} onChange={() => setScopes(flip(scopes, "messages"))} />
                <span>Leave messages, and read messages left for it</span>
              </label>
              <label className="connect-choice">
                <input type="checkbox" checked={scopes.includes("ring")} onChange={() => setScopes(flip(scopes, "ring"))} />
                <span>Ring the phone and talk to whoever answers</span>
              </label>
              <label className="connect-choice">
                <input type="checkbox" name="share" />
                <span>
                  Get what people say on its calls, as text
                  <span className="hint"> Without this it only gets the keys they press.</span>
                </span>
              </label>
            </fieldset>
            {problem ? (
              <p className="alert" role="alert">
                {problem}
              </p>
            ) : null}
            <div className="connect-actions">
              <Button type="submit" aria-busy={busy} aria-disabled={busy} disabled={kitIds.length === 0 || scopes.length === 0}>
                {busy ? "Connecting" : "Connect"}
              </Button>
              <Button type="button" variant="outline" onClick={() => void send("/deny", {})}>
                Don’t connect
              </Button>
            </div>
          </form>
        ) : null}
      </main>
    </div>
  );
}
