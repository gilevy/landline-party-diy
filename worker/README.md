# LandlineParty DIY Worker

The self-hosted backend for LandlineParty DIY: a Cloudflare Worker that phones (kits) connect to, plus the operator API the dashboard uses. Contract **v0.2 revision 7** is a draft and may still change. `wrangler.jsonc` is for local development only; `wrangler.test.jsonc` is the deployable config (see `docs/SETUP.md`). Nothing in this repository deploys anything on its own.

## Layout

| Path | Owner |
| --- | --- |
| `shared/contracts/index.ts` | Server. Import this instead of inventing a second contract |
| `backend/` | Server. Worker and Gemini Live adapter. The adapter is not live-verified |
| `docs/CONTRACT-v0.2.md` | Server. Proposed contract. v0.1 is historical and was not rewritten |
| `dashboard/` | Frontend. Reserved. No UI and no build command |
| `firmware/` on this branch | Builder. Reserved here. Host context commits `737f448`, `b6e8143`, and `0bbcdef` are not merged. No ESP-IDF build |

## Commands

```sh
npm ci
npm run typecheck
npm test
```

`npm run typecheck` regenerates gitignored Worker types, then typechecks.

`npm test` runs `vitest run --maxWorkers=4 --testTimeout=60000`, then `npm run test:scripts` (the Node tests for the scripts) as `posttest`. A filter, as in `npm test -- group`, reaches vitest only; the script tests still run in full.

Operator accounts: the first is created once with `scripts/setup-operator.mjs` and the bootstrap secret. A signed-in
operator lists, adds, and removes the others from the dashboard's Operators page or with
`scripts/manage-operators.mjs list | add | remove <username>` (see "Operator accounts" in `docs/SETUP.md`). No
operator can remove itself, and the last one always stays.

Lockout recovery, for the owner of this Worker only:

```sh
read -rs OPERATOR_BOOTSTRAP_TOKEN && export OPERATOR_BOOTSTRAP_TOKEN   # paste the token; it is not echoed or kept in history
OPERATOR_ORIGIN=https://the-worker OPERATOR_RESET_URL=https://the-worker/v0/setup/operator-reset node scripts/reset-operator.mjs operator_name
```

Name the operator once the Worker has more than one; it refuses an unnamed reset then. Only that operator is signed
out. The process prints one new password and does not print the bootstrap token. It requires `https:` (plain `http:` only for loopback) and never follows a redirect. There is no email recovery.

`npm run build` is a local `wrangler deploy --dry-run`. It is not a deployment.

`npm run export:recordings` copies saved call recordings out of the test Worker's bucket. It does not deploy. See `docs/EXPORT-RECORDINGS.md`.

`npm run build:dashboard` runs the dashboard `build:live` target. Ring group and Cancel ring are off, the same as a public DIY build, and Calls, the call log, recordings, and transcript.json stay in. `npm run build:dashboard:test` runs the dashboard `build:test` target, so the private test Worker's dashboard has Ring on as well as Calls. There is no deploy script; the yada-diy-test deploy is `npm run build:dashboard:test` and then `npx wrangler deploy -c wrangler.test.jsonc --keep-vars`. `npm run predeploy:check` and `npm run preview:deploy` prepare and locally preview that Worker, which serves the dashboard itself. Public DIY dashboard builds stay `npm run build` in `dashboard/dashboard`: Ring off, Calls in. `scripts/setup-operator.mjs` and `scripts/kit-credential.mjs` are the owner's first-run commands against a deployed Worker. None of them deploys. See "Deploying the private test Worker" in `docs/SETUP.md`.

`npm run dev` runs the Worker on this machine (`wrangler dev --local`, http://127.0.0.1:8787) and `npm run dev:operator` creates the local operator. See "Running the Worker on this machine" in `docs/SETUP.md`.

Provider: Gemini Live allowlist id `gemini-3.8-live`, connected with the owner's `GEMINI_API_KEY` in a request header. What was checked against Google's documentation is in `docs/GEMINI-LIVE.md`. OpenAI and xAI are also supported (`docs/REALTIME-VOICES.md`). Seeded kit: Desk Handset (`kit_desk_handset`) assigned to `flow_agent_first_desk` revision 1, entry `agent_entry`. `GET /v0/readiness?kitId=<id>` reports any kit. Readiness does not claim emergency, hardware, or live audio. This phone can't call 911 or any emergency number. Routes are in `docs/CONTRACT-v0.2.md`.

See `docs/SETUP.md` and the contract in `docs/CONTRACT-v0.2.md`.
