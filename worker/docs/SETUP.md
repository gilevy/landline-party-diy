# Local setup and deploying your own Worker

Development is local. Nothing in this repository deploys by itself.

Requirements: Node.js 22.22.2 or newer (or 24.15+) and npm. Package versions are pinned in `package-lock.json`. The deploy steps below also build the dashboard, so install it too.

```sh
npm ci
(cd ../dashboard/dashboard && npm ci)
npm run typecheck
npm test
```

`npm test` is `vitest run --maxWorkers=4 --testTimeout=60000`, followed by `npm run test:scripts` (the Node tests for the scripts) as `posttest`. Both are the gate; do not substitute a serial run. A filter, as in `npm test -- group`, reaches vitest only; the script tests still run in full.

`npm run typecheck` regenerates `worker-configuration.d.ts` from `wrangler.jsonc` and then typechecks. That file is generated and gitignored.

`npm run build` is `wrangler deploy --dry-run --outdir dist`. It packages locally against `wrangler.jsonc`. It is not a deploy and it is not proof of a live Worker. Do not drop `--dry-run`.

Worker compatibility date: `2026-11-09`. On that date Wrangler enables `nodejs_compat` by default (default-on since `2026-08-04`). This code does not import Node.js built-ins. `tsconfig.json` sets `"types": []` so application typechecking uses the generated Worker runtime types. Wrangler still prints an advisory to install `@types/node`; the typecheck script passes without that package.

## Two wrangler configs

| File | Purpose | Name | Reachable at |
| --- | --- | --- | --- |
| `wrangler.jsonc` | Local development, tests, and the dry-run build. Not deployable. | `yada-yada-diy` | nothing: `workers_dev: false`, no routes |
| `wrangler.test.jsonc` | The separate private **test** Worker. | `yada-diy-test` | its `workers.dev` URL only: `workers_dev: true`, no routes on any hosted domain |

`wrangler.jsonc` keeps the local placeholder D1 id `00000000-0000-0000-0000-000000000000`. That id is not a Cloudflare resource.

