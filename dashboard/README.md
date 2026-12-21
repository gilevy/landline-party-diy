# LandlineParty DIY dashboard (contract v0 bootstrap)

The earlier contract v0 bootstrap of the backend and dashboard. The current Worker is in `../worker`, and the dashboard app you run is in `dashboard/` here. Kept for its tests and history.

## Layout

| Path | Owner |
| --- | --- |
| `shared/contracts/index.ts` | Server. Import this instead of inventing a second contract |
| `backend/` | Server. Worker, test-only Gemini Live adapter, Durable Objects |
| `docs/CONTRACT-v0.md` | Server. Contract text |
| `dashboard/` | Frontend. Reserved. No UI and no build command |
| `firmware/` | Builder. Reserved. No firmware build and no flash command |

## Commands

```sh
npm ci
npm run typecheck
npm test
```

`npm run typecheck` regenerates gitignored Worker types, then typechecks.

`npm test` runs `vitest run --maxWorkers=4 --testTimeout=30000`.

`npm run build` is a local `wrangler deploy --dry-run`. It is not a deployment.

Provider in this draft: Gemini Live, model `gemini-3.8-live`, adapter `test_only_not_a_live_client`. Named kit: Desk Handset (`kit_desk_handset`) assigned to `flow_agent_first_desk` revision 1, entry step `agent_entry`. Readiness does not claim emergency, hardware, or live audio.

See `docs/SETUP.md`.
