# Let a personal agent reach your phones

Your Worker has an MCP server at `https://<your-worker>/mcp`. An assistant you already use (Claude Code, for example) can connect to it to leave a spoken message on a phone, or to ring one, either to ask a single question or to have the phone's AI voice hold a short conversation, and read the answers.

This has been tested with a simulated phone only, never on a real one. In particular, nobody has checked yet that a real handset's `1` or `*9` gets through the phone's echo canceller, so every prompt also takes a spoken answer.

## Set it up

You need migrations `0022` to `0024` applied, and speech set up on the Worker (the `AI` and `TTS_CACHE` bindings, as for Say a message). `wrangler.test.jsonc` must send `/mcp`, `/oauth/*` and `/.well-known/*` to the Worker: `assets.run_worker_first` includes them, and `npm run predeploy:check` looks for it.

Every phone starts closed to agents, and a new agent starts with no phones. You open both.

There are two ways to connect an agent. An app that signs in needs only the address below. One that takes a token needs you to make it.

### An app that signs in

In the app (ChatGPT or Claude, say), add a custom MCP server or connector with the address `https://<your-worker>/mcp`. It sends you to your own dashboard. Sign in there, then choose the agent's name, its phones and what it may do, and press **Connect**. If a phone you choose is still closed to agents, connecting opens it, and the page says so.

Check the address that the page says access goes to. Any app can call itself ChatGPT, but it cannot make that address `chatgpt.com`. If you did not just start this yourself, choose **Don't connect**.

- The app's access lasts an hour at a time and it renews it by itself. If it stays away for 90 days, its access expires.
- Connecting the same app again under the same name replaces its phones and permissions, and does not make a second agent. If someone had told it to stop calling, it stays paused until you run `resume`.
- `revoke <agent_id>` ends it at once.
- If an old sign-in is used a second time, which is what a stolen one looks like, the Worker signs that agent out and you connect it again.
- The app must support PKCE and dynamic client registration. The Worker does not read client metadata documents, because it would have to fetch an address that a stranger chose.

This follows what ChatGPT and Claude document. It has not been tried with either, or with Gemini.

### An agent that takes a token

In `worker/`:

```sh
export WORKER_URL=https://<your-worker> OPERATOR_USERNAME=... OPERATOR_PASSWORD=...
node scripts/manage-agents.mjs list                                  # your phones and their ids
node scripts/manage-agents.mjs phone kit_kitchen rings               # rings, messages (never rings) or off
node scripts/manage-agents.mjs add "Robin's helper" --phones kit_kitchen
```

`add` prints a token that starts with `llp_agent_`. It is shown once and lasts 90 days (`--days` changes that). `renew <agent_id>` makes the same token last another 90 days. The Worker keeps only its hash. Whoever holds it can ring those phones, so treat it like a password. The name is what people hear when the phone rings.

Then give the token to the agent. With Claude Code:

```sh
claude mcp add --transport http landline https://<your-worker>/mcp --header "Authorization: Bearer <token>"
```

Any MCP client that can send a bearer header over Streamable HTTP should work the same way.

## What the agent can do

| Tool | What it does | Needs |
| --- | --- | --- |
| `list_phones` | Its phones, their state, and whether they may ring now | nothing |
| `leave_message` | Queues words that play at the next pick-up, before the phone's own flow | `messages` |
| `get_messages`, `reply_to_message` | Reads messages for the agent, and queues a reply | `messages` |
| `ask_household` | Rings one phone and asks one question. Returns a `call_id` at once | `ring` |
| `ring_phone` | Rings one phone and has its AI voice talk from a brief, for up to 10 minutes | `ring` |
| `get_call`, `cancel_call` | The call's status and answer; stops the ring or the call | `ring` |

An agent gets both permissions unless you pass `--can messages` or `--can ring`. Tools that ring or queue take a `request_id`, and the same id within 24 hours returns the first result instead of ringing again.

## Leave a message for your agent from the phone

On the phone's Flow tab, choose **Add a step**, then **Keypad menu**. Type what the phone says ("Press 1 to start my assistant, or 2 to leave it a message"), then choose what each key does:

- **Send to a webhook** posts the key pressed to an address, for example one that starts your agent.
- **Leave a message** says who the message is for, listens for up to a minute, and puts the words in that agent's inbox. The agent reads them with `get_messages`, and `reply_to_message` plays its answer at that phone's next pick-up.
- **Say something** speaks a line.

When the key has done its job, or nobody presses one, the call goes on to what comes next.

**The PIN is optional.** Tick "Ask for the PIN first" and the caller dials the household PIN from Computer Companion before the message is taken. The Worker checks it, with the same lockout after too many wrong tries. It is not one of the call's answers, so neither the agent nor a webhook gets it. If no PIN is set, a step that asks for one takes no messages.

