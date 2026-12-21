# Gemini Live adapter evidence

Read from Google's documentation and SDK source on Nov 11, 2026. Nothing below has been run against Google from this repository, so `liveProviderProof` stays false. `configured` means a Gemini secret is present, not that it works. The first real call is the proof.

Sources (the old `ai.google.dev/gemini-api/docs/...` addresses now redirect to the first four):

- Live API WebSockets reference: `https://aistudio.google.com/api-reference/live`
- Starting a Live session: `https://aistudio.google.com/api-reference/live/bidi-generate-content`
- Get started using WebSockets: `https://aistudio.google.com/docs/live-api/get-started-websocket`
- Ephemeral tokens: `https://aistudio.google.com/docs/live-api/ephemeral-tokens`
- Google's Python SDK, `google/genai/live.py` in `github.com/googleapis/python-genai`

## How this Worker connects

With the owner's API key, sent as an `x-goog-api-key` header on the WebSocket upgrade to the plain Live endpoint. No ephemeral token is minted.

Why not a token: Google's ephemeral-token page says tokens are for a browser or app that talks to Gemini directly, and to generally avoid them for a backend, where the connection is already considered secure. This Worker is a backend. Why not the documented `?key=` form: this project never puts a credential in a URL. The header form is what Google's own SDK does.

| Claim | Status | Where it says so |
| --- | --- | --- |
| Endpoint `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent` | Matches the docs | "Starting a Live session" |
| API key in an `x-goog-api-key` header on that connection, nothing in the URL | **From SDK source, not from the documentation pages.** The SDK builds the URL with no key and passes its default headers, which carry the key. The docs show only `?key=` | `live.py`, the non-Vertex branch |
| Model id `gemini-3.8-live` | Matches the docs. It is the model in the WebSocket examples | Get-started page |
| Setup message `{"setup": {"model": "models/...", "generationConfig": {"responseModalities": ["AUDIO"]}, "systemInstruction": ...}}` | Matches the docs. `systemInstruction` is sent as `Content` with one text part | Reference, `BidiGenerateContentSetup` |
| Kit audio goes up as `{"realtimeInput": {"audio": {"data": <base64>, "mimeType": "audio/pcm;rate=16000"}}}`, raw 16-bit little-endian PCM at 16 kHz | Matches the docs | Get-started page, "Send audio" |
| Model audio arrives in `serverContent.modelTurn.parts[].inlineData` | Matches the docs | Get-started page, receive example |
| Model audio is 24 kHz PCM with MIME `audio/pcm;rate=24000` | **Not confirmed.** The pages read do not quote the output MIME string. The adapter accepts `audio/pcm` or `audio/L16` with `rate=24000` or no rate, and drops anything else | |
| `setupComplete`, `goAway`, `serverContent.interrupted` server messages | Named in the docs. `interrupted` clears pending downlink (`device-link.ts`, the audio not yet handed to the phone). It is not only a note | Reference, server messages |
| A refused key is a 401 or 403 at the upgrade | **Assumed.** The adapter reports those as `provider_auth_failed` and any other failure as `provider_unavailable`. An auth error that arrives as a message after the upgrade is also handled | |
| Transcription is asked for with `inputAudioTranscription` and `outputAudioTranscription: {}` at the top level of `setup`, siblings of `generationConfig` (each an `AudioTranscriptionConfig`; all its fields optional). Sent only on a recording call. Since 2026-11-20 the input side carries the step's language as `languageCodes` (see "Caller transcription language" below) | Matches the docs, read 2026-11-17 | Reference, `BidiGenerateContentSetup`; capabilities page, "Audio transcriptions" |
| The caller's text arrives in `serverContent.inputTranscription.text`, the agent's in `serverContent.outputTranscription.text`. `interimInputTranscription` is a draft Google keeps rewriting; it is not kept | Matches the docs, read 2026-11-17 | Reference, `BidiGenerateContentServerContent`, `BidiGenerateContentTranscription` |
| The caller's text has "no guaranteed ordering" against other messages; the agent's last text for a turn comes before `generationComplete` or `interrupted`, then `turnComplete`. On `gemini-3.8-live` one event can carry audio and a transcript together, so text is read from every frame | Matches the docs, read 2026-11-17 | Reference; capabilities page, model comparison, "Receiving response" |
| Text comes in fragments to join | **Not stated.** The docs imply several transcription messages per turn. Fragments are joined as they come, which is also right for whole lines. To confirm on the first recorded call | |
| Transcription cost | **Not stated; check pricing.** The pages read on 2026-11-17 do not say what asking for transcription adds to the bill | Reference; capabilities page |
| Every setup carries `contextWindowCompression: { slidingWindow: {} }` at the top level of `setup` (a `ContextWindowCompressionConfig` with an empty `SlidingWindow`). Compression starts at 80% of the model's context window by default and drops the oldest turns. The system instruction always stays | Matches the docs, read 2026-11-19 | Reference, `BidiGenerateContentSetup`, `ContextWindowCompressionConfig`, `SlidingWindow`; session management page |
| Without compression an audio-only session ends at 15 minutes. The context window is 128k tokens for native audio models and 32k for the others | Matches the docs, read 2026-11-19 | Session management page; capabilities page, "Context window" |
| `usageMetadata` carries `promptTokenCount`, `cachedContentTokenCount`, `responseTokenCount`, `toolUsePromptTokenCount`, `thoughtsTokenCount` and `totalTokenCount`, and Google sends it "periodically" | Matches the docs, read 2026-11-19. **Not stated:** whether each report is for one turn or for the session so far | Reference, `UsageMetadata`; capabilities page, "Token count" |

