# LandlineParty DIY

**The copper is going away, but landlines deserve a second life.** LandlineParty DIY turns a real, old-school telephone into something you can program: pick up the handset and talk to an AI, ring a group of phones in the house, run your own MCP tools, flick the lights through a Home Assistant MCP server, or wire it into whatever you like.

You host it yourself. A small board plugs into the phone's RJ11 jack and joins your Wi-Fi. It connects to your own Cloudflare Worker, and you set up each phone from a web dashboard.

> **Early days.** This is a working prototype that is still changing week to week. The hardware is **not FCC-authorized and is not for sale**. Interest sign-ups only, see [landlineparty.com/diy](https://landlineparty.com/diy). The firmware has not been cleared for general flashing. Read the safety notes below before you build anything.

## Built in the open, on nights and weekends

This is a side project, built on nights and weekends. Most of the designing happens from a phone, often in voice calls with AI on stroller runs and nap drives. The testing happens in the workshop after the kids go to bed. So replies to issues and pull requests may take a while, but they're read and appreciated.

It wouldn't exist without a lot of help from neighbors, good friends, and family members who tested it. A whole crew of AIs worked on it together, too: Claude, Gemini (through Antigravity), OpenAI Codex and GrokBot.

## What's in here

| Directory | What it is |
| --- | --- |
| [`worker/`](worker/README.md) | The backend: a Cloudflare Worker (TypeScript, D1, R2, Durable Objects). Kits connect to it over a WebSocket, and it runs each phone's call flow and talks to the AI voice providers. |
| [`dashboard/dashboard/`](dashboard/dashboard/README.md) | The web dashboard (React + Vite). Phones, groups, call flows, integrations, recordings and firmware updates. |
| [`firmware/`](firmware/README.md) | Kit firmware. A portable C core with host tests, plus an ESP-IDF project in `firmware/esp/` for the ESP32 board (hook switch, ringer, Wi-Fi setup portal, call audio). |
| [`companion/`](companion/README.md) | Computer Companion. A small Node app that lets a phone's "Talk to AI" step run actions you choose from local MCP servers on your Mac or Linux box, with an optional PIN dialed on the phone. |
| [`docs/`](docs/) | Extra protocol notes, such as the SIP gateway protocol. |

## What a phone can do

- **Talk to AI.** Pick up and talk to Gemini Live, OpenAI Realtime or xAI with your own API key. Each flow sets its own prompt, voice and language. Gemini has had the most real calls; OpenAI and xAI are newer.
- **Call flows.** Build a flow for each phone in the dashboard: play a message, ask a question (by voice or keypad), branch, send a text through Twilio, call a webhook, talk to an AI.
- **Ring groups and alarms.** Ring every idle phone in a group, or set alarms that ring at a set time.
- **Your own tools.** Through Computer Companion, the AI can trigger actions you've set up from local MCP servers (stdio servers for now). Anything with side effects is PIN-protected by default.
- **Your own assistant.** Let an MCP client such as Claude Code leave messages on a phone, or ring it and ask one question, and leave it a message from the phone. New, and not yet tried on a real phone. See [`worker/docs/AGENT-MCP.md`](worker/docs/AGENT-MCP.md).
- **Recordings and transcripts.** Off by default. You can switch them on per phone, and a daily cleanup deletes them after 30 days.
- **Rotary dial support** for pulse-dialing phones.

## Hardware

The board is a small ESP32-based analog telephone adapter. It has a SLIC to drive the line and the ringer, an ES8388 audio codec, and an RJ11 jack. The PCB and the 3D-printed enclosure were designed with a lot of help from AI.

### How it fits together

```mermaid
flowchart LR
  phone["Any analog phone<br/>(rotary or touch-tone)"] -- RJ11 --> slic
  subgraph kit["LandlineParty DIY kit"]
    slic["SLIC<br/>line power, ringer,<br/>hook switch"] <--> codec["ES8388<br/>audio codec"]
    codec <--> esp["ESP32<br/>firmware + Wi-Fi"]
    slic <--> esp
    usb["USB-C power"] --> slic
    usb --> esp
  end
  esp -- "Wi-Fi, WebSocket" --> worker["Your Worker (worker/)<br/>on Cloudflare by default,<br/>or self-hosted with workerd"]
  worker <--> dash["Dashboard<br/>(dashboard/)"]
  worker <--> ai["AI voice providers<br/>Gemini · OpenAI · xAI"]
  worker <--> integ["Twilio · webhooks ·<br/>Google Calendar · SIP (early)"]
  worker <--> comp["Computer Companion<br/>(companion/, on your Mac or Linux box)"]
  comp <--> mcp["Your MCP servers<br/>(stdio)"]
```

### Photos

| From a breadboard... | ...to a real board |
| --- | --- |
| ![The first breadboard prototype: off-the-shelf ESP32 audio boards wired to a breadboard and a handset](docs/hardware/breadboard-prototype.jpg) | ![Two LandlineParty DIY boards on the workshop bench next to a rotary phone, one plugged in with its LEDs lit](docs/hardware/pcb-on-the-bench.jpg) |
| The first prototype: dev boards, jumper wires and a handset. | Two boards on the workshop bench, one plugged into a rotary phone. |

GrokBot bought the parts for the breadboard prototype and walked through all the wiring, step by step. Then every one of the AIs pitched in with reviews of the board design, and GrokBot ordered the boards from JLCPCB and handled the emails with JLCPCB's engineers.

<img src="docs/hardware/enclosure.jpg" alt="The finished board in its white 3D-printed LandlineParty enclosure, held in one hand, with its green LED lit" width="384">

*The enclosure: designed by Claude, 3D printed at a neighbor's, and picked up on the way to preschool drop-off.*

Board notes for the current revisions are in [`firmware/docs/BOARD-RC15.md`](firmware/docs/BOARD-RC15.md), [`firmware/docs/BOARD-RC22D.md`](firmware/docs/BOARD-RC22D.md) and [`firmware/docs/PINMAP-RC15.md`](firmware/docs/PINMAP-RC15.md).

**Know a thing or two about manufacturing?** We're working toward a final design, then manufacturing, then FCC testing, then selling kits. Tips are very welcome: open an issue.

## Run it locally

You'll need Node.js 22.22.2 or newer (or 24.15+), plus a C compiler and `make` for the firmware host tests. Nothing below deploys, flashes or publishes anything, and no AI provider is contacted. The dev scripts and the kit link only talk to loopback.

```sh
# 1. Worker (terminal 1). The first run writes a gitignored worker/.dev.vars with a random local-only
#    bootstrap secret and applies the D1 migrations to the local database.
cd worker && npm ci && npm run dev            # http://127.0.0.1:8787

# 2. Operator account (once, with the Worker running). Prints a username and password, and writes a device
#    credential for the seeded kit to the gitignored worker/.dev.kit.json. Run again to reset the password.
cd worker && npm run dev:operator

# 3. Dashboard connected to that Worker (terminal 2). Open it as localhost, not 127.0.0.1.
cd dashboard/dashboard && npm ci && npm run dev:live -- --mode diy-test     # http://localhost:43130 (with Ring on)

# 4. Optional: the host-built firmware core pretending to be a kit (terminal 3).
make -C firmware tools && node firmware/tools/kit_link.mjs   # then type: offhook | onhook | cancel | ping | quit
```

With the kit link running, the dashboard shows the kit as "Presence fresh · Idle". **Ring group** on the Phones page makes the firmware core ring, and typing `offhook` answers it. A local AI call is refused with `opt_in_required` until you switch AI on for the phone and add a provider key. That's expected.

One caveat: the Worker config keeps its Workers AI binding. That reaches Cloudflare if this machine is logged in to wrangler and you use the typed-speech preview (see [`worker/docs/SETUP.md`](worker/docs/SETUP.md)).

### Tests

```sh
(cd worker && npm run typecheck && npm test)
(cd dashboard/dashboard && npm run typecheck && npm test && npm run build)
(cd companion && npm ci && npm test)
make -C firmware test
```

## Deploy your own

Deploying needs your own Cloudflare account. You create a D1 database and R2 buckets, set the secrets, then run `wrangler deploy` with `worker/wrangler.test.jsonc`, which also serves the dashboard. The full steps, and the list of things a deploy does not cover, are in [`worker/docs/SETUP.md`](worker/docs/SETUP.md). You can preview that exact config locally first with `cd worker && npm run preview:deploy`, which serves it on `http://localhost:8788`.

Secrets such as the bootstrap token, provider API keys and Wi-Fi or SIP credentials never go in this repository. Provider keys are entered in the dashboard and stored encrypted in your own D1.

## Building the firmware

The ESP-IDF project is in [`firmware/esp/`](firmware/esp/). It builds, but it is early. Over-the-air updates are signature-checked, and a kit only installs builds signed with the key it was flashed with ([`firmware/docs/OTA.md`](firmware/docs/OTA.md)). If you flash your own build over USB, you sign your own updates from then on.

## Safety and legal

- **This phone can't call 911 or any emergency number.** Keep another way to call for help.
- The hardware has not been tested or authorized under FCC rules. It is not offered for sale and won't be sold or shipped until it is authorized. Building one is at your own risk: it puts ringing voltage on the phone line.
- Recording phone calls is regulated where you live. If you switch recording on, tell the people who use that phone.
- AI calls send audio to the provider whose key you add, under that provider's terms. If recording is on and you've also added a Gemini key, a recorded AI call is sent to Google again after the call for a better transcript, whichever provider handled the call. Calendar, texts (Twilio), webhooks and typed speech (Workers AI) also use outside services when you set them up.

## Security

Found a security problem? Please report it privately through GitHub's **Report a vulnerability** button on the Security tab, not in a public issue. See [SECURITY.md](SECURITY.md).

## License

[GPL-3.0](LICENSE). Third-party code keeps its own license, for example SpeexDSP in [`firmware/third_party/speexdsp/`](firmware/third_party/speexdsp/) and the fonts in `dashboard/dashboard/src/fonts/`.
