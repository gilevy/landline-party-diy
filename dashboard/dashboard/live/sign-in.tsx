import { useState, type FormEvent } from "react";
import { BrandLockup, Curtain } from "@/components/quiet-mark";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { signIn } from "./session";

/** True on the local dev server (`npm run dev:live`). False when a deployed Worker serves this page. */
export const LOCAL_OPERATOR = ["localhost", "127.0.0.1", "[::1]"].includes(
  typeof window === "undefined" ? "" : window.location.hostname,
);

export function SignIn({ onSignedIn, unreachable }: { onSignedIn: () => void; unreachable: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError(null);
    const result = await signIn(String(form.get("username") ?? ""), String(form.get("password") ?? ""));
    setBusy(false);
    if (result.ok) onSignedIn();
    else setError(result.message);
  }

  return (
    <div className="app qb-signin" data-screen="page">
      <div className="qb-ribbon" aria-hidden="true" />
      <main id="content" className="content qb-signin-main">
        <div className="qb-hero">
          <BrandLockup />
          <p className="eyebrow">{LOCAL_OPERATOR ? "Local Worker" : "Operator console"}</p>
          <h1>Sign in</h1>
          <i className="qb-rule" aria-hidden="true" />
          {LOCAL_OPERATOR ? (
            <p className="lede">
              This dashboard talks to the LandlineParty DIY Worker running on this machine. Sign in with an operator account:
              the first one is created by <code>npm run dev:operator</code> in <code>worker/</code>, and signed-in
              operators can add more.
            </p>
          ) : (
            <p className="lede">
              Sign in with your operator account on this Worker. It can have more than one; a signed-in operator adds
              the others. There is no public sign-up and no email recovery; the owner resets a forgotten password with
              the reset command, for the one account named.
            </p>
          )}
        </div>
        {unreachable ? (
          <div className="alert" role="alert">
            {LOCAL_OPERATOR ? (
              <p>
                The Worker did not answer. Start it with <code>npm run dev</code> in <code>worker/</code>, then reload.
              </p>
            ) : (
              <p>The Worker did not answer. Reload to try again.</p>
            )}
          </div>
        ) : null}
        <form className="qb-form" onSubmit={(event) => void onSubmit(event)}>
          <div>
            <Label htmlFor="username">Username</Label>
            <Input id="username" name="username" autoComplete="username" autoCapitalize="none" spellCheck={false} required />
          </div>
          <div>
            <Label htmlFor="password">Password</Label>
            <Input id="password" name="password" type="password" autoComplete="current-password" required />
          </div>
          {error ? (
            <p className="alert" role="alert">
              {error}
            </p>
          ) : null}
          <div>
            <Button type="submit" aria-busy={busy} aria-disabled={busy}>
              {busy ? "Signing in" : "Sign in"}
            </Button>
          </div>
          <p className="hint">The session is an HttpOnly cookie set by the Worker. This page stores nothing in the browser.</p>
        </form>
      </main>
      <Curtain />
    </div>
  );
}
