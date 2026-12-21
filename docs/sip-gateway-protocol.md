# SIP gateway protocol, v0 (draft)

Status: draft, Nov 25 2026. Only the **check** below is implemented, by `worker/backend/src/integrations/sip.ts`. Calls over a SIP line are not implemented yet; the "Later" section is the plan, not a promise.

## Why a gateway

A Cloudflare Worker can open outbound TCP sockets and WebSockets, but it cannot send or receive UDP, and SIP call audio (RTP) is UDP. So the Worker cannot be a SIP endpoint by itself. A SIP line goes through a small always-on gateway that you run (a container, a home server). The gateway registers to your SIP provider or PBX, and talks to the Worker over one WebSocket.

The gateway keeps no settings of its own. The Worker holds the SIP details (server, port, transport, user name, password, caller ID), entered on the dashboard's Integrations page, and hands them to the gateway when it connects. The SIP password and gateway token are stored encrypted on the Worker and are sent only to the saved gateway address.

## Connecting

- The Worker opens `wss://<gateway address>` (the address saved on the dashboard; https/wss only, a public host name, no IP addresses or local names).
- Headers: `Authorization: Bearer <gateway token>` and `Sec-WebSocket-Protocol: yada-sip-gateway.v0`.
- The gateway answers `101 Switching Protocols` to a correct token, echoing `Sec-WebSocket-Protocol: yada-sip-gateway.v0`, and `401` or `403` to a wrong one. A 101 without that echo is treated as not a gateway, and the SIP details are not sent.
- Opening the connection may take up to 8 seconds, and the reply below has its own 8 seconds, so a check takes at most about 16 seconds.
- Redirects are not followed.

All messages are JSON text frames. During a check the Worker ignores any message that is not a `status`, so a gateway may send a greeting or keepalive first.

## The check (implemented)

Worker to gateway, once, right after connecting:

```json
{
  "type": "hello",
  "protocol": "yada-sip-gateway.v0",
  "purpose": "check",
  "sip": {
    "server": "sip.example.com",
    "port": 5061,
    "transport": "tls",
    "username": "1001",
    "password": "…",
    "callerId": "+15550100000"
  }
}
```

`callerId` is `null` when none was set. The gateway should try to register with these details (or reuse a current registration made with the same details) and reply once, within 8 seconds:

```json
{ "type": "status", "registered": true }
```

`registered: false` means the SIP server refused or could not be reached. The Worker then closes the socket with code 1000. No call is placed.

What the dashboard shows for each outcome:

| What happened | Card says |
|---|---|
| `status` with `registered: true` | Working |
| `status` with `registered: false` | The gateway could not sign in to the SIP server |
| 401 or 403 on connect | The gateway refused the token |
| Another HTTP answer, no WebSocket, or no protocol echo | Not a SIP gateway for this kit |
| No `status` within 8 s, or the socket closed first | The gateway did not report back |
| Connection failed, or a 5xx | The gateway could not be reached |

## Rules a gateway must follow

- Never dial an emergency number. The Worker refuses to send one, and a conforming gateway refuses too.
- Keep the SIP password in memory only, for as long as it needs it to stay registered.
- Apply the same host rules to the SIP server as the Worker does: no private or local addresses.

## Later (not implemented)

- `hello` with `"purpose": "call"`, then `dial` (number), `answer`, `hangup`, and call audio as binary frames in the same format the custom voice service will use.
- Incoming calls: the gateway asks the Worker to ring a phone.
