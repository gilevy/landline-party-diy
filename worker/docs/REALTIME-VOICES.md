# ChatGPT and xAI as AI voices

Status on Dec 10 2026: built and tested against fake providers only. **Neither has carried a real phone call yet.**
Do not call either one working until a call on a real kit has gone through, the same rule `GEMINI-LIVE.md` follows.

## What the owner does

1. Integrations page, AI voices: press **Set up** on ChatGPT or xAI and paste an API key. The Worker saves it encrypted,
   like the Gemini key, and checks it once with `GET /v1/models/{model}` (key in the `Authorization` header).
2. In a flow, open a **Talk to AI** step. **AI agent** picks Gemini, ChatGPT or xAI for that step, and **Voice** then
   lists that agent's own voices (Gemini's 30, ChatGPT's Marin, Cedar and 8 more, xAI's Eve, Ara, Leo, Rex and Sal).
   Leaving Voice on the default uses Marin for ChatGPT, Eve for xAI, and the Worker's voice for Gemini. Different steps,
   and different phones, can use different agents.
3. The phone's own AI switch still has to be on. Setting up a key never turns AI on for a phone.

The choice is saved in the flow step as `provider` (absent means Gemini, so every older flow behaves as before) and
`voice`. Both flow checks refuse a voice that is not on the chosen agent's list. Integrations holds only the keys. If
the step's agent has no key, the call goes on as if AI were not set up (the same path as a Worker with no Gemini key).
Voice lists are in `shared/contracts/ai-voices.ts`.

## How it works on the Worker

- `backend/src/provider/voice.ts` is the one interface a call uses: setup messages, the greeting, caller audio, and a
  reader that turns each provider frame into the same result (handshake, audio, barge-in, words, usage, failure).
  `do/device-link.ts` (kit calls) and `http/test-call.ts` (the dashboard's Try it) use only this.
- Gemini keeps its adapter in `provider/gemini-live.ts`, unchanged on the wire.
- ChatGPT and xAI share `provider/realtime.ts`, because xAI's voice agent API follows OpenAI's Realtime protocol.

| | ChatGPT (OpenAI) | xAI |
|---|---|---|
| Endpoint | `wss://api.openai.com/v1/realtime?model=…` | `wss://api.x.ai/v1/realtime?model=…` |
| Model (default first) | `gpt-realtime-2.1`, `gpt-realtime-2`, `gpt-realtime`; var `OPENAI_REALTIME_MODEL` | `grok-voice-latest`, `grok-voice-3.0`; var `XAI_VOICE_MODEL` |
| Key | `Authorization: Bearer` on the upgrade | same |
| Caller audio | PCM16 24 kHz only, so the kit's 16 kHz is resampled (linear, 3 out per 2 in) | PCM16 16 kHz, sent as it is |
| Voice audio | PCM16 24 kHz, played as it is | same |
| Voice | The step's voice, else `marin` | The step's voice, else xAI's default (Eve); sent in lower case, to confirm on a real call |
| Caller transcript (recorded calls, Try it) | `gpt-4o-mini-transcribe`, ISO-639-1 language | `grok-transcribe`, BCP-47 `language_hint` |

Both get the owner's prompt followed by the same standing lines as Gemini (language, then background audio), the same
greeting instruction, and turn detection matched to Gemini's: `server_vad`, threshold 0.6, 200 ms padding, 1000 ms of
silence to end a turn (the kit's room filter relies on that wait).

Frames: `session.updated` is the handshake; `response.output_audio.delta` (or the older `response.audio.delta`) is
audio; `input_audio_buffer.speech_started` stops playback; an `error` before `session.updated` ends the call, one after
it is logged and the call goes on (OpenAI sends `error` for harmless things such as a late cancel); an auth error ends
the call as `provider_auth_failed`. Unknown events are logged by key name only.

## Known gaps

- On barge-in the Worker drops the audio it had not sent yet, as for Gemini. It does not send OpenAI's
  `conversation.item.truncate`, so the model may think the caller heard a little more of its last reply than they did.
- The post-call transcript pass (`post-call-transcript.ts`) still uses Gemini, and only runs when a Gemini key is set.
- The dashboard's step editor still describes the Gemini model in its model note.
- Kit readiness on the Phones page counts any AI key, not the key of the agent the phone's flow uses. The call itself
  checks the step's own agent.
- Caller words from OpenAI's transcription can arrive after the agent has begun its reply, so the saved transcript may
  order them late. Check on the first recorded call.

## Read on Dec 10 2026

- xAI speech to speech: https://docs.grok.com/developers/model-capabilities/audio/speech-to-speech (endpoint, model in
  the query, `audio.input.format` / `audio.output.format` with `rate`, 16 kHz allowed, `server_vad`, `grok-transcribe`,
  cumulative `conversation.item.input_audio_transcription.updated`, "largely OpenAI Realtime compatible").
- Pipecat's Grok service docs (turn detection fields `threshold`, `prefix_padding_ms`, `silence_duration_ms`).
- OpenAI Realtime reference and conversations guide: https://developers.openai.com/api/reference/resources/realtime/ and
  https://developers.openai.com/api/docs/guides/realtime-conversations (PCM only at 24 kHz, `session.type: "realtime"`,
  `audio.output.voice`, event names). `gpt-realtime-2` is deprecated in favour of `gpt-realtime-2.1`.