A connection lasts about ten minutes, and the session ends with it unless `sessionResumption` carries the session to a new connection. The adapter does not ask for resumption, so a call ends at the connection's limit or the flow's `maxDurationMs` (five minutes by default, fifteen at most), whichever comes first. Compression lifts the 15-minute session limit, which a call here never reaches before the connection's, so today it makes no call longer. Google's session page says compression avoids "abrupt connection termination" but does not say what ends a session whose context fills; the sliding window keeps the context from filling.

Workers outbound WebSockets use `fetch` with `Upgrade: websocket` on the `https` URL of that same host and path, then `response.webSocket.accept()`. The device socket uses Durable Object `acceptWebSocket`.

No device, prompt, or browser request can change the URL or model. The API key is sent only to that one Google endpoint, only in a header. It is never logged, returned, sent to a kit or browser, or followed across a redirect.

## The pre-minted token path

`GEMINI_EPHEMERAL_TOKEN`, when set, is used in place of the API key: the constrained endpoint (`...BidiGenerateContentConstrained`) with an `Authorization: Token <token>` header, both as documented. It is kept for tests and one-off checks. Such a token stops opening sessions about a minute after Google issues it, and the SDK and the documentation disagree about which API version accepts tokens (`v1alpha` in the SDK, `v1beta` in the docs). This Worker does not mint tokens. Transcription is untested on the constrained (ephemeral-token) endpoint.

## Not done

- No call with a long prompt (12,000 or 30,000 characters) has been made against Google. Before owners rely on long prompts, place one on the private test Worker with a 30,000-character ASCII prompt and one with a 30,000-character CJK prompt, and read `promptChars`, `setupMs`, `firstAudioMs` and `firstPromptTokenCount` from `provider_session_metrics`. If setup takes more than about four seconds of the eight allowed, or the token count is near the model's window, lower the prompt cap until it is measured.
- No run against Google. Model availability on the owner's account, the header form of the key, the output MIME string and audio pacing are all unproven.
- No session resumption and no reconnect: a provider failure ends the call.
- The voice is the agent step's own `voice` when it has one (docs/CONTRACT-v0.2.md, "Agent voice"), else `GEMINI_LIVE_VOICE` (both wrangler configs), sent as `generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName`. It must be one of Google's 30 prebuilt voices (`shared/contracts/gemini-voices.ts`); empty or anything else sends no `speechConfig`, and the model's default voice applies. Language and turn detection: see below.
- No spend cap, by the locked v1 decision. Every agent call bills the owner's Gemini account.

## Found on the first live call (2026-11-12)

The first call on the private test Worker opened the Gemini socket and then stayed silent, with `provider_frame_ignored` events and nothing reaching the handset.