A message ends after three seconds of quiet, and hanging up straight after talking still sends it. Only the words are kept, never the sound, and as everywhere here, numbers with four or more digits are cut out, so a phone number does not get through. The agent needs the `messages` permission, and the phone must be open to it; otherwise the caller hears that it can't take a message.

The agent sees a message when it next checks its inbox. Nothing here wakes it up: a webhook on another key can, if your agent can be started that way. A call that starts with a menu is not recorded, even if it goes on to Talk to AI.

## What people hear

"A call from Robin's helper, an AI. It says it's about: the weekend. To talk to Robin's helper, an AI, press 1 or say yes. If not, just hang up. To stop its calls, say stop calling."

The Worker says who is calling and that it is an AI; the agent cannot change those words. The reason and the question are the agent's own, read out as written. Without a yes, the call ends and the question is never asked. Only a plain yes counts ("yes", "sure", "okay, go ahead"); after an unclear reply the Worker asks once more. If the call was cancelled as the phone was picked up, the Worker says it is over and hangs up. The Worker listens once it has finished speaking, not while it speaks.

Saying "stop calling" or dialing `*9` ends the call and pauses that agent everywhere until you run `manage-agents.mjs resume <agent_id>`, even if the person hangs up right after saying it. Only the English words are recognized.

## Conversations

With `ring_phone` the agent sends a reason, a brief of up to 2,000 characters, up to 5 questions and a time limit (5 minutes unless it says otherwise). The phone rings and is announced in the same way. After a yes, the AI voice from the phone's own Talk to AI step takes over and talks from the brief. The phone's AI switch must be on, and that voice needs its key.

- **The agent is not on the line.** The voice knows only what the brief says.
- **What comes back.** When answers are shared, the voice saves an answer to each question and any notes, and `get_call` returns them as they come in. They are what the AI understood, so they can be wrong. The conversation is not recorded, and no transcript is kept.
- **When answers are not shared**, the agent may not send questions, and the voice has no way to pass anything on. The agent learns only how the call ended.
- **Stopping it.** "Stop calling" and `*9` work here too. The Worker listens for them itself, using the voice provider's text of what the caller says, so the brief cannot switch that off.
- **What the voice is told.** The brief is marked as the agent's words, under rules that it is an AI and must never ask for a PIN, password, code or payment details. Those rules are instructions to a model, not a guarantee.
- **Where the sound goes.** To the voice's provider (Gemini, OpenAI or xAI), as on any Talk to AI call, and it costs the same.

## Limits

- **Hours.** A phone rings for agents from 09:00 to 20:00 household time, or your own `--from` and `--to`. **Household time is UTC until you set a time zone** (any phone's Alarms tab). Messages are not limited by hours.
- **Rings.** 3 an hour and 10 a day for each phone, and the same for each agent. Every ring counts, answered or not. The API can change both numbers (`backend/src/agents/routes.ts`).
- **Messages.** 5 waiting for a phone from one agent, 3 played at one pick-up. A message plays again if someone speaks over it, because the phone drops sound while they do. A phone whose own flow cannot run (Talk to AI with AI off, for example) plays its messages and hangs up.
- **When messages play.** Only when someone picks up on their own. On an answered alarm or ring they wait for the next pick-up. If the agent's access has expired they do not play either: the phone says so once, and keeps them in case you renew the agent.
- **Reach.** Only the phones you name. An agent cannot dial a number, reach emergency services, or use Computer Companion.

## What the agent learns

By default, only the call's status and which key was pressed. A spoken answer is not stored or sent; the agent is told only that there was one. To share spoken answers as text, pass `--share` both when opening the phone and when adding the agent. The announcement then says that answers are shared. Switching sharing off, or closing the phone to calls, also applies to a call in progress.

**Never say or dial a PIN on an agent's call.** Nothing on these calls needs one. An answer is one key at most, and numbers that together have four or more digits are cut out of spoken answers before they are stored. The Worker also refuses questions that plainly ask for a PIN, password, code or account number. Both are best effort: they know common English wordings, so a number said in an unusual way, or a roundabout question, can get by.

Calls and unread messages are deleted after 30 days, and messages 7 days after the agent reads them. `manage-agents.mjs show <agent_id>` lists the last 100 rings and the last 100 messages. `revoke` stops the token at once, ends any call in progress and deletes the agent's messages.

## Not built yet

- Client metadata documents, and apps that need a client secret to sign in.
- A page for this in the dashboard. The script above and `/v0/agents` are the only controls.
- An agent staying on the line during a call, or ringing back when a reply arrives.
- Waking an agent when a message arrives.
