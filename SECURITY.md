# Security policy

LandlineParty DIY is an early prototype that you host yourself. It handles operator passwords, provider API keys, and call audio, so we take reports seriously.

## Reporting a vulnerability

Please report privately through GitHub: open the **Security** tab of this repository and choose **Report a vulnerability**. Please don't open a public issue for a security problem.

Include what you found, how to reproduce it, and what an attacker could do with it. We'll reply as soon as we can and keep you posted while it's fixed.

## Scope

- The Worker (`worker/`), dashboard (`dashboard/`), Computer Companion (`companion/`) and firmware (`firmware/`) in this repository.
- Out of scope: your own Cloudflare account settings, third-party providers (Gemini, OpenAI, xAI, Twilio, Google), and deployments that changed the code.

## Keeping your own deployment safe

- Never commit `.dev.vars`, `.dev.kit.json`, API keys, or Wi-Fi or SIP credentials. They are gitignored.
- Set `OPERATOR_BOOTSTRAP_TOKEN` (and ideally `INTEGRATION_ENCRYPTION_KEY`) to long random values with `wrangler secret put`.
- Keep PIN protection on for any Computer Companion action that has side effects.
- If you run the Worker on your own server with `workerd` instead of on Cloudflare, put it behind an egress firewall. Cloudflare blocks requests to private addresses, but `workerd` does not, and webhook and SIP addresses are checked by name only.
- Some rate limits (device lookups, step webhooks, integration checks, concurrent password checks) are kept in memory and are per Worker instance. Sign-in throttling and the Computer Companion PIN lockout are stored. For a public deployment, add a Cloudflare rate-limiting rule in front of `/v0/device/*` and `/v0/companions/*`.