- **Cause.** Google sends its JSON in binary WebSocket frames. On this Worker a binary frame arrived as a `Blob`, and the handler decoded it with `TextDecoder`, which throws on a `Blob`. The listener's `catch` recorded the frame as ignored, so `setupComplete` was never seen and the agent was never marked ready. The tests had only ever sent text frames.
- **Why the event count did not match the frame count.** Google answers setup with three frames: `setupComplete`, then `sessionResumptionUpdate`, then an empty `{}`. All three were binary, so all three threw. Only two `provider_frame_ignored` events were counted. The count was read from the operational table, which is written fire-and-forget with its errors swallowed, so a row can be late or missing; that is the likely reason for the third, though it was not confirmed. The `console.log` line is printed synchronously for every frame; it is the one to count, and the tests assert on it.
- **Why the call was not hung up after the 8-second setup timeout.** By the code it should be: `nextAlarmDeadline` schedules the session's alarm for `sessionStartedAt + PROVIDER_SETUP_TIMEOUT_MS` while the agent is not ready, and `runAlarm` then ends the session as `provider_unavailable` (covered by "times out setup through the durable object alarm"). On the bench the handset was only ever held for 2.5 and 6.8 seconds before being put down, so the timeout never came due. **Not observed:** a lift held past eight seconds on the unfixed Worker. If one was, and no hangup followed, that is a second fault this change does not explain; the new `provider_session_closed` line with `setup_timeout` will show whether the alarm fires.
- **Fix.** The provider socket is asked for `ArrayBuffer`s (`binaryType = "arraybuffer"`) before it is accepted, and `decodeProviderData` still reads a string, an `ArrayBuffer`, a typed-array view or a `Blob` if the runtime ignores that. Tests drive binary frames through the real listener (`openProviderBody`) both ways.
- **Audio anywhere in a turn.** A model turn is audio if any of its parts is 24 kHz PCM. A turn may open with a thought or a text part.
- **No-op frames.** `sessionResumptionUpdate`, `usageMetadata`, an empty `{}` and model content with no inline data (turn boundaries, thoughts) change nothing on the call and are not failures. The token counts in `usageMetadata` are read, from any frame that carries it, for `provider_session_metrics` (below).
- **Provider errors.** Any top-level `error` frame whose `error` is an object ends the session: `provider_auth_failed` for a 401, `provider_unavailable` for anything else. Before, only a 401 did, and any other error left the call up and silent.
- **Diagnostics.** One `console.log` line, with no timestamp of its own (Workers Logs stamps each line):
  - `provider_frame_dropped` with `not_current`, `decode_error`, `parse_error`, `unsupported_frame`, `handler_threw`, `not_ready` (audio before setup) or `tool_call`. `unsupported_frame` is limited to the first five in each session, counted per session so one kit's provider cannot use up another's lines; the session's closing line carries `suppressed` with how many more there were.
  - `provider_session_closed`, once per session however many paths report the ending: `closed` (the provider's socket closed; with its close code), `error` (the provider's socket reported an error), `error_frame` (the provider sent an `error` frame), `local` (the kit hung up), `device_closed` (the kit's socket closed with a call up), `auth_failed`, `going_away`, `open_failed`, `setup_timeout`, `provider_missing`, `duration_exceeded`, `seq_exhausted`, `consent_withdrawn`, `revoked`, `directory_unavailable`, `unsupported`, `local`, or `device_reconnected` when a kit returns on a new socket while its old call is still open (that call is ended then, through the same path, so the alarm does not report it again).
  - Both carry the frame's top-level key names only. Never a value: no audio, text, prompt, key or token.
  - `provider_session_metrics`, once per session whose setup went out, printed when it ends (added 2026-11-19). Times are milliseconds from the session's start, the same start the 8-second setup timeout counts from: `setupSentMs` (the setup message sent), `promptChars` (the agent prompt's length in code points, added 2026-12-01, so latency can be compared across prompt sizes), `setupMs` (`setupComplete` seen) and `firstAudioMs` (the first model audio after setup). Then `usageReports` (how many frames carried `usageMetadata`), `firstPromptTokenCount` (the prompt count in the first report; Google does not say when that report comes, so it covers the system instruction plus whatever else the session held by then, and is best compared between a short and a long prompt rather than read alone), and the largest value of each `usageMetadata` count above that Google reported in the session. Only whole numbers under those fixed names are printed, so no text can reach the line. A count Google did not send is left out, and so is a time that never came (a setup timeout has `setupSentMs`, `promptChars` and `usageReports: 0`, and nothing after the send time). A Durable Object eviction or a deploy mid-call prints no line: the counts live only in memory.
- **The agent greets first.** Right after `setupComplete`, with a kit attached, the Worker sends one `clientContent` turn with a fixed instruction ("The caller just picked up. Greet them briefly.") and `turnComplete: true`. An agent step may set `greetFirst: false` to turn it off; absent means on. It is read from the flow pinned to the session. The instruction is written in the code and holds nothing the caller said.

Still true: nothing in the test suite talks to Google. The audio path (kit 16 kHz to `realtimeInput.audio`, model 24 kHz to the kit) is tested against a fake provider only.

## Calls dropped about eight seconds in (2026-11-12)

After the frame fix, calls connected and then went silent a few seconds into the caller's first turn. The Worker logged `provider_session_closed` with `closed` and close code 1006: the provider socket ended with no close frame.

- **Cause.** The provider socket was opened with `fetch(..., { signal: AbortSignal.timeout(PROVIDER_SETUP_TIMEOUT_MS) })`. That signal belongs to the fetch for as long as the upgraded connection lives. Nothing cancelled it once the socket was open, so eight seconds after the open began it fired and the runtime tore the connection down. On the bench the call ended 9.3 s after the kit's socket opened, with the provider open starting about a second into that.
- **Why it looked like something else.** Eight seconds is about a greeting plus the start of the caller's first sentence, so it seemed tied to the caller speaking (Gemini's `voiceActivity` frame arrived two or three seconds before each drop).
- **Fix.** The open is timed by an `AbortController` and a timer that is cleared as soon as the open finishes, whether it succeeded or failed. The time limit applies to opening the socket and to nothing after it. A provider that opens and then never sends `setupComplete` is still ended by the alarm, as before.
- **Test.** One test holds a call open for nine seconds and checks that the signal given to the fetch is never aborted and the session is still up. With the old code it fails at the eight-second mark.
- **Not verified on Cloudflare.** The test shows the signal firing. That the firing is what closes the socket with 1006 is inferred from the timing; the next live call will confirm it or not.

## Language and turn detection (read 2026-11-20)

In testing, Gemini sometimes misheard the caller as speaking another language, and once answered in another language
until the caller said no. Short answers (a number, say) came back wrong, and the first words of answers seemed lost.

Read on 2026-11-20 (the `ai.google.dev` addresses redirect to `aistudio.google.com`): the Live reference
(`api-reference/live`), the capabilities guide (`docs/live-api/capabilities`), the overview (`docs/live-api`), the
`gemini-3.8-live` model page, and the generate-content reference for `SpeechConfig`.

