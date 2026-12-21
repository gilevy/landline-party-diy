import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useDashboard } from "@/load-context";
import { beginRequest, isCurrentRequest } from "@/port/latest-request";
import { OPERATOR_RULES, type OperatorAccount } from "@/port/types";
import { OperatorsUnavailable } from "@/components/operators-unavailable";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

type ListState = { status: "loading" } | { status: "ready"; operators: OperatorAccount[] } | { status: "error"; message: string };
type Note = { ok: boolean; text: string };

/** "Nov 23, 2026" in the reader's locale, or the stored text when it is not a date. */
function createdLabel(createdAt: string | null): string {
  if (!createdAt) return "Unknown";
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return createdAt;
  return date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

/** Why a row has no Remove button, or null when it can be removed. */
function removeBlocked(operator: OperatorAccount, count: number): string | null {
  if (operator.self) return "This is you. Another operator has to remove this account.";
  if (count <= 1) return "The Worker always keeps one operator.";
  return null;
}

/**
 * Operator accounts on this Worker (multi-operator admin). Everyone listed can sign in and change everything here.
 * There is no public sign-up: a signed-in operator adds the next one. Nobody can remove their own account, and the
 * last one cannot be removed. Shown only on an adapter and Worker that have the operator routes.
 *
 * It lives in `live/`, not `src/`, because adding an operator takes a password field, and the client-only production
 * bundle built from `src/` has no password entry at all. The live entry hands this page to the router.
 */
export function OperatorsPage() {
  const { load, port } = useDashboard();
  const available = Boolean(port.listOperators && port.addOperator && port.removeOperator) && load.status === "ready" && load.snapshot.operatorAdmin === true;
  const [list, setList] = useState<ListState>({ status: "loading" });
  const [note, setNote] = useState<Note | null>(null);
  const [removing, setRemoving] = useState<OperatorAccount | null>(null);
  const requestRef = useRef(0);

  const refresh = useCallback(async () => {
    if (!port.listOperators) return;
    const token = beginRequest(requestRef);
    try {
      const result = await port.listOperators();
      if (!isCurrentRequest(requestRef, token)) return;
      setList(result.ok ? { status: "ready", operators: result.operators } : { status: "error", message: result.message });
    } catch {
      if (!isCurrentRequest(requestRef, token)) return;
      setList({ status: "error", message: "The operator list could not be read. Reload to try again." });
    }
  }, [port]);

  useEffect(() => {
    if (available) void refresh();
  }, [available, refresh]);

  if (load.status === "loading") return <p role="status">Loading…</p>;
  if (!available) return <OperatorsUnavailable />;

  const operators = list.status === "ready" ? list.operators : [];

  return (
    <div className="operators-page">
      <header className="qb-hed page-heading">
        <p className="eyebrow">Operator console</p>
        <h1>Operators</h1>
        <i className="qb-rule" aria-hidden="true" />
        <p className="lede">
          Everyone listed here can sign in to this Worker and change everything on it. There is no public sign-up: a
          signed-in operator adds the next one. Nobody can remove their own account, and the last one always stays. A
          forgotten password is reset by the owner with the reset command; there is no email recovery.
        </p>
      </header>
      <p className={note && !note.ok ? "alert" : "hint"} role="status">
        {note?.text ?? ""}
      </p>
      <section className="operators-section" aria-labelledby="operators-list-heading">
        <h2 id="operators-list-heading">Accounts</h2>
        {list.status === "loading" ? <p role="status">Loading operators…</p> : null}
        {list.status === "error" ? (
          <div className="alert" role="alert">
            <p>{list.message}</p>
          </div>
        ) : null}
        {list.status === "ready" ? (
          <div className="fact-wrap">
            <table className="fact-table operators-table">
              <caption className="sr-only">Operator accounts</caption>
              <thead>
                <tr>
                  <th scope="col">Username</th>
                  <th scope="col">Created</th>
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {operators.map((operator) => {
                  const blocked = removeBlocked(operator, operators.length);
                  return (
                    <tr key={operator.operatorId} data-operator={operator.username}>
                      <th scope="row">
                        <code>{operator.username}</code>
                        {operator.self ? <span className="operator-self"> (you)</span> : null}
                      </th>
                      <td>{createdLabel(operator.createdAt)}</td>
                      <td className="operator-actions">
                        {blocked ? (
                          <span className="hint">{blocked}</span>
                        ) : (
                          <Button variant="outline" aria-label={`Remove ${operator.username}`} onClick={() => setRemoving(operator)}>
                            Remove
                          </Button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : null}
      </section>
      <AddOperatorForm
        onDone={async (result) => {
          setNote(result);
          await refresh();
        }}
      />
      {removing ? (
        <RemoveOperatorDialog
          operator={removing}
          onClose={() => setRemoving(null)}
          onDone={async (result) => {
            setRemoving(null);
            setNote(result);
            await refresh();
          }}
        />
      ) : null}
    </div>
  );
}

function AddOperatorForm({ onDone }: { onDone: (note: Note) => Promise<void> }) {
  const { port } = useDashboard();
  const ids = useId();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const tooShort = password.length > 0 && password.length < OPERATOR_RULES.passwordMinLength;
  const tooLong = password.length > OPERATOR_RULES.passwordMaxLength;

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !port.addOperator) return;
    const name = username.trim();
    if (!OPERATOR_RULES.usernamePattern.test(name)) {
      setProblem("A username is 2 to 64 lowercase letters, digits or underscores, starting with a letter.");
      return;
    }
    if (password.length < OPERATOR_RULES.passwordMinLength || tooLong) {
      setProblem(`The password needs ${OPERATOR_RULES.passwordMinLength} to ${OPERATOR_RULES.passwordMaxLength} characters.`);
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      const result = await port.addOperator(name, password);
      if (result.ok) {
        // The password is not kept: the field is cleared, and the page never shows it again.
        setUsername("");
        setPassword("");
        await onDone({ ok: true, text: result.message });
        return;
      }
      setProblem(result.message);
    } catch {
      setProblem("The request failed. It is not known whether the operator was added. Reload to see the operators as they are now.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="operators-section" aria-labelledby={`${ids}-heading`}>
      <h2 id={`${ids}-heading`}>Add an operator</h2>
      <p className="hint">
        The new operator signs in with this username and password. Give them the password privately; it is not shown
        again, and they can ask the owner for a reset.
      </p>
      <form className="group-form operators-form" onSubmit={(event) => void onSubmit(event)}>
        <div>
          <Label htmlFor={`${ids}-username`}>Username</Label>
          <Input
            id={`${ids}-username`}
            name="new-operator-username"
            value={username}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            maxLength={64}
            readOnly={busy}
            aria-describedby={`${ids}-username-hint`}
            onChange={(event) => setUsername(event.target.value)}
          />
          <p className="hint" id={`${ids}-username-hint`}>
            Lowercase letters, digits and underscores, starting with a letter.
          </p>
        </div>
        <div>
          <Label htmlFor={`${ids}-password`}>Password</Label>
          <Input
            id={`${ids}-password`}
            name="new-operator-password"
            type="password"
            value={password}
            autoComplete="new-password"
            readOnly={busy}
            aria-describedby={`${ids}-password-hint`}
            aria-invalid={tooShort || tooLong ? true : undefined}
            onChange={(event) => setPassword(event.target.value)}
          />
          <p className="hint" id={`${ids}-password-hint`}>
            {tooShort
              ? `${OPERATOR_RULES.passwordMinLength - password.length} more characters needed (at least ${OPERATOR_RULES.passwordMinLength}).`
              : tooLong
                ? `At most ${OPERATOR_RULES.passwordMaxLength} characters.`
                : `${OPERATOR_RULES.passwordMinLength} to ${OPERATOR_RULES.passwordMaxLength} characters.`}
          </p>
        </div>
        {problem ? (
          <p className="alert" role="alert">
            {problem}
          </p>
        ) : null}
        <div>
          <Button type="submit" aria-disabled={busy} aria-busy={busy}>
            {busy ? "Adding" : "Add operator"}
          </Button>
        </div>
      </form>
    </section>
  );
}

function RemoveOperatorDialog({
  operator,
  onClose,
  onDone,
}: {
  operator: OperatorAccount;
  onClose: () => void;
  onDone: (note: Note) => Promise<void>;
}) {
  const { port } = useDashboard();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function onRemove() {
    if (busy || !port.removeOperator) return;
    setBusy(true);
    setProblem(null);
    try {
      const result = await port.removeOperator(operator.username);
      if (result.ok || result.error === "not_found") {
        await onDone({ ok: result.ok, text: result.message });
        return;
      }
      setProblem(result.message);
    } catch {
      setProblem("The request failed. It is not known whether the operator was removed. Reload to see the operators as they are now.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => (open || busy ? undefined : onClose())}>
      <DialogContent className="group-dialog">
        <DialogTitle>Remove {operator.username}?</DialogTitle>
        <DialogDescription>
          They are signed out everywhere at once and can no longer sign in. Their trusted devices are forgotten. This
          cannot be undone; add them again to give them access back.
        </DialogDescription>
        {problem ? (
          <p className="alert" role="alert">
            {problem}
          </p>
        ) : null}
        <div className="dialog-actions">
          {/* aria-disabled, not disabled, on dialog buttons: a disabled button drops keyboard focus. */}
          <Button variant="outline" aria-disabled={busy} onClick={() => (busy ? undefined : onClose())}>
            Keep {operator.username}
          </Button>
          <Button aria-disabled={busy} aria-busy={busy} onClick={() => void onRemove()}>
            {busy ? "Removing" : `Remove ${operator.username}`}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
