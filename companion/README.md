# Computer Companion

Use a macOS or Linux computer to make selected local MCP actions available in a phone's **Talk to AI** step. The computer opens an outbound WebSocket to your Worker. You need no inbound port or tunnel. The first transport is stdio. The companion launches each configured MCP server as a local process.

## Try the whole journey without an account

Use Node.js 22.22.2 or newer (or 24.15+) and Chrome or Chromium. From the checkout root, install each package's dependencies and build the live dashboard.

```sh
(cd worker && npm ci)
(cd dashboard/dashboard && npm ci && npm run build:live)
cd companion
npm ci
npm test
npm run test:e2e
npm run test:browser
```

The browser test signs into an ephemeral local Worker, pairs a computer, sets a PIN, selects two actions, tests them, saves a draft and applies it. It uses fake microphone input, synthetic Gemini events and a real local demo MCP server. The other harness exercises synthetic OpenAI, xAI and Gemini events, including keypad input. Neither test accesses a financial account or deploys anything. Set `CHROME_BIN` to the browser executable if auto-detection fails. Set `SHOT_DIR` to an existing directory to capture the screens.

## Set up your own call

Use the [Worker setup guide](../worker/docs/SETUP.md) and the [live dashboard](../dashboard/dashboard/README.md) from this checkout. Both Worker configs include Durable Object migration v3. For same-machine development use `npm run dev` in worker, create a local operator with `npm run dev:operator`, and run `npm run dev:live` in dashboard/dashboard. For a separate computer use your own Worker's HTTPS origin. A localhost address always refers to the computer running the command.

1. **Prepare the phone.** In Integrations, configure a [voice provider](../worker/docs/REALTIME-VOICES.md). Enable AI on the phone and add a Talk to AI step to its flow if needed. A manual call uses your real provider and may incur charges even when the actions are simulated.
2. **Pair once.** In the checkout run `cd companion` and `npm ci`. Open **Integrations → Computer Companion → Manage computers**. Name the computer and choose **Create pairing code**. Run the displayed command, for example `npm start -- pair http://localhost:43130`. Check the destination and paste the private code at the prompt. The code expires after five minutes or one use. Creating another code invalidates the previous one.
3. **Start the simulation.** Run `npm start -- demo`. Keep the computer awake and terminal open. The dashboard should show **Connected**, one server, two tools and three actions. Demo mode ignores your own server configuration.
4. **Choose access.** Set a separate five-digit household PIN to enable protected actions. You can skip this for a flow containing only actions marked **No PIN**. Anyone who reaches the step can trigger those actions. This includes people using a shared handset. Keep private data and actions with side effects protected. Optionally, give a protected action its own five-digit PIN under **Manage computers** (**Set own PIN** next to the action). Its PIN replaces the household PIN and must differ from it. Several actions can share a PIN, so choose a distinct one for each sensitive action. Actions without their own PIN keep using the household PIN. **Use household PIN** removes an action's own PIN.
5. **Select a phone.** Follow **Choose actions**. In Talk to AI select the simulated USDC balance and the simulated SPY buy. Choose a configured voice. Leave VTI off to verify it is unavailable.
6. **Try it.** Ask “What’s my simulated USDC balance?” Expect 1,247.32 USDC without a PIN. Then ask “Simulate a 25 dollar market buy of SPY.” Check the exact request in the approval panel. Type your PIN and press **Approve once**. Expect a simulated acknowledgement. Start a new call and try **Decline** as well. The sample uses fixed data and creates no holdings, transfers or real orders. Try it can have real effects with your own servers.
7. **Go live on the flow.** Hang up, select **Save draft → Review draft on Flow**, review all pending drafts and affected phones, then apply the revision. The next call uses it. Shared flows affect all their phones. New shared copies omit computer selections.

### Approving on a handset

The AI is instructed to name the action and explain how to enter the PIN. It can get the action wrong or skip the explanation. The Worker plays tones only and cannot check what you heard. **If the request is unclear, unexpected or silent, hang up. Never say your PIN aloud.**

Wait for the rising tone to finish, pause briefly, then dial five digits. Rotary dialing needs compatible firmware. Each accepted digit gets a pip. A low double beep means the PIN was wrong. Wait for the rising tone again before retrying. A long low tone means there is no open request. Stop dialing. The Worker waits for the kit to acknowledge the tones and allows time for playback before counting digits. The kit cannot confirm actual speaker playback.