| Claim | Status | Where it says so |
| --- | --- | --- |
| `gemini-3.8-live` is a native-audio-output model | Matches the docs: the capabilities guide's "Native audio capabilities" links native audio output to the 3.8 model page, and that page says audio is the only response modality | Capabilities guide; model page |
| Native-audio models "automatically choose the appropriate language and don't support explicitly setting the language code", and can be restricted to a language "by specifying it in the system instructions" | Matches the docs. **Not stated:** whether a `languageCode` on such a model is ignored or refused. So this Worker never sends `generationConfig.speechConfig.languageCode`: a refused setup would fail every call. The language goes in a standing system-instruction line (`languageInstruction` in `provider/gemini-live.ts`) | Capabilities guide, "Change voice and language" and "Supported languages" |
| Native-audio models detect the caller's language on their own: they "automatically choose the appropriate language" and "can switch between languages naturally during conversation" | Matches the docs. "Detect language" (`auto`) relies on that; its standing line only adds: reply in the language the caller speaks, and ask if unsure | Capabilities guide, "Change voice and language" and "Supported languages" |
| `speechConfig.languageCode` is a BCP-47 code inside `generationConfig.speechConfig` | From the generate-content reference, read through a summary rather than verbatim. Not used here | Generate-content reference, `SpeechConfig` |
| Native-audio Live models "support any of the voices available for our Text-to-Speech (TTS) models", set as `speech_config.voice_config.prebuilt_voice_config.voice_name` (the example uses "Kore"). The TTS page lists 30 prebuilt voices, each with a one-word style (Gacrux "Mature", Kore "Firm", Sulafat "Warm"); it gives no gender or pitch | Matches the docs, read 2026-12-01. **Not seen yet:** a real `gemini-3.8-live` call with a voice set. `languageCode` is still never sent beside it | Capabilities guide, "Change voice and language"; speech-generation page, "Prebuilt voices" |
| `realtimeInputConfig` is a top-level field of `setup` (a sibling of `generationConfig`) holding `automaticActivityDetection` with `disabled`, `startOfSpeechSensitivity`, `prefixPaddingMs`, `endOfSpeechSensitivity`, `silenceDurationMs` | Matches the docs | Reference, `BidiGenerateContentSetup`, `RealtimeInputConfig`, `AutomaticActivityDetection` |
| Enums `START_SENSITIVITY_HIGH` / `START_SENSITIVITY_LOW` and `END_SENSITIVITY_HIGH` / `END_SENSITIVITY_LOW`; unspecified means HIGH for both | Matches the docs | Reference, `StartSensitivity`, `EndSensitivity` |
| `prefixPaddingMs` is "the required duration of detected speech before start-of-speech is committed"; a value of 0 "may cause the beginning of words to be clipped". No default stated | Matches the docs. Note the reference's wording: this is a minimum speech length, not a look-back buffer, so a large value can make a one-word answer not count | Reference; capabilities guide, "Automatic VAD configuration" |
| `silenceDurationMs`: Google's default is about 800 ms; 100–200 ms splits utterances; 500–800 ms recommended | Matches the docs | Capabilities guide |
| Automatic VAD settings are supported on `gemini-3.8-live` | Matches the docs | Capabilities guide, model comparison table |

What the Worker sends on every setup (`ACTIVITY_DETECTION`, Worker constants, not flow settings):

- `startOfSpeechSensitivity: START_SENSITIVITY_LOW`. Google's default is HIGH, and HIGH was pinned here until
  2026-12-02 so a short, quiet answer would always count. Two bench calls with a podcast playing near the handset
  then kept stopping the agent mid-sentence. Not verified: our reading is that at HIGH a voice across the room starts
  a caller turn. LOW needs clearer speech; the caller is at the handset mic and should still clear it. The risk is a
  very quiet one-word answer being missed. `prefixPaddingMs` stays at 200: a longer one does nothing against
  continuous background speech and loses one-word answers.
- `prefixPaddingMs: 200`. Above 0, which Google says can clip first words, and below one short word (about 250 ms),
  since a larger value makes a one-word answer less likely to count at all.
- `endOfSpeechSensitivity: END_SENSITIVITY_LOW`. Google's default (HIGH) ends a turn sooner; LOW lets a caller pause.
- `silenceDurationMs: 1000`. A little above Google's default and recommended range, for slow or older callers on a
  handset. The cost is about 0.2 s more before each reply.

