# LandlineParty DIY dashboard

The LandlineParty DIY dashboard (React + Vite). It does not add HTTP or WebSocket routes, and it does not change Server, Builder, or root package files.

LandlineParty DIY is the software. Yada Yada ATA is the hardware. Hosted LandlineParty is a separate product and is not this screen. The cream, ink, and red layout is provisional inspiration from the artist mocks. It is not a visual sign-off, and it is not an event-mode or DIY-mode fork.

## What this slice shows

- A mobile-first Kits and Flows shell. Chats appears only when capture is implemented. In v0 that is never, and `/chats` is denied.
- The contract sample, only in the labelled preview: kit `kit_desk_handset`, group `group_front_room`, flow `flow_agent_first_desk` revision `1`, entry `agent_entry`. Nothing is inserted before the agent step.
- A reusable stacked step list and a mobile full-screen step editor for every step. It edits the v1 set from product decisions P1/P2 (a label, and branch targets to other non-Dial steps) as a saved draft. The typed spoken-line field is hidden until Server wires it. Apply on the flow page publishes a new revision of the same shared flow for the next call only. The agent prompt, model, dial target, and any branch path to or from a Dial step are read-only. On the kits page, copy and paste assign the same shared flow to another kit; the confirm lists the dial targets that kit gains or loses, and a flow with an emergency dial target cannot be pasted. `?yyScenario=shared` adds a second kit and the all-steps schema flow to the preview. `?yyCalls=1` adds made-up calls, recorded and not, to the first phone's call log in the preview. API and model options come from capability data. `gemini-3.8-live` is an unverified development configuration. The Gemini Live adapter is test-only and not call-ready.
- Server configured, kit opt-in, and readiness are separate. Public AI opt-in stays false in the sample. Unknown presence is not shown as idle.
- Ring stays unavailable. There is no optimistic ringing and no retry. Local hangup clears a call on this screen, and a later adapter payload does not put it back.

The production entry does not load fixtures. It fails closed as unconfigured because the bootstrap Worker returns `no_http_routes_in_bootstrap` for every path.

## Commands

From `dashboard/`:

```sh
npm ci
npm run typecheck
npm test
npm run build
```

`npm run build` typechecks `src/`, writes `dist/` from `index.html`, and fails if that output contains the fixture prompt sentence, the sample banner, `localStorage`, `indexedDB`, or the preview adapter. It does not ban the word `sessionStorage`.

| Command | What it serves |
| --- | --- |
| `npm run dev` | Sample preview on `http://127.0.0.1:43127`. Banner says it is local sample state. |
| `npm run dev:unconfigured` | Production entry on `http://127.0.0.1:43128`. No kit is loaded. |
| `npm run serve:unconfigured` | Static `dist/` on `http://127.0.0.1:43129`, after `npm run build`. |

| `npm run dev:live` | Local Worker entry (`live.html`) on `http://localhost:43130`. Needs the Worker from `../../worker` (`npm run dev` there). |

The local Worker entry lives in `live/`, outside `src/`, so the production boundary checks on `src/` and on `dist/` still hold and `npm run build` still ships only the unconfigured entry. `live/http-adapter.ts` implements the same `DashboardPort` over the Worker's operator API (contract v0.2 revision 7): it reads `GET /v0/dashboard`, stores step drafts as one unapplied Worker revision, publishes with the Worker's Apply, assigns shared flows, and asks the Worker to ring. Sign-in is the Worker's HttpOnly session cookie; the page stores nothing. The dev server proxies `/v0` to `http://127.0.0.1:8787`, and the page must be opened as `localhost` because the Worker only accepts mutations from its `OPERATOR_ORIGIN`. Save and Discard are conditional on the newest Worker revision (a concurrent save is a conflict, never a lost draft), and Apply publishes only the draft revision the page last showed. Hangup from the dashboard is refused as unsupported: the Worker has no operator hangup route. The Operators page (`live/operators-page.tsx`, at `/operators`) lists the Worker's operator accounts, adds one, and removes another after a confirmation; it is shown only when the Worker's dashboard read reports `operatorAdmin: true`. There can be several operator accounts, there is still no public sign-up, nobody can remove their own account, and the last one always stays. The page is in `live/` because it has a password field and `src/` must not; the live entry passes it to the router (`LivePages` in `src/routes.tsx`), and the other entries show a notice there instead. `shared/` here is still the v0 contract copy; the adapter maps the Worker's v0.2 shapes onto it, and unifying the two copies is not done.