While approval is open the Worker drops caller audio before sending it to the AI or recording it. Outside that window, handset calls offering protected actions delay audio by about 60 ms with 20 ms frames to filter detected keypad tones. This filter can miss distorted or masked tones and cannot remove spoken digits. Calls without protected actions have no such filter. Test on hardware before relying on it.

Each request allows three attempts, with 45 seconds for each entry. Five failures within 15 minutes across all household and action PINs lock protected requests for 15 minutes from the fifth failure. Successful checks and action PIN changes leave failures in place. Saving the household PIN resets the count and lockout.

The handset call ends on entry timeout, a stalled approval queue, a failed tone enqueue, a Gemini cancellation before submission, or an unfinished or cancelled xAI approval reply. Once submitted, an action may still run. Check its actual outcome before trying again.

### Updating an existing installation

Update the Worker first when possible. The companion can connect to a previous Worker that supports computer actions but lacks clock synchronization. In that case keep the computer clock accurate. Current versions refresh their clock comparison after sleep or a clock correction. Expired requests are never resubmitted automatically.

If a request reports `not_started`, the companion refused it before calling the tool. With `unknown`, check the target service before retrying. Older Workers may also report a refusal as `unknown`.

## Connect another MCP server

Create `~/.yadayada-companion/servers.json`. This working example uses the included sample server. Replace both paths with the absolute paths for your machine. From the companion directory, check them with `command -v node` and `pwd`.

```json
[
  {
    "command": "/usr/bin/node",
    "args": ["/home/you/landline-party-diy/companion/demo/server.mjs"],
    "actions": [
      { "label": "Read simulated USDC balance", "tool": "balance", "input": {}, "requirePin": false },
      { "label": "Simulate a 25 dollar market buy of SPY", "tool": "paper_buy", "input": { "symbol": "SPY" } }
    ]
  }
]
```

Run `npm start -- inspect` to launch the configured commands and list tool names locally without pairing or calling any tools. Use the server's documentation for the exact input fields. Stop demo mode and run `npm start`. After editing the file, restart, refresh the action picker and select any changed actions again. A server with no actions exposes nothing to calls.

- PIN protection is the default. Only the JSON boolean `false` opts out. The operator sets this on the computer. A caller, provider or flow cannot change it. Changing protection changes the action ID. Old selections become unavailable.
- PINs live only in the Worker, never on the computer. The Worker stores the household PIN and each action's own PIN as an HMAC under its signing key, never the digits, and its read endpoints report only `pinConfigured` and each action's `hasOwnPin`. An action's own PIN is tied to its action ID, so editing the action in `servers.json` leaves it with the household PIN until you set a new one. Flows and drafts hold only action references, never PINs, and separate copies start with no actions. Unpairing a computer deletes its action PINs. Replacing the household PIN leaves action PINs as they are. A computer can keep up to 32 action PINs, including those of edited actions. Unpair and pair again to clear them all.
- Configure up to eight trusted server executables and twelve distinct actions per computer. Use a clear, unique English label of 3–96 characters describing the exact effect, target and amount when relevant. The provider receives no editable arguments. Up to twelve actions can be selected per step. Each can be requested once per voice session.
- Only launch trusted programs. They run with your local account permissions. Keep secrets out of command arguments, labels, inputs and results. The SDK passes a limited environment. Use a server's own secure credential store. Discovery and each invocation use separate processes.
- The Worker receives counts, action IDs, labels, protection settings and results. Selected labels and results can reach the AI provider, callers and call recordings. Use short plain text results up to 2,048 characters. A timeout or disconnect leaves the outcome uncertain. Verify the underlying state before retrying. Hanging up cannot undo a dispatched action.
- Pairing saves one credential in `~/.yadayada-companion/connection.json` with mode 0600. The Worker stores a hash and supports eight paired computers. **Unpair** closes the socket and invalidates the credential. Unpair before switching Workers or replacing credentials. Use Ctrl+C to stop the foreground process.

## Optional Omarchy user service

After foreground pairing and testing, stop the foreground process. Check the checkout and Node paths in `install/yadayada-companion.service` and adjust for your machine. From the companion directory run

```sh
mkdir -p ~/.config/systemd/user
cp -i install/yadayada-companion.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now yadayada-companion.service
systemctl --user status yadayada-companion.service
```

The service starts with the user manager, normally at login. To stop and disable it run `systemctl --user disable --now yadayada-companion.service`.

## Contributing

See [the contributor guide](CONTRIBUTING.md) for the action contract and test checklist.