**A turn that never goes quiet** (`backend/src/provider/caller-turn-guard.ts`, added 2026-12-02). On a bench call
with a podcast next to the handset, the caller side never went quiet, so the detector never committed end-of-speech
and the agent never answered. Google documents no maximum turn length, and `activityEnd` is only allowed with
automatic detection off; `audioStreamEnd` is allowed with it on, but the reference does not say it ends the turn (read
2026-12-02). So once the kit's audio has been sounding for 12 s (audio time, from frame lengths) with no quiet break of
700 ms (peak under 1,000 after the kit's gain) since the agent was last audible, the Worker sends Gemini silence in
place of the kit's audio until the agent's reply arrives plus 500 ms, at most 5 s. "Audible" means downlink audio
still queued here or in flight; the kit acknowledges audio as it enters its play buffer (up to about 2 s), so the
count can start that much early. The recording keeps the real audio, and each close logs a content-free
`caller_turn_closed` event. Costs: with loud background there is no quiet break, so a caller who thinks for most of
12 s and then answers can lose the start of it; one who talks more than 12 s without a 700 ms pause is answered then.
The kit's talk-over gate can still cut the reply off on background at voice level; that is the firmware's to fix.
Not verified against a live call when written. Try it (`http/test-call.ts`) does not use the guard.

After the owner's prompt and the language line, every setup also carries `BACKGROUND_AUDIO_INSTRUCTION` (added
2026-12-02, after the same podcast calls had the agent answer words the caller never said; nothing new was read
from Google for it): speech that does not fit the conversation is background, not answered or acted on, and the
call carries on; an unclear answer is asked again; the owner's prompt wins where it says otherwise.

The line cannot stop the cut-offs. Google's `serverContent.interrupted` comes from the activity detector above,
before the model weighs anything, so only the detector's settings (and the kit, which also stops playback when it
hears someone over the agent) decide that. If LOW is not enough, the next steps are
`realtimeInputConfig.activityHandling: NO_INTERRUPTION`, which removes barge-in altogether, or Google's
proactive-audio setting (not yet checked for `gemini-3.8-live`).

### Caller transcription language (read 2026-11-20)

In a test call with an English-locked step the agent stayed in English, but Google's transcript of the caller's
short answers came out in other languages (an English number transcribed as the German word for "no", for
example). Those transcripts are what the owner reads and prints. The language line above only steers the model's
replies; it does not reach the transcriber.

| Claim | Status | Where it says so |
| --- | --- | --- |
| `AudioTranscriptionConfig` has `languageCodes[]` (string): "BCP-47 language codes providing hints about the languages present in the audio". Omitted or empty means automatic detection | Matches the reference. It is the only language field on that config; there is no singular `languageCode` there. The reference does not limit it to any model | Reference, `AudioTranscriptionConfig` |
| `inputAudioTranscription`: "The transcription aligns with the input audio language, if configured." `outputAudioTranscription` follows the output audio's language | Matches the reference | Reference, `BidiGenerateContentSetup` |
| Output transcription language "is inferred from the model's response" | Matches the capabilities guide. So the output side is left empty | Capabilities guide, "Audio transcriptions" |
| The guide's "don't support explicitly setting the language code" sentence | It is about speech output (`speechConfig.languageCode`), in "Change voice and language". The guide does not mention `languageCodes` for transcription either way; its only documented transcription option is `custom_vocabulary` | Capabilities guide |
| Each `inputTranscription` frame carries an output-only `languageCode`, the language Google transcribed in | Matches the reference. Not read or stored by this Worker | Reference, `BidiGenerateContentTranscription` |
| What Google does with an unknown or unsupported setup field | **Not stated** in any page read. `languageCodes` is a documented field of the setup schema, so it is not an unknown name | |

What the Worker sends: on a recording call only, `inputAudioTranscription: { languageCodes: ["<step language>"] }`
(English, `en-US`, when the step has none), from `inputTranscriptionConfig` in `provider/gemini-live.ts`. For
"Detect language" (`auto`) it sends `inputAudioTranscription: {}`, which is Google's automatic detection. A call
that is not recording sends no transcription field at all, so it cannot be affected. `speechConfig.languageCode` is
still never sent.

**Not verified.** It is a hint, not a lock, and it has not been on a real call. The risk is on recording calls only:
if Google refuses this field on `gemini-3.8-live`, recorded calls would fail at setup. One recorded test call after a
deploy is needed to settle it. If a setup that carried `languageCodes` closes, errors or gets an error frame before
`setupComplete`, the Worker logs one content-free line,
`{"event":"provider_setup_refused","reason":"transcription_language_hint","closeCode":...}` (close code only when
there is one), next to the usual `provider_session_closed` line. Seeing it on the test call means the field was
refused. If that setup is refused, remove `languageCodes` (return `{}` from `inputTranscriptionConfig`) and
fall back to a prompt line asking the agent to read back one-word answers. If setup is accepted but short answers
still come out in other languages, the same prompt line is the next step.

**Not verified.** None of this has been on a real call. Whether the English line stops the language switches, how the detect line behaves, and
whether these values fix short answers and lost first words, needs a real call after a deploy. If short answers
still go missing, try `prefixPaddingMs` lower (100) before anything else; if replies feel slow, bring
`silenceDurationMs` back to 800.


## Post-call transcript (read 2026-11-22)

Live's caller transcription is streamed one short answer at a time and `languageCodes` is only a hint, so short or
quiet answers still came out in other languages. After a recorded call's audio and live transcript are stored, the Worker now sends the whole recording once to a
non-live model and, if that works, replaces `transcript.json` with its turns (`backend/src/post-call-transcript.ts`).

