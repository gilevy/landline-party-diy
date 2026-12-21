# Local setup

Development only. Do not deploy, preview, flash, or call a live provider.

Requirements: Node.js 22 and npm. Package versions are pinned in `package-lock.json`.

```sh
npm ci
npm run typecheck
npm test
```

`npm run typecheck` regenerates `worker-configuration.d.ts` from `wrangler.jsonc` and then typechecks. That file is generated and gitignored.

`npm run build` is `wrangler deploy --dry-run --outdir dist`. It packages locally. It is not a deploy and it is not proof of a live Worker. Do not drop `--dry-run`.

Worker compatibility date: `2026-11-09`. On that date Wrangler enables `nodejs_compat` by default (default-on since `2026-08-04`). This code does not import Node.js built-ins. `tsconfig.json` sets `"types": []` so application typechecking uses the generated Worker runtime types. Wrangler still prints an advisory to install `@types/node`; the typecheck script passes without that package.

`CONFIG_DB` uses database id `00000000-0000-0000-0000-000000000000`. That id is a local placeholder. No Cloudflare database was created. `backend/migrations/0001_proposed_config.sql` is a proposed schema. Bootstrap request handling does not query it.

## Secrets, out of band

There is no open registration, no default operator password, and no browser endpoint that accepts an API key.

The Worker secret name for a future Gemini credential is `GEMINI_API_KEY`. Put it in a gitignored `.dev.vars` file only when a later slice needs a local value. This milestone does not read that value into a response and does not open a provider socket. Do not pass the secret on a command line or put it in a URL.

`GEMINI_LIVE_MODEL` is the non-secret allowlist setting `gemini-3.8-live`. A caller cannot replace it.

`EMERGENCY_MODE=event_no911` is the only explicit isolated switch for an event deployment that does not claim public emergency calling. It is unset in this draft. Unset does not mean emergency-ready. Readiness stays `ready: false` with blocker `ata_and_pstn_emergency_provisioning_unproven`.

Operator sessions, when a later slice wires them, use the cookie attributes in `OPERATOR_SESSION_COOKIE`: `HttpOnly`, `Secure`, `SameSite=Strict`, name `__Host-yy_session`. This milestone has no login route.

## Observability

Workers logs and traces are enabled with query-string redaction. Invocation logs are off. Log and trace persistence is off so this draft does not write the Cloudflare observability product. Application logs go through `contentFreeEvent` and `redact`. Do not log audio, prompts, transcripts, or tokens.