`wrangler.test.jsonc` has its own D1 binding (`CONFIG_DB` → `yada-diy-test-config`, id `REPLACE_WITH_TEST_D1_DATABASE_ID`). It has three R2 bindings: the synthesized-speech cache `TTS_CACHE` → test-only bucket `yada-diy-test-tts` (R7), recorded calls `CALL_CAPTURE` → test-only bucket `yada-diy-test-calls`, and firmware builds for OTA updates `FIRMWARE` → test-only bucket `yada-diy-test-firmware` (Nov 28 2026). Both configs bind Workers AI as `AI` (the owner's own account) for typed Play/Gather speech. `OPERATOR_ORIGIN` is the placeholder `https://yada-diy-test.<subdomain>.workers.dev`; until `<subdomain>` is replaced with the account's workers.dev subdomain, every operator mutation is refused (fail closed). `test/deploy-config.spec.ts` checks that the test config has a distinct name, `workers_dev: true`, no routes, and its own placeholder D1.

A bulk copy of saved recordings is `npm run export:recordings`. It reads this test config and the `CALL_CAPTURE` bucket. Put the real D1 id in `database_id` (the step below), or pass `--database-id` together with `--allow-config`. The steps, and the note that the script's SELECT check does not limit the Cloudflare token, are in [EXPORT-RECORDINGS.md](EXPORT-RECORDINGS.md).

## Deploying your own Worker

Deploy `wrangler.test.jsonc`, never `wrangler.jsonc` (that one is for local development only).

`test/deploy-config.spec.ts` checks the placeholders in the checked-in `wrangler.test.jsonc`, so once you fill in your own values `npm test` reports those checks as failing. Keep your filled-in copy out of commits and pull requests (for example, from the repository root, `git update-index --skip-worktree worker/wrangler.test.jsonc`), or run the tests on a clean checkout.

The test Worker serves the operator dashboard itself (`assets` in `wrangler.test.jsonc`), so the dashboard, the API, and `OPERATOR_ORIGIN` are one origin: the Worker's `workers.dev` URL. `npm run build:dashboard` runs the dashboard's `build:live` and writes `../dashboard/dashboard/dist-live` with Ring group and Cancel ring off. Calls, the call log, recordings, and transcript.json stay in, which is the public default. `npm run build:dashboard:test` runs the dashboard's `build:test` into that same directory. That is the build the yada-diy-test deploy uses: it turns Ring on as well (`VITE_DIY_EVENT_FEATURES=1` from the checked-in `.env.diy-test`) so Ring can be tried. A public DIY dashboard is `npm run build` in `dashboard/dashboard`, which leaves Ring off and keeps Calls. There is no deploy script in this package. `/v0/*` and `/mcp` always run the Worker; every other path is a dashboard route. `npm run predeploy:check` reads the config and the build and lists what is still a placeholder; it does not contact Cloudflare and is not an authorization. `npm run preview:deploy` runs this same config locally on `http://localhost:8788` to check the deployed shape before deploying.

1. Create the test database and put its id in `wrangler.test.jsonc` (`REPLACE_WITH_TEST_D1_DATABASE_ID`):
   `npx wrangler d1 create yada-diy-test-config`
2. Replace `<subdomain>` in `OPERATOR_ORIGIN` with the account's workers.dev subdomain.
3. Apply every pending migration (`backend/migrations/`, currently `0001`–`0025`; there is no `0024` yet) to that database:
   `npx wrangler d1 migrations apply yada-diy-test-config --remote -c wrangler.test.jsonc`
   Do this before each deploy, never after. The Worker reads the columns `0008` adds (a group's ring time and
   version), so a Worker deployed ahead of that migration fails every dashboard read until it is applied. Without
   `0009` the dashboard still loads but shows no recording switch, and changing it is refused as
   `capture_unavailable`. `0010` turns AI calls off on every kit not marked adult. Deployed without it, this Worker would let
   such a kit whose switch was left on (rare: the old Worker ignored it there) make AI calls with no provider-terms
   tick. Kits marked adult keep their switch. Without `0011` (the recordings table) no call is recorded and the dashboard says so.
   `0008` renames groups whose names match ignoring case (" (2)", " (3)", ...) so it can make names unique; the
   read-only query at the top of that file lists them first.
   `0018` stores the firmware version each kit reports; without it the phone list shows no firmware line. `0019`
   adds firmware builds; without it the dashboard has no Firmware page and shows no "Update available". `0020`
   stores each phone's latest report on an update and the download grants; without it no update is offered
   (`not_migrated`).
4. Create the test-only speech cache bucket: `npx wrangler r2 bucket create yada-diy-test-tts`
   Create the test-only bucket for recorded calls: `npx wrangler r2 bucket create yada-diy-test-calls`. Leave it
   private: no public access and no custom domain. A deploy fails if a bound bucket does not exist. Calls are
   recorded only for a phone whose recording switch is on.
   Create the test-only bucket for firmware builds: `npx wrangler r2 bucket create yada-diy-test-firmware`. Leave it
   private too. Without it bound, the Firmware page lists builds but cannot upload (`not_configured`).
   `FIRMWARE_SIGNING_KEY` under `vars` in `wrangler.test.jsonc` already holds the maintainer's public signing key, so official
   builds verify. An owner who signs their own builds replaces it with theirs (`espsecure.py extract_public_key
   --version 2 --keyfile yada-firmware-signing.pem yada-firmware-signing.pub.pem`, the whole PEM text); kits running a
   build the maintainer signed refuse such updates until flashed once over USB with the owner's build (firmware/docs/OTA.md). It is
   a public key, not a secret. While it is empty every upload and update is refused
   (`signing_key_not_configured`). Never put the private key there.
5. Set the required secret out of band (interactive prompt, never a command-line argument):
   `npx wrangler secret put OPERATOR_BOOTSTRAP_TOKEN -c wrangler.test.jsonc`
   For AI agent calls, also set your Gemini API key the same way:
   `npx wrangler secret put GEMINI_API_KEY -c wrangler.test.jsonc`
   The Worker sends it only to Google, in a request header, when it opens the agent session for a call. With no Gemini secret at all, readiness
   and kit reads return 200 with `publicAi.configured: false`, opted-in calls are refused `not_configured`, and Gemini
   is never contacted. Leave `GEMINI_EPHEMERAL_TOKEN` unset.
6. Build the flag-on dashboard for this test Worker and check the files: `npm run build:dashboard:test && npm run predeploy:check`
7. Deploy the test Worker only:
   `npx wrangler deploy -c wrangler.test.jsonc --keep-vars`
8. Create the first operator, once (prints the username and one generated password). This bootstrap works only while
   the Worker has no operator; after that it answers 401. More operators are added while signed in (see "Operator
   accounts" below):
   `WORKER_URL=https://yada-diy-test.YOUR-SUBDOMAIN.workers.dev OPERATOR_BOOTSTRAP_TOKEN=... node scripts/setup-operator.mjs operator_name`
9. Open the Worker URL and sign in. To connect a kit, mint its device credential into a 0600 file (never printed):
   `WORKER_URL=... OPERATOR_USERNAME=... OPERATOR_PASSWORD=... node scripts/kit-credential.mjs kit_desk_handset`
   The file's `setupCode` is the host, generation and token as one value. Paste it into the "Setup code" box on the
   kit's hotspot page. It holds the kit token, so treat it as you would the token.
   The host kit link can smoke-test the device socket with it:
   `make -C ../firmware tools && node ../firmware/tools/kit_link.mjs --remote --credential .kit-credential.kit_desk_handset.json`
10. To add another phone, use the dashboard's Phones page: "+ Add a phone" asks for a name, a group and what happens
    when someone picks up, and then offers the new phone's setup code. Groups are added with "+ New group". Neither
    needs a D1 change.

Known limits after a deploy:

- **Kits.** The ESP-IDF firmware in `firmware/esp/` builds and has run on prototype boards, but it is early and not cleared for general flashing. The host kit link (`firmware/tools/kit_link.mjs`) can stand in for a kit.
- **AI calls** use the provider key you add (Gemini, OpenAI or xAI). Provider behaviour changes over time; see `docs/GEMINI-LIVE.md` and `docs/REALTIME-VOICES.md` for what was checked and when.
- **No operator hangup route**, and typed speech is not spoken during a call.
- **Recording** happens only with an R2 bucket bound as `CALL_CAPTURE`, migration `0011` applied, and the phone's recording switch on when the call starts. One mono 16 kHz μ-law WAV per call, deleted after 30 days by the daily cron or sooner from the dashboard. A recorded AI call also stores `transcript.json` beside the WAV.
- The dashboard polls `GET /v0/dashboard` every 10 seconds while its tab is visible, which reads every kit's Durable Object.

Required secret names:

Twilio is set up the same way, with three fields: Account SID, auth token and the Twilio phone number. The auth token is encrypted; the SID and number are kept as settings (migration 0014) and bound to the token as AES-GCM associated data, so the token decrypts only beside the settings it was saved with. The check is two read-only requests to `api.twilio.com` with Basic auth (`GET Accounts/{sid}.json`, then `IncomingPhoneNumbers.json?PhoneNumber=…`); it sends nothing to any phone and costs nothing.

Send a text steps run (migrations 0015 and 0016). The number a text goes to is set in the step itself, in E.164 (`"to": "+15551234567"`); a behavior that texts an emergency number, built-in or from `EMERGENCY_EXTRA_NUMBERS`, is refused when it is saved, and a call on such a behavior is refused like an emergency Dial target. The step runner (`backend/src/flow-runner.ts`) follows text steps from a behavior's entry to its Talk to AI step: those texts go out once the call is connected, before the AI speaks, and the texts after Talk to AI go out when the call ends, from the revision the call was pinned to. A call refused before it connects, or one where the AI never connects, sends nothing before or after. A text step reached twice in one walk is a loop, and a loop sends nothing. A send with no clear answer from Twilio keeps its place in the hourly count. Each text is one `POST Accounts/{sid}/Messages.json` from the saved Twilio number; the number is checked against the emergency list again at send time, and the whole Worker sends at most 30 texts an hour. Each try is logged in `text_send_log` and as the audit event `step_text_sent` or `step_text_not_sent`, without the message or the number. A behavior with no Talk to AI is run by the Worker alone (see Spoken messages below). Call a number does not run yet.

Spoken messages (Say a message with typed words; edited on the phone's Flow tab): the Worker speaks the words itself, with `@cf/deepgram/aura-1` on the owner's own Workers AI (binding `AI`), cached in the owner's R2 bucket (binding `TTS_CACHE`). The words are made into audio before the call is bound, so a call whose words cannot be spoken is refused (`not_configured` without those bindings) rather than answered silently. The step runner walks from the entry through Send a text and Say a message steps. If it reaches Talk to AI, the words are spoken first and the AI opens once the phone has played them, with the same opt-in and Gemini checks as before. If it reaches Hang up or the end with no Talk to AI, the Worker runs the whole call: its texts go out as it connects, the words are spoken, and the Worker hangs up with no error. That call needs no AI switch and no Gemini key, is logged as a phone call named after the behavior, and is not recorded; the caller's audio is dropped while the Worker speaks. A behavior that reaches a recorded message or any other step the Worker does not run is still refused as unsupported. The kit needs no new firmware: to it the Worker's speech is the far end of an ordinary call. On the Flow tab, choosing Hang up keeps the behavior's Talk to AI step and its instructions, unused, so it can be switched back on. An alarm can use such a behavior (alarm, spoken message, hang up).

Questions and webhooks (Ask a question and Send to a webhook; edited on the phone's Flow tab): an Ask a question step (`gather`) speaks its `promptText` like a Say a message step, then the Worker listens to the caller's audio it already receives. A keypad answer (`"input": "dtmf"`) is found on the Worker with a Goertzel filter on the eight key tones, so no firmware or contract change is needed; it ends at `maxDigits` keys, when # is pressed, or at `timeoutMs`. A spoken answer (`"input": "speech"`, at most 60 seconds) ends when the caller stops talking and is transcribed with `@cf/openai/whisper-large-v3-turbo` on the same Workers AI binding. The answer is kept in memory for the call only: never stored, logged or recorded. The flow then walks on: a Branch on `gather_result` follows the last answer, and a Send to a webhook step (`{"type": "webhook", "address": "https://…"}`) POSTs a JSON `flow.step` event with the call's answers (`answer`, `answers`, and `value1` to `value3` for IFTTT's Webhooks service). The address is set in the step, follows the Webhook integration's address rules (https, a public host name, no IP addresses or local names) when the flow is saved and again before each request, and is signed with the Webhook integration's signing secret when one is saved. Redirects are not followed; each step sends once per call, at most 60 an hour per Worker isolate, and only the outcome is logged (`step_webhook_sent` or `step_webhook_not_sent`). Webhook steps also run beside Talk to AI, like texts. A call that starts with a question is run by the Worker until the answer; if the flow then reaches Talk to AI, the AI opens only when the phone's AI switch is on and Gemini is set up, and otherwise the call says its words and hangs up. Not yet checked on a real phone: whether the kit's echo canceller, talk-over gate and background noise filter pass key tones cleanly, and where a real voice sits against the speech detector's level (`VOICE_RMS` in `backend/src/speech/answer.ts`).

A webhook (Integrations, "Webhook or IFTTT") is an https address and an optional signing secret, both encrypted; only the address's host name is shown back. The address must pass `backend/src/integrations/endpoint.ts`: https only, a public host name (no IP address or local name), no user name or password, port 443 or 1024 and up, and not this Worker's own host. It is checked with one POST of `{"event":"integration.test"}`. After every call, `recordCallLog` sends one `call.ended` event (phone id and name, direction, kind, outcome, times; never audio, transcript or a number). Words in the phone's name with three or more digits, or an `@`, are left out, and emergency calls are never reported. Delivery is best effort: a call the Worker closes later (after a restart, or by the daily sweep) sends no event, and a receiver should treat `callId` as the key if it ever sees one twice. One attempt, no redirects followed, 5 second timeout; a failure is counted as the content-free audit event `webhook_delivery_failed`. With a signing secret, each request carries `X-Yada-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`.

A SIP line (Integrations, Advanced) is a line name, a gateway address and token, the SIP server, port, transport, user name, password and an optional caller ID. The gateway token and SIP password are encrypted; the rest are settings bound to them. The gateway address and SIP server must pass the same address rules as a webhook. The check opens one WebSocket to the gateway and exchanges `hello` and `status` as in `docs/sip-gateway-protocol.md`; the SIP password goes only to that gateway. Up to five SIP lines can be set up, each with its own name, gateway and account: the first is stored as `sip`, each one added after it as `sip_<8 hex>` (`POST /v0/integrations/sip/add`; `GET /v0/integrations` lists them under `instances.sip`), and each is checked, changed and removed on its own. No calls run over a SIP line yet; when they do, the call step will name the line it uses.

Alarms (migration 0017; each phone's Alarms tab): an alarm rings one phone at a time in the household time zone (`POST /v0/household/time-zone`, an IANA name; UTC until one is set) on chosen weekdays, or once. Picking up runs the behavior chosen for that alarm, or the phone's own; the phone's assignment does not change. A second cron, `* * * * *`, runs `fireDueAlarms`: each due alarm is claimed by moving its next time on in the same statement that checks it, then offered as an ordinary one-minute ring to that phone only. A phone in a call or offline is not rung, and an alarm more than 10 minutes overdue (the Worker was not running) is marked missed, not rung late. The kit is sent only `ring`. Talk to AI is told the local date and time at the start of every call, including test calls, and the alarm's name when an alarm rang. Routes: `GET`/`POST /v0/alarms`, `POST /v0/alarms/:id`, `POST /v0/alarms/:id/delete`; at most 40 alarms.

Personal agents (migrations 0022, 0023 and 0025): your own assistant can leave a message on a phone, or ring one to ask a question or hold a short conversation, over MCP at `/mcp`. A keypad menu on the phone can take a message for one, or bring one into the call. Every phone is closed to agents until you open it. See [AGENT-MCP.md](AGENT-MCP.md).

- `OPERATOR_BOOTSTRAP_TOKEN` — at least 32 bytes of randomness (for example 32 random bytes, hex-encoded). Setup and reset refuse to run with a shorter value (`503 not_configured`).
- `GEMINI_API_KEY` — **optional**, needed for AI agent calls. Sent only as the `x-goog-api-key` header of the Live connection, never in a URL, never to a kit or a browser.
- `GEMINI_EPHEMERAL_TOKEN` — **optional, for tests and one-off checks only** (not in `secrets.required` since R7). An already-minted token. When it is set the Worker uses it in place of the API key, so calls fail once Google stops accepting it (about a minute after it was issued). Unset it for normal use. This Worker does not mint tokens.

Optional var: `EMERGENCY_EXTRA_NUMBERS` — owner-added emergency numbers (comma or semicolon separated) that flows may never Dial, in addition to the built-in list (911, 112, 999, 000, …). It can only add; built-ins cannot be removed.

Any kit can opt in to AI, whatever its audience, and its audio then goes to the AI provider its Talk to AI step uses (Gemini, OpenAI or xAI), on your account. If recording is on and a Gemini key is set, a recorded AI call also goes to Google after the call for a better transcript, whichever provider took it. Switching on asks you to confirm you have checked your AI provider's terms for the people who use that phone; that check is yours to make, since this is your own Worker and your own provider account. Nothing is recorded for any kit unless the Worker has the `CALL_CAPTURE` bucket and migration 0011 and that phone's recording switch is on; speech is never logged. The owner may switch recording on for any phone, a kid's phone included.

## Secrets, out of band

There is no open registration and no default operator password.

An API key can also be entered on the dashboard's Integrations page (`backend/src/http/integrations.ts`). It is write-only: a signed-in operator sends it once, the Worker stores it AES-GCM encrypted in `integration_credential` (migration 0013) and checks it with one `GET models/{model}` request to Google, and only "Key saved" with a date is ever shown back. A saved Gemini key takes over from `GEMINI_API_KEY`; removing it puts the server secret back in use. The encryption key is derived with HKDF from `INTEGRATION_ENCRYPTION_KEY` when set (at least 32 bytes), else from `OPERATOR_BOOTSTRAP_TOKEN`. If that secret changes, saved keys show "Save the key again" and are not used.

- `OPERATOR_BOOTSTRAP_TOKEN` — header `X-YY-Bootstrap` for the one-time first-operator setup, and for the owner reset command.
- `GEMINI_API_KEY` — opens the Gemini Live session for each call. Readiness reports only whether a Gemini secret is present; `configured` is not proof the key works and is not consent.
  On a recorded AI call it is also used after the call, whichever provider took the call, to transcribe the saved recording again in the step's language (`backend/src/post-call-transcript.ts`). The ephemeral token below is never used for that.
- `GEMINI_EPHEMERAL_TOKEN` — used in place of the API key when set. Its expiry is not checked here.
- `INTEGRATION_ENCRYPTION_KEY` — optional, at least 32 bytes. Encrypts keys saved from the Integrations page. Without it the bootstrap token is used, under its own HKDF label.

For local development put values in a gitignored `.dev.vars` file. Do not pass them on a command line.

`GEMINI_LIVE_MODEL` is the non-secret allowlist setting `gemini-3.8-live`. A caller cannot replace it.

`GEMINI_TRANSCRIBE_MODEL` is the non-secret model for the post-call transcript, `gemini-3.5-flash-lite` in both wrangler configs. Anything that is not a plain `gemini-` id falls back to that default.

`GEMINI_LIVE_VOICE` is the AI's voice on real calls whose Talk to AI step has no voice of its own (the step's Voice select in the dashboard): one of Google's 30 prebuilt voices, by exact name (`shared/contracts/gemini-voices.ts`), such as `Gacrux`. It is empty in both wrangler configs, which keeps Google's default voice; a name not on the list does too. Try it in the step editor plays the voice the step's Voice select shows, so voices can be auditioned before saving.

`EMERGENCY_MODE=event_no911` is the only explicit isolated switch for an event deployment that does not claim public emergency calling. It is unset in this draft. Unset does not mean emergency-ready. Readiness stays `ready: false` with blocker `ata_and_pstn_emergency_provisioning_unproven`. This phone can't call 911 or any emergency number.

## Operator accounts

A Worker can have more than one operator account. Each signs in with its own username and password and has its own
sessions and trusted devices; signing out, being reset, or being removed affects only that account. Every operator
can do everything on the Worker, including managing the other accounts: any operator can remove any other, the
bootstrap owner included; only self-delete and removing the last operator are refused. If an account you do not trust
removes others, reset it with `scripts/reset-operator.mjs <username>` and the bootstrap secret, sign in as it, and
clean up. Kit credentials are not tied to an operator, so removing one does not rotate the kit credentials it minted. There is still no open registration
(`AUTH_BOUNDARY.openRegistration` is `false`), no default password, and no email recovery.

- **First operator:** the one-shot bootstrap above (`POST /v0/setup/operator` with `X-YY-Bootstrap`, via
  `scripts/setup-operator.mjs`). It creates an operator only while there is none, and answers 401 once any exists.
- **Adding:** a signed-in operator adds another with `POST /v0/operators` `{ "username", "password" }` (session cookie
  plus the Origin and `X-YY-Request: 1` checks of every mutation). The rules are the setup rules: a username matching
  `^[a-z][a-z0-9_]{1,63}$` and a password of 12 to 128 characters, nothing else. A taken username is
  `409 username_taken` and the existing account is not changed. Adds are throttled (8 per 10 minutes per signed-in
  operator) and capped at `OPERATOR_ACCOUNTS.maxOperators` (20) accounts (`409 operator_limit`).
- **Listing:** `GET /v0/operators` (session required) returns `operatorId`, `username`, `createdAt`, and `self` for
  each account, oldest first. No hash, salt, or token is ever returned.
- **Removing:** `POST /v0/operators/:username/delete` (session plus Origin/CSRF). You cannot remove the account you are
  signed in with (`409 cannot_delete_self`): another operator has to. The last operator can never be removed
  (`409 last_operator`); the guard is in the delete statement itself, so removals at the same moment cannot leave the
  Worker with none. A removed operator's sessions are revoked and its trusted devices deleted in the same transaction,
  so a leftover cookie stops working at once. An unknown username is `404 not_found`.

From the dashboard, use the Operators page (in the header next to Phones). From a shell, `scripts/manage-operators.mjs`
signs in as an existing operator, does one thing, and signs out:

```sh
WORKER_URL=https://yada-diy-test.YOUR-SUBDOMAIN.workers.dev OPERATOR_USERNAME=operator OPERATOR_PASSWORD=... \
  node scripts/manage-operators.mjs list
WORKER_URL=... OPERATOR_USERNAME=... OPERATOR_PASSWORD=... NEW_OPERATOR_USERNAME=second_op NEW_OPERATOR_PASSWORD=... \
  node scripts/manage-operators.mjs add
WORKER_URL=... OPERATOR_USERNAME=... OPERATOR_PASSWORD=... node scripts/manage-operators.mjs remove operator_name
```

Passwords come only from the environment, and the script never prints one (the new operator's password is the one
you chose). It refuses a self-removal before sending anything. Like the other scripts it requires `https:` (plain
`http:` only for loopback) and never follows a redirect.

## Operator login and lockout recovery

Operator login is `POST /v0/session` with `{ "username", "password" }`, one account per sign-in. The session cookie is
`__Host-yy_session` (HttpOnly, Secure, SameSite Strict, 12 hours). A successful login also sets `__Host-yy_trusted`
(same flags, 30 days), bound to that operator. Sign-in checks only the stored hash, so the 12-character rule for new
passwords never locks out an account whose password was set earlier.

Login throttling (see `LOGIN_BACKOFF` in `shared/contracts/auth.ts`):

- Per (username, address) and per address: 8 attempts per 10 minutes, then 429.
- Per username: no hard refusal. Eight failures are free; each later failure blocks unverified attempts for 1 s, 2 s, 4 s, … capped at **60 s**, with `Retry-After`. The counter decays after 10 minutes without a failure, and a successful login clears it.
- A request that presents a valid `__Host-yy_trusted` cookie for that username skips the per-username backoff (never the per-address throttles or the password check). Distributed guessing therefore cannot lock the owner out of a browser that has logged in before. On a new device the worst case is the bounded 60 s wait per attempt window.

Lockout recovery is the reset command against the owner's own Worker, with the
bootstrap secret. There is no email recovery. An operator who is still signed in can also remove a locked-out
account and add it again; the reset command is for when nobody can sign in, or to keep the account as it is.

```sh
OPERATOR_RESET_URL=https://yada-diy-test.YOUR-SUBDOMAIN.workers.dev/v0/setup/operator-reset \
OPERATOR_ORIGIN=https://yada-diy-test.YOUR-SUBDOMAIN.workers.dev \
OPERATOR_BOOTSTRAP_TOKEN=... node scripts/reset-operator.mjs operator_name
```

`username` names the operator to reset (sent as the JSON body `{ "username" }`; `404 not_found` if there is no such
account). It may be left out only while the Worker has exactly one operator, which keeps the old one-account command
working. With more than one operator an unnamed reset is refused with `400 username_required` and nothing changes;
the command then says to name the account.

Set `OPERATOR_BOOTSTRAP_TOKEN` from a password manager or an environment file, not by typing it into shell history. The command requires `https:`; plain `http:` is accepted only for `localhost`, `127.0.0.1`, or `[::1]` (local `wrangler dev`). It never follows a redirect: any 3xx fails, so the secret is sent only to the URL given. The endpoint is throttled per address (8 per 10 minutes, shared with setup) and capped at 24 attempts per day per bootstrap secret; both counters run before the secret is compared, and rotating the secret starts a new daily count. A successful reset prints one new password for that operator only, revokes that operator's sessions, deletes its trusted devices, and clears its per-username backoff (and its counter from the address that ran the reset), plus the per-address login counter of the address that ran the reset, which has just proven it holds the bootstrap secret. Other operators stay signed in and keep their own counters; other addresses' windows expire on their own after 10 minutes. The command prints the account it reset as `username:` next to the new `password:`, and fails with `reset_wrong_account` if the Worker reports a different account than the one named (for example a Worker deployed before targeted reset, which ignores the name).

## Observability

Workers logs and traces are enabled with query-string redaction. Invocation logs are off. Log and trace persistence is off so this draft does not write the Cloudflare observability product. Application logs go through `contentFreeEvent` and `redact`. Do not log audio, prompts, transcripts, or tokens.

## Running the Worker on this machine

```sh
npm run dev            # scripts/dev-setup.mjs, then `wrangler dev --local` on http://127.0.0.1:8787
npm run dev:operator   # with the Worker running: create the first operator, or reset a password
```

`npm run dev` creates `.dev.vars` only if it is missing: a random bootstrap secret for this checkout and
`OPERATOR_ORIGIN="http://localhost:43130"`, the dashboard's local Worker entry. It then applies migrations to the
local miniflare D1 under `.wrangler/` (`--local`, never `--remote`). `npm run dev:operator` prints the operator's
username and one password and writes a device credential for `kit_desk_handset` to `.dev.kit.json` for the host kit
link (`firmware/tools/kit_link.mjs`). `YY_OPERATOR_PASSWORD=... npm run dev:kit-credential [kit_id]` mints another.
`.dev.vars` and `.dev.kit.json` are gitignored and must never be copied to a deployed Worker. The scripts in
`scripts/dev-*.mjs` talk only to `127.0.0.1`. `wrangler dev` itself is not strictly loopback-only: `wrangler.jsonc`
keeps the Workers AI binding, which has no local simulator and reaches Cloudflare if this machine is logged in to
wrangler and the typed-speech preview route is called. The `dev` script sets `WRANGLER_SEND_METRICS=false`.
`npm run dev:operator` on an existing operator resets its password and rotates the seeded kit's device credential.
Once the local Worker has more than one operator, name the one to reset: `npm run dev:operator -- <username>`.
`dev:kit-credential` takes the password from the `YY_OPERATOR_PASSWORD` environment variable; set it from a
password manager or an environment file, not by typing it into shell history.

Workers AI has no local simulator, so the typed-speech preview route is not usable from `wrangler dev --local`
without the owner's Cloudflare login. Gemini Live stays unconfigured locally; an opted-in call is refused
`not_configured` and a kit that has not opted in is refused `opt_in_required`.
