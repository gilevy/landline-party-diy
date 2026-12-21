# dashboard/

Reserved for Frontend. This contract bootstrap does not contain a UI.

There is no package, dev server, or build command for this directory. Do not run a dashboard build. Server owns `shared/` and `backend/` and must not add application code here.

When Frontend starts, this directory is the place for that work. The shared contract surface is `shared/contracts/index.ts`, including `session-guard.ts`. Proposed contract version is `v0.2`, not ratified. No UI is implemented here.
