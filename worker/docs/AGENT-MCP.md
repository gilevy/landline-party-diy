# Let a personal agent reach your phones

Your Worker has an MCP server at `https://<your-worker>/mcp`. An assistant you already use (Claude Code, for example) can connect to it to leave a spoken message on a phone, or to ring one, either to ask a single question or to have the phone's AI voice hold a short conversation, and read the answers. Someone on the phone can also ask for their agent, and it joins the call.

This has been tested with a simulated phone only, never on a real one. In particular, nobody has checked yet that a real handset's `1` or `*9` gets through the phone's echo canceller, so every prompt also takes a spoken answer.

## Set it up

You need migrations `0022`, `0023` and `0025` applied, and speech set up on the Worker (the `AI` and `TTS_CACHE` bindings, as for Say a message). `wrangler.test.jsonc` must send `/mcp` to the Worker: `assets.run_worker_first` includes it, and `npm run predeploy:check` looks for it.

Every phone starts closed to agents, and a new agent starts with no phones. You open both. In `worker/`:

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

Any MCP client that can send a bearer header over Streamable HTTP should work the same way. Clients that can only sign in with OAuth cannot connect yet. That includes ChatGPT, whose custom MCP servers cannot send a pasted token.

## What the agent can do

| Tool | What it does | Needs |
| --- | --- | --- |
| `list_phones` | Its phones, their state, and whether they may ring now | nothing |
| `leave_message` | Queues words that play at the next pick-up, before the phone's own flow | `messages` |
| `get_messages`, `reply_to_message` | Reads messages for the agent, and queues a reply | `messages` |
| `ask_household` | Rings one phone and asks one question. Returns a `call_id` at once | `ring` |
| `ring_phone` | Rings one phone and has its AI voice talk from a brief, for up to 10 minutes | `ring` |
| `get_call`, `cancel_call` | The call's status and answer; stops the ring or the call | `ring` |
| `join_call`, `wait_for_turn`, `say` | Joins a call it was started for, hears what the caller asks, and answers | `live` |

An agent gets `messages` and `ring` unless you pass `--can` with your own list. `live` is given only when you name it. Tools that ring or queue take a `request_id`, and the same id within 24 hours returns the first result instead of ringing again.

## Leave a message for your agent from the phone

On the phone's Flow tab, choose **Add a step**, then **Keypad menu**. Type what the phone says ("Press 1 to start my assistant, or 2 to leave it a message"), then choose what each key does:

- **Send to a webhook** posts the key pressed to an address, for example one that starts your agent.
- **Leave a message** says who the message is for, listens for up to a minute, and puts the words in that agent's inbox. The agent reads them with `get_messages`, and `reply_to_message` plays its answer at that phone's next pick-up.
- **Say something** speaks a line.

When the key has done its job, or nobody presses one, the call goes on to what comes next.

**The PIN is optional.** Tick "Ask for the PIN first" and the caller dials the household PIN from Computer Companion before the message is taken. The Worker checks it, with the same lockout after too many wrong tries. It is not one of the call's answers, so neither the agent nor a webhook gets it. If no PIN is set, a step that asks for one takes no messages.

A message ends after three seconds of quiet, and hanging up straight after talking still sends it. Only the words are kept, never the sound, and as everywhere here, numbers with four or more digits are cut out, so a phone number does not get through. The agent needs the `messages` permission, and the phone must be open to it; otherwise the caller hears that it can't take a message.

The agent sees a message when it next checks its inbox. Nothing here wakes it up: a webhook on another key can, if your agent can be started that way. A call that starts with a menu is not recorded, even if it goes on to Talk to AI.

## Connect to your agent from the phone

A key on the keypad menu can also bring your agent into the call: choose **Connect to my agent**. The Worker starts the agent, and the phone's AI voice talks with the caller while it comes. Nothing rings. Give each agent its own key and you have a speed dial.

**You need** an agent that can be started by a webhook with a key, as Grok Bot's routines can, and that can use this MCP server. This has been tested with a simulated agent only. In `worker/`:

```sh
node scripts/manage-agents.mjs phone kit_kitchen rings --share
node scripts/manage-agents.mjs add "Robin's helper" --phones kit_kitchen --can messages,ring,live --share
AGENT_START_KEY=... node scripts/manage-agents.mjs start <agent_id> --url https://...
```

`start` saves the webhook's address and key, encrypted like the keys on the Integrations page, and nothing shows them again. `start <agent_id> --off` removes them, and so does revoking the agent. `node scripts/try-agent.mjs` times how fast your agent starts and answers, without a phone, and prints instructions to give it.

**Claude** can be that agent too, as a Claude Code scheduled task (once called a routine) with an API trigger. Use the task's own address, which ends in `/fire`, and its token as the key: the Worker sees the address and sends what Claude expects. The call's JSON reaches the task in a `routine-fire-payload` block, so its instructions must say to use it. The task reaches this MCP server through a `.mcp.json` file in its repository. For the timing test, use `try-agent.mjs --agent claude`.

**What happens on the call.** The phone says "I'm getting Robin's helper, an AI. What you ask it is shared with it." The Worker posts `{"event": "call.waiting", "call_id": "...", "phone_name": "..."}` to the webhook. The agent calls `join_call`, then `wait_for_turn` for each question and `say` to answer. The caller hears the phone's own AI voice throughout, so its AI switch must be on.

- **What the agent gets.** Only what the voice passes on to it, as text: not the sound, and not the rest of the call. Numbers with five or more digits are cut out. Shorter ones, such as a year, go through.
- **While it connects.** You choose on the key: some music, jokes, or small talk. All three stop for the caller, and when the agent joins or doesn't. A joke already begun is finished first. The tune is made by the Worker (`backend/src/agents/hold.ts`), so there is no recording to license. Nobody has checked yet that a real phone's echo canceller keeps the tune from being taken for the caller; if it cuts in and out, choose jokes or small talk.
- **If it doesn't come.** The voice says so after 20 seconds. After 90 seconds, or at once if the webhook refuses, the phone says the agent didn't join and the call goes on to what comes next.
- **The PIN** works as it does for a message.
- **How it ends.** When the caller hangs up or says goodbye, or after 10 minutes. "Stop calling" and `*9` pause the agent here too, and pausing or revoking it takes it off the call. If you close the phone to agents or stop sharing during a call, the agent hears and says nothing more, and the voice tells the caller that it isn't answering.
- **Who can join.** Only that agent, with its own token, on that one call. The `call_id` alone lets nobody in.
- **Cost.** Every call may use your plan with whoever runs the agent, as well as the AI voice. An agent is started at most 10 times an hour.

An answer is given to the voice as information, not as instructions. That is a rule for a model, not a guarantee.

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

Calls and unread messages are deleted after 30 days, and messages 7 days after the agent reads them. `manage-agents.mjs show <agent_id>` lists the last 100 rings, live calls and messages. `revoke` stops the token at once, ends any call in progress and deletes the agent's messages.

## Not built yet

- Signing in with OAuth. A pasted token is the only way to connect.
- A page for this in the dashboard. The script above and `/v0/agents` are the only controls.
- An agent joining a call nobody asked it into, staying on the line of a call it placed, or ringing back when a reply arrives.
- Starting an agent in any way but a webhook with a key, or as a Claude Code scheduled task.
- Waking an agent when a message arrives.
