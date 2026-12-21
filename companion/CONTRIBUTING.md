# Adding a computer action

Start with a local stdio MCP server you control. An integration that uses the existing transport needs no provider, dashboard or firmware changes. Keep service-specific examples separate from the gateway.

## Example recipe

Suppose a local server offers a tool named `room_temperature` taking a room ID. Check the actual name with `npm start -- inspect`. Add a binding to that server's `actions` array in the [local configuration](README.md#connect-another-mcp-server).

```json
{
  "label": "Read the kitchen temperature",
  "tool": "room_temperature",
  "input": { "room": "kitchen" },
  "requirePin": false
}
```

This example assumes the reading can be shared with any caller. Omit `requirePin` for protected actions. Use one binding for each permitted target and operation. Never expose a generic shell, arbitrary URL fetcher, or free-form script runner. Return only the short plain text answer intended for the caller. Keep provider credentials and raw API responses inside the local service.

## What crosses the connection

1. The companion lists tools over stdio. It advertises matching bindings as opaque IDs, owner labels and PIN requirements, plus server and tool counts. Action IDs depend on the pairing secret, executable, arguments, label, input, tool and effective protection. Updating a binary at the same path does not change its ID. Review executable updates separately.
2. The flow stores selected device/action ID pairs. The Worker resolves them against online inventory at call setup. Each function accepts an empty object. A provider cannot pick a new target or supply parameters.
3. The Worker controls approvals and sends a request ID, action ID and expiry over the paired socket. The companion requests a Worker clock sample with its inventory on every connection. If elapsed wall time and monotonic time diverge by more than two seconds, it refreshes the clock sample before dispatch and checks the original deadline again. With a legacy Worker it uses the absolute expiry and local wall time. The companion checks duplicates, busy state and its local allowlist. A refusal before sending a tool call reports `not_started` to current Workers. A failure after submission reports `unknown` when the outcome cannot be confirmed. It trusts the Worker to enforce PIN verification. Only pair with a Worker you control.
4. The companion launches a fresh local process, calls the tool with fixed input and returns text or a failure. Never retry an uncertain action automatically. Add service-side idempotency and independent authorization for consequential operations.

## Before proposing a change

- Include a minimal configuration, dependency versions, required permissions, cleanup steps and a synthetic fixture. Avoid private paths, tokens, household names and real accounts.
- Follow the [loopback test instructions](README.md#try-the-whole-journey-without-an-account). Test missing tools, failure, denial, stale references and disconnects. Try the smallest mobile layout and keyboard navigation for UI changes.
- If the protocol changes, update both shared trees, preserve default denial for missing permissions and check older clients. Run the Worker and dashboard type checks and test suites. For handset changes run `make test` in firmware and document remaining bench checks.