Read on 2026-11-22 (the `ai.google.dev` addresses redirect to `aistudio.google.com`): the audio understanding guide
(`docs/audio`), the models list and the `gemini-3.5-flash-lite` model page (`docs/models`), pricing (`docs/pricing`),
the generate-content reference (`api-reference/generate-content`), structured output (`docs/structured-output`) and
thinking (`docs/thinking`).

| Claim | Status | Where it says so |
| --- | --- | --- |
| `gemini-3.5-flash-lite` is Stable, takes "Text, Image, Video, Audio, and PDF" and returns text; input limit 1,048,576 tokens, output 65,536. The models page tells new projects to use it or Gemini 4 Hydrogen | Matches the docs | Models page; model page |
| `POST https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent`, body `contents[]` (`role` "user" or "model", `parts[]`), `systemInstruction` ("text only"), `generationConfig` | Matches the reference | Generate-content reference |
| Audio goes in a part as `inlineData` (`Blob`: `mimeType`, base64 `data`) | Matches the reference's `Blob` schema (camelCase). The REST examples write `inline_data` / `mime_type`; both are the proto JSON names, the Worker sends camelCase | Generate-content reference |
| The key in an `x-goog-api-key` header | **Not shown for generateContent**: the generateContent curl examples put `?key=` in the URL, and the header appears in the Interactions examples. This project never puts a credential in a URL, and the header is what Google's SDK sends for the same host (see the top of this file) | Generate-content reference; Interactions examples |
| Inline requests are at most 20 MB "total (including prompts and all files)"; larger files need the Files API | Matches the docs | Audio guide |
| Supported audio types include `audio/wav`, `audio/l16`, `audio/mulaw` | Matches the docs. **Not stated:** which WAV encodings are accepted (PCM vs μ-law). So the Worker sends plain 16-bit PCM WAV, not the stored μ-law file | Audio guide |
| Audio is "Downsampled to 16 Kbps", multi-channel is combined to one, and costs "32 tokens per second of audio (1 minute = 1,920 tokens)"; up to 9.5 hours per prompt | Matches the docs | Audio guide |
| Timestamps are referred to as `MM:SS`; the guide's diarization example asks for speakers and per-segment timestamps with a JSON schema | Matches the docs. The Worker asks for `start` as `MM:SS` too. Asked for `startSeconds` as a number, the model wrote one minute as 100 (2026-11-23 calls), so every later turn was pinned to the end; estimates out of order or past the end are now spread between their neighbours | Audio guide |
| JSON output: `generationConfig.responseMimeType: "application/json"` with a schema in `responseJsonSchema`; schema supports `type`, `properties`, `required`, `enum`, `items` | Matches the reference's field list. `propertyOrdering` is listed for the OpenAPI-style `Schema` (`responseSchema`), not JSON Schema, so it is not sent. The reference's own description of the schema field is muddled ("Use `responseJsonSchema` rather than this field"); `responseJsonSchema` is the one listed in the request body | Generate-content reference; structured output |
| `gemini-3.5-flash-lite` thinks at `minimal` by default ("near-off"); `thinkingLevel` takes minimal, low, medium, high. The output limit covers "the combined total of thinking tokens and output tokens" | Matches the thinking guide, which documents the Interactions API. **Not stated** for `generateContent`: no example puts `thinkingConfig` in `generationConfig`, and the reference gives the `thinkingLevel` enum (`MINIMAL`, ...) without saying which models take which value. So the Worker sends no `thinkingConfig`: the documented default is already minimal, and a refused field would fail every pass. `maxOutputTokens: 16384` leaves room for minimal thinking over a transcript of a few thousand tokens; a `MAX_TOKENS` finish keeps the live transcript | Thinking guide; generate-content reference |
| Response: `candidates[].content.parts[].text`, `finishReason` (`STOP`, `MAX_TOKENS`, `SAFETY`, ...), `promptFeedback.blockReason`, `usageMetadata` (`promptTokenCount`, `candidatesTokenCount`, ...) | Matches the reference | Generate-content reference |
| Price, paid tier: $0.30 per 1M input tokens (text, image, video and audio alike), $2.50 per 1M output tokens including thinking. Free tier: free | Matches the pricing page | Pricing |
| `gemini-3.5-transcribe` (speech-to-text with diarization and language detection) | Listed as Stable, but no page read says it is served by `generateContent`, and it is dearer ($0.003 per audio minute in, $0.002 per minute out). Not used | Models page; pricing |

What the Worker sends to Google for each recorded AI call that has a live transcript (whether Gemini, OpenAI or xAI took the call), after the WAV is stored:

- The stored 16 kHz μ-law recording, turned into an 8 kHz 16-bit PCM WAV: a 7-tap half-band low-pass, then every
  other sample. The handset is telephone band, so 8 kHz loses nothing of the caller. At 8 kHz PCM a 12-minute call is
  15.4 MB as base64, inside the 20 MB inline cap. A longer call keeps its live transcript.
- A system instruction to transcribe both speakers verbatim, labelled "caller" or "agent", with each turn's
  `start` (`MM:SS`). A language-locked step adds that both speakers speak that language and every turn is written in
  it, even a short answer that sounds like another language. "Detect language" adds instead: write each turn in the
  language actually spoken, judged from the whole call. That is the one difference.
