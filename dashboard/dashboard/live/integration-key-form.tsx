import { useId, useState, type FormEvent } from "react";
import { fieldValueValid, normalizeFieldValue, type IntegrationField } from "../../shared/contracts/integrations";
import type { IntegrationKeyFormProps } from "@/components/integrations-page";
import { useDashboard } from "@/load-context";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/** Where each available integration's details come from. Shown above the fields; the links are the providers' own pages. */
const SETUP_HELP: Record<string, { text: string; href: string; linkText: string }> = {
  gemini: {
    text: "Create a Gemini API key in Google AI Studio, then paste it here. With a Gemini key saved, a recorded AI call is also sent to Google after the call for a better transcript, whichever AI provider took the call.",
    href: "https://aistudio.google.com/app/apikey",
    linkText: "Open Google AI Studio",
  },
  webhook: {
    text: "Paste the address the other service gives you. For IFTTT, add the Webhooks service; its Documentation page shows the address, with your event name in it.",
    href: "https://ifttt.com/maker_webhooks",
    linkText: "Open IFTTT Webhooks",
  },
  sip: {
    text: "A Worker cannot carry SIP call audio, so a SIP line needs a small gateway you run that speaks this kit's gateway protocol. Your SIP details are kept on the Worker and handed only to that gateway.",
    href: "https://github.com/gilevy/landline-party-diy/blob/main/docs/sip-gateway-protocol.md",
    linkText: "Read the gateway protocol",
  },
  twilio: {
    text: "The Account SID and auth token are on the Twilio Console's front page. The number must be one you bought in Twilio.",
    href: "https://console.twilio.com/",
    linkText: "Open the Twilio Console",
  },
};

/**
 * The set-up form. Secret fields are password-type and write-only: they are sent once to the Worker, which encrypts and
 * checks them, and this form clears them whatever the result. Other fields are settings and are filled in from what
 * was saved, so changing the phone number means retyping only the secrets. It lives in `live/` because it has
 * password-type fields, which the client-only production bundle must not contain.
 */
export function IntegrationKeyForm({ integration, replacing, saveTo, settings, onCancel, onSaved }: IntegrationKeyFormProps) {
  const { port } = useDashboard();
  const ids = useId();
  const fields = integration.fields ?? [];
  const initial = () => Object.fromEntries(fields.map((field) => [field.id, field.secret ? "" : (settings?.[field.id] ?? field.options?.[0] ?? "")]));
  const [values, setValues] = useState<Record<string, string>>(initial);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const help = SETUP_HELP[integration.id];
  const single = fields.length === 1;
  const nameFieldId = fields[0]?.id ?? "";

  function clearSecrets() {
    setValues((current) => {
      const next = { ...current };
      for (const field of fields) if (field.secret) next[field.id] = "";
      return next;
    });
  }

  function badField(): IntegrationField | null {
    for (const field of fields) if (!fieldValueValid(field, normalizeFieldValue(field, values[field.id] ?? ""))) return field;
    return null;
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !port.saveIntegration || (saveTo === null && !port.addIntegrationInstance)) return;
    const bad = badField();
    if (bad) {
      setProblem(single ? "That does not look like a whole key. Paste it again, with no spaces." : `${bad.label}: ${bad.hint}`);
      return;
    }
    const sent = Object.fromEntries(fields.map((field) => [field.id, normalizeFieldValue(field, values[field.id] ?? "")]));
    setBusy(true);
    setProblem(null);
    try {
      const result =
        saveTo === null && port.addIntegrationInstance
          ? await port.addIntegrationInstance(integration.id, sent)
          : await port.saveIntegration(saveTo ?? integration.id, sent);
      clearSecrets();
      if (result.ok) onSaved(result.integration, result.message);
      else setProblem(result.message);
    } catch {
      clearSecrets();
      setProblem("The request failed. It is not known whether anything was saved. Reload to see the integration as it is now.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="integration-key-form" onSubmit={(event) => void onSubmit(event)} aria-labelledby={`${ids}-title`}>
      <p id={`${ids}-title`} className="integration-key-title">
        {replacing
          ? single
            ? `Replace the ${integration.name} key`
            : `Change the ${settings?.[nameFieldId] && integration.multiple ? settings[nameFieldId] : integration.name} details`
          : saveTo === null && integration.multiple
            ? `Add a ${integration.name}`
            : `Set up ${integration.name}`}
      </p>
      {help && !single ? (
        <p className="hint">
          {help.text}{" "}
          <a className="integration-link" href={help.href} target="_blank" rel="noreferrer noopener">
            {help.linkText}
          </a>
          .
        </p>
      ) : null}
      {fields.map((field) => (
        <div key={field.id}>
          <Label htmlFor={`${ids}-${field.id}`}>{field.label}</Label>
          {field.options ? (
            <select
              id={`${ids}-${field.id}`}
              name={`${integration.id}-${field.id}`}
              className="field-control"
              value={values[field.id] ?? ""}
              disabled={busy}
              aria-describedby={`${ids}-${field.id}-hint`}
              onChange={(event) => {
                if (!busy)
                  setValues((current) => ({
                    ...current,
                    [field.id]: event.target.value,
                  }));
              }}
            >
              {field.options.map((option) => (
                <option key={option} value={option}>
                  {option.toUpperCase()}
                </option>
              ))}
            </select>
          ) : (
            <Input
              id={`${ids}-${field.id}`}
              name={`${integration.id}-${field.id}`}
              type={field.secret ? "password" : field.normalize === "phone" ? "tel" : "text"}
              value={values[field.id] ?? ""}
              placeholder={field.placeholder}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              maxLength={512}
              readOnly={busy}
              aria-describedby={`${ids}-${field.id}-hint`}
              onChange={(event) =>
                setValues((current) => ({
                  ...current,
                  [field.id]: event.target.value,
                }))
              }
            />
          )}
          <p className="hint" id={`${ids}-${field.id}-hint`}>
            {single && help ? (
              <>
                {help.text}{" "}
                <a className="integration-link" href={help.href} target="_blank" rel="noreferrer noopener">
                  {help.linkText}
                </a>
                .{" "}
              </>
            ) : !single ? (
              <>{field.hint} </>
            ) : null}
            {field.secret
              ? single
                ? "The key is stored encrypted on your Worker and is never shown again."
                : "Stored encrypted on your Worker and never shown again."
              : null}
          </p>
        </div>
      ))}
      {problem ? (
        <p className="alert" role="alert">
          {problem}
        </p>
      ) : null}
      <div className="integration-actions">
        <Button type="submit" className="yy-primary" aria-disabled={busy} aria-busy={busy}>
          {busy ? "Saving and checking…" : "Save and check"}
        </Button>
        <Button variant="outline" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