## First real call checklist

1. Set up the key; the card should say Working.
2. Choose the agent and a voice in a Talk to AI step, and apply the draft.
   For xAI, try a voice other than the default (say Rex) too: voice ids are sent in lower case, which only a real call
   confirms.
3. Try it from a Talk to AI step in the dashboard, then a call on a kit. Listen for: the greeting, the caller being
   heard, barge-in stopping the voice, a pause mid-sentence not ending the turn.
4. If the setup is refused, the Worker log has `provider_session_closed` with `reason: "error_frame"`; the first frame
   after `session.update` is the provider's `error` with the field it did not accept.

## Optional computer actions

See [Computer Companion](../../companion/README.md). Selected online actions become parameterless functions. Protected functions are offered only when a household PIN exists. Their descriptions end in "(needs the caller's PIN)". The model is instructed to name the action, explain PIN entry in its own words and call the function in the same turn. Handset instructions say to dial five digits on the keypad after the tone and never say them aloud. Browser instructions point to the approval panel. The Worker cannot verify that the model spoke or described the right action. There is no fallback announcement.

Gemini pauses for a tool result. OpenAI calls are taken from completed replies. xAI can report a call mid-reply, so the Worker lets the rest of that reply play while suppressing caller audio and ignoring barge-in. A protected mid-reply call waits for a completed `response.done`, matching the response ID when available. Cancellation or incomplete output aborts approval. If no terminal event arrives within 15 seconds, the Worker ends the session without dispatch. Gemini cancellation before submission ends handset approval and the handset call. A dispatched action keeps its result handler. The Worker never automatically retries an action.

On the handset the Worker plays only tones during approval. It waits for queued speech and then for the rising tone, including a low double beep before retries. Each drain allows 30 seconds without acknowledgement progress and at most two minutes overall. After the last acknowledgement the Worker allows 800 ms for the play buffer and waits at least the full tone sequence duration from enqueue. Credit acknowledgements cannot prove speaker playback. Only then do digits count and the 45-second entry timer start. Each accepted digit gets a pip. A stall, failed enqueue or entry timeout ends the handset call. Rotary kits probe with the reserved `yy_rotary_v1` ping nonce and wait for `rotary: true` before sending digits.

The Worker withholds caller audio from the provider and recording while approval is open. Outside approval, handset calls with protected functions use best-effort acoustic filtering. The scrubber holds whole frames covering at least 820 samples at 16 kHz (51.25 ms, rounded to 60 ms for 20 ms frames). It scans 410 samples every 205 samples, replacing buffered frames and the detecting frame with equal-length silence and blanking another 100 ms of audio, rounded up to whole frames. Detected out-of-request presses and rotary digits get a long low tone. Rotary messages are never forwarded. Distortion, noise or overlapping speech can mask keypad tones. The filter cannot redact spoken digits. Calls without protected functions and browser audio outside approval have no keypad filter.

The Worker verifies one HMAC against the action PIN when present, otherwise the household PIN. It rechecks the credential, socket and action before dispatch. Operators set an override with `POST /v0/companions/action-pin` using `{ref, pin}` and clear it with `pin: null`. Both setters reject household/action collisions. Multiple actions may share a PIN. Listings expose only `pinConfigured` and `hasOwnPin` for PIN state. Submitted digits are excluded from provider messages and companion requests.

Each request allows three attempts. Five failures within a rolling 15-minute household window lock all protected requests for 15 minutes from the fifth failure. Neither successful checks nor changing an action PIN clears failures. Saving the household PIN resets the window and lockout.

The loopback harness covers synthetic OpenAI, xAI and Gemini requests. Still check real provider event ordering, resumption after tool results, interruption, rotary timing, touch tones and audio privacy on hardware before relying on a call.