- The agent's lines from the live transcript, as a guide to which voice is the agent (they are Gemini's own output
  for this call). The caller's live lines are not sent.
- `generationConfig`: JSON with the schema `{ turns: [{ speaker: "caller"|"agent", start, text }] }`,
  `temperature: 0`, `maxOutputTokens: 16384`. No `thinkingConfig` (see the table).
- Model `GEMINI_TRANSCRIBE_MODEL`, `gemini-3.5-flash-lite` in both wrangler configs.

**Memory and the event loop.** The pass shares the phone's Durable Object with its next call, so it never holds the
recording whole:

- The WAV is read from R2 in 30-second ranges (24 reads for 12 minutes).
- Each range is decoded through a 256-entry μ-law table, filtered, and base64-encoded straight to bytes. Then the
  pass yields to the event loop before the next range.
- Only the base64 is kept. The small rest of the request is serialized once, and the audio is joined into the
  request `Blob` without ever being one string.

Peak, estimated for a 12-minute call:

| What is held | Size |
| --- | --- |
| Base64 pieces, while they are built | up to 15.4 MB |
| One 30-second range, while it is converted | about 1.6 MB |
| **Peak, for the moment the `Blob` is made from the pieces** | **about 31 MB** (pieces plus `Blob`) |
| After that, for both attempts and the wait between them | about 15.4 MB, the `Blob` only |

The pieces live only inside `readAudioRequest`, so nothing refers to them once the `Blob` exists. A 5-minute call is
under half of these figures. Not measured: workerd does not report a heap size to the test suite. The work in each
range is well under a few milliseconds.

Passes run one at a time per Durable Object (`postCallDone` is a chain), so several hang-ups in a row hold one
recording, not several. At most `POST_CALL_QUEUE_MAX` (2) can be running or waiting. Another hang-up then keeps its
live transcript and logs reason `queued_out`. Each pass is handed to `waitUntil` at hang-up, so its wait counts
against Cloudflare's 15-minute window. With that cap, a waiting pass starts within one pass's worst case (about 3
minutes) and ends within about 6.

**Lifetime.** Cloudflare's Durable Object lifecycle page (read 2026-11-22) says "Pending I/O and open outbound
connections prevent a Durable Object from being evicted", listing outbound `fetch()` and "promises passed to
`this.ctx.waitUntil()`", each "until it completes or for up to 15 minutes from when it starts". The state page says the
same of `waitUntil`; it is not a no-op. The pass's worst case is two 90-second attempts and a 2-second wait, about three
minutes. It is handed to `waitUntil` and is always inside a fetch or a short R2/D1 call, so it is not evicted mid-way.
Hibernation needs no I/O pending, so it cannot happen mid-pass either. A runtime restart (a deploy) can still cut it
off. Then nothing is written and the live transcript stays. No alarm is used: the one alarm per object carries the
call deadlines, and failing safe needs no retry.