`npm run build` is the public DIY bundle. Ring group and Cancel ring are off. Calls, the call log, recordings, and transcript.json are in the bundle, and `check:bundle` fails if they are missing or if Ring is present.

`npm run build:test` builds the Worker-connected dashboard for yada-diy-test into `dist-live/`. It loads the checked-in `.env.diy-test` (`VITE_DIY_EVENT_FEATURES=1`) via Vite mode `diy-test`, so Ring group and Cancel ring are on without typing the variable. Calls are in this build too. From `worker/`, `npm run build:dashboard:test` runs this target, and that is the script the yada-diy-test deploy uses. `npm run build:dashboard` there stays on `build:live`, which leaves Ring off and keeps Calls. `npm run build:live` is the same entry with the flag left off.

"Try it" in the agent step editor places a test call to that agent through the browser's microphone and speakers, with the prompt, language and greet-first setting as the editor holds them, before Save or Apply. Only the live entry can: the button sits on `DashboardPort.startTestCall`, which only `live/http-adapter.ts` has, so the sample preview and the unconfigured build show it off with the reason. The microphone, audio and WebSocket code is in `live/test-call.ts` and `live/test-call-worklet.js`, so the `src/` scans for `getUserMedia`, `AudioContext` and `WebSocket` still hold. A test call is never recorded; the words are shown on the page only; it ends after 5 minutes. The Worker refuses it unless a phone has AI switched on and the Worker has a Gemini key, allows 10 in 10 minutes, takes one at a time, and ends a call whose sign-in has lapsed. The live `_headers` allow `microphone=(self)` for this. `npm run dev:live` proxies `/v0/test-call` as a WebSocket. Protocol: `../../worker/docs/GEMINI-LIVE.md`, "Dashboard test call".

`npm run build:live` writes `index.html`, hashed assets, and a `_headers` file with the Content-Security-Policy. It fails if the bundle carries sample fixtures, `localStorage`, or a secret's name. When the page is not on a loopback host it drops the "local Worker" wording and polls every 10 seconds instead of 3.

`npm test` runs Vitest on `test/**/*.check.ts` and `test/**/*.check.tsx`. The suffix is deliberate: the Server-owned root Vitest config collects `*.test.*` and `*.spec.*`, and this slice must not edit that config. Root `npm test` remains the Server suite.

`npm run shots` (`scripts/capture-screenshots.mjs`) is only partly ported to the P1/P2 editor: its selectors were renamed, but its geometry gates were written for the old prompt textarea and would not measure what they claim. It exits with code 2 and a message saying so before it loads `puppeteer-core` or anything else, so a missing dependency cannot hide that message. When ported, it captures mobile and desktop screenshots with the system Chrome while the preview server is on port 43127 and the built unconfigured app is on port 43129. That run is not Safari and not a kit pickup.

Drafts, applied revisions, and assignments in the preview live in the adapter object for that page session. They do not reach a kit, are not written to `localStorage` or `sessionStorage`, and are not sent to a provider. Refreshing the page drops them. Screenshots and Chrome QA were not re-run for P1/P2; the recorded layout evidence predates that work.

## Contract use

UI code imports `shared/contracts/index.ts`. The preview adapter also reads `shared/schema/flow.ts` and `fixtures/adult/` so it can show the same records the contract tests use. Those imports are not part of the production entry.


## Not verified here

Real Safari, a real kit pickup, audio, a live provider session, a test call in a real browser, and a deployed Worker are unverified. UI tests do not prove any of those.