**Deletes.** Not yet checked on real R2: that `onlyIf: { etagMatches }` on a key that was deleted meanwhile refuses the
put (miniflare does, and the tests rely on it). Check once after deploy. At the start the pass reads the live
`transcript.json`'s etag. The write is `put(..., { onlyIf: {
etagMatches } })`. A delete purges the call's objects before its row, so a delete that lands mid-pass removes that
object, the conditional write is refused, and nothing is left behind. A write that wins the race is removed by the
purge, which lists after it. The row is checked as well, before the request and before the write.

**Retries and failure.** It runs from the Durable Object after the call, never on the call path and never ahead of the
next call's recording. Each attempt has 90 s. A timeout, a network error (including a body that breaks while it is read),
a 429 or a 5xx is tried once more after 2 s; nothing else is retried. Any failure leaves the live transcript exactly as
stored: no key, an unreadable recording (`audio_unreadable`), an R2 error while reading it (`storage_error`), refused, blocked, `MAX_TOKENS`, a reply that is not the schema, no turns, a reply missing a speaker the live transcript has (`speaker_missing`), not even one turn fitting
256 KB, a store error, or the owner deleting the call meanwhile. One content-free line per pass:
`{"event":"post_call_transcript","outcome":"replaced"|"kept_live","reason":...}`, with the kit id, the HTTP status, the
attempt count and Google's token counts, nothing else.

**Stored and served.** A replaced `transcript.json` is `{ v: 1, source: "post_call", turns, truncated? }`. A live
one has no `source`. `GET /v0/calls/:callId` answers `transcript.source` as `"post_call"` or `"live"`, and the
dashboard's player says "Transcribed after the call" for the first. Turns in a row from one speaker are merged and
keep the first one's `startMs`. That is now the model's estimate of where the turn starts in the audio, not an
arrival time. The dashboard only prints it as a clock beside each line; nothing orders or seeks by it.

Cost at the paid price: a 5-minute call is about 9,600 audio tokens plus under 1,000 of instruction and agent text,
about $0.003 in; a transcript of a few hundred words is 1,000 to 2,000 output tokens with the JSON, about $0.004 out.
About $0.007 per 5-minute call, $0.017 for a 12-minute one. Free on the free tier.

**Not verified.** Nothing here has been run against Google. To settle on the first recorded test call after a
deploy: that `x-goog-api-key` is accepted on `generateContent`; that `responseJsonSchema` is accepted; that the model
labels the two voices correctly from one mixed channel; how close `start` lands; and that short answers come
out in the step's language. The log line's `reason` and token counts show which.

## Dashboard test call ("Try it", added 2026-11-23)

`GET /v0/test-call` lets the signed-in owner talk to an agent prompt from the dashboard's agent step editor, through the browser's microphone and speakers. It uses the same Gemini Live setup a phone call uses (`openProviderSocket`, `buildSetupMessage` with the step's language line and the background-audio line, `ACTIVITY_DETECTION`, the greeting), with the prompt as the editor holds it now, applied or not. No kit is involved. Code: `backend/src/http/test-call.ts` and `backend/src/do/test-call-room.ts`; browser side: `dashboard/dashboard/live/test-call.ts`.

Where it runs. The Worker checks who is asking and gives the `not_configured` and `opt_in_required` refusals itself. It then passes the upgrade to the `TestCallRoom` Durable Object (binding `TEST_CALL`, migration `v2`, SQLite-backed), one object named `test-call` for the whole Worker. The room gives `busy` and `rate_limited` and runs the call, as a kit's call runs in its `KitPresence`. In a Durable Object each incoming message resets the CPU allowance, so a 5-minute call fits on the Workers Free plan as well as Paid. The room stores nothing; its live-call count is in memory.

Who may open one. The upgrade's `Origin` must equal `OPERATOR_ORIGIN` (a WebSocket upgrade cannot carry the `X-YY-Request` header, so this stands in for it), and the operator session cookie must be valid; otherwise HTTP 401. Without `Upgrade: websocket`, 426. After the upgrade the Worker refuses with an `ended` frame:

| Reason | When |
| --- | --- |
| `not_configured` | No Gemini key (`geminiConfigured(env)` is false) |
| `opt_in_required` | No phone has AI switched on (`kit.ai_opt_in = 1` on none). The AI switch is where the owner confirms their provider's terms |
| `busy` | A test call is already live. One at a time across the whole Worker, since every test call runs in the one `TestCallRoom` |
| `rate_limited` | More than 10 test calls opened in 10 minutes, counted in `login_throttle` under subject `test_call:open` (the same D1 throttle as sign-in). An open is counted at the upgrade, before the start message, so a socket that never sends one still uses an open. That is deliberate: dropping sockets cannot get around the limit |
| `signed_out` | The operator session, checked again once a minute during the call, no longer passes (signed out, revoked or expired) |
| `bad_request` | The start message is missing (15 s), not JSON, or has an invalid prompt, language, `greetFirst` or `voice` |
| `time_limit` | 5 minutes after the start message |
| `provider_error` | Google could not be opened, refused the session, sent an error or `goAway`, closed, or did not send `setupComplete` within 8 s. Also when the room could not read the open counter (a D1 error): the call is refused rather than let through unmetered |

Protocol.

- Browser to Worker, first and once, a text frame: `{"type":"start","prompt":string,"language":AgentLanguage,"greetFirst":boolean,"voice":string|null}`. `prompt` is checked with `agentPromptText` (the draft limit, 30,000 code points); `language` is optional (English) and must be in `AGENT_LANGUAGES` or `auto`; `greetFirst` is optional (true); `voice` is optional, and when set must be one of `GEMINI_LIVE_VOICES`. It is for auditioning: it applies to this test call only, and absent or null means `GEMINI_LIVE_VOICE`, as a real call sounds.
- Browser to Worker, after `ready`: binary frames of 16 kHz mono PCM16 little-endian (the dashboard sends 50 ms frames). A frame that is empty, odd-length or over 6,400 bytes (200 ms) is dropped, as is anything over a token bucket that refills at 48,000 bytes a second (1.5 times real time) and holds 144,000 bytes (3 seconds), so audio the browser queued during a short stall still gets through. Each frame goes to Google as `realtimeInput.audio`, as a kit's does. `{"type":"stop"}` hangs up; so does closing the socket.
- Worker to browser: binary frames of 24 kHz mono PCM16, the model's audio parts as they arrive, and text frames `{"type":"ready"}` (after `setupComplete`; the greeting is sent to Google then, only if `greetFirst`), `{"type":"interrupted"}` (Google's barge-in: stop playback), `{"type":"words","who":"caller"|"agent","text":string}` (from `inputTranscription`/`outputTranscription`, since the setup asks for transcription), and last `{"type":"ended","reason":...}`. Either side closing closes the other.

Nothing is stored. A test call writes no R2 object, transcript, call-log row or capture; the words go to the browser to show and are not kept. The log gets one line, `{"event":"test_call","reason":...,"seconds":n}`. The throttle row holds a count and a time only. The key stays in the upgrade header to Google and never reaches the browser.

Not verified: no test call has been placed against Google or in a real browser. The suite fakes the provider (`test/test-call.spec.ts`). The room's CPU time on a full 5-minute call has not been measured on a deployed Worker; check it in the Cloudflare dashboard after the first long Try it call.

