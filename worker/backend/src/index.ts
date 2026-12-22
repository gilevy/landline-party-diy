import { emptySweepBudget, sweepCaptures } from "./capture";
import { sweepCallLogs } from "./call-log";
import { handleRequest } from "./http/api";
import { sweepAgentRecords } from "./agents/grants";
import { ALARM_CRON, fireDueAlarms } from "./alarms";
import { deleteExpiredOperationalRecords, recordOperational, retentionCutoff } from "./retention";
import { deleteExpiredSpeech } from "./speech/tts";

export { CompanionRoom } from "./do/companion-room";
export { KitPresence } from "./do/kit-presence";
export { TestCallRoom } from "./do/test-call-room";

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    return handleRequest(request, env);
  },
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    // Every minute: ring the alarms that are due. The daily run below does the retention sweeps.
    if (controller.cron === ALARM_CRON) {
      ctx.waitUntil(fireDueAlarms(env));
      // Once an hour, here and not below: the daily run has no database requests to spare.
      if (new Date(controller.scheduledTime).getUTCMinutes() === 0) ctx.waitUntil(sweepAgentRecords(env));
      return;
    }
    ctx.waitUntil(
      deleteExpiredOperationalRecords(env.CONFIG_DB, Date.now()).then((deleted) =>
        recordOperational(env.CONFIG_DB, "retention_deleted").then(() => deleted),
      ),
    );
    // Cached synthesized speech (owner-authored text only) also expires at 30 days; it is re-synthesized on demand.
    ctx.waitUntil(deleteExpiredSpeech(env, retentionCutoff(Date.now())).catch(() => 0));
    // One budget for both sweeps. The capture sweep spends at most 20 through takeSubrequest.
    // The call log then takes its 3 reserved statements from that same object, so a recording
    // this sweep just closed is already saved or not_saved. A capture failure is reported after the log runs.
    ctx.waitUntil(
      (async () => {
        const now = Date.now();
        const budget = emptySweepBudget();
        let captureError: unknown;
        try {
          await sweepCaptures(env, now, budget);
        } catch (error) {
          captureError = error;
        }
        await sweepCallLogs(env, now, budget);
        if (captureError) throw captureError;
      })(),
    );
  },
} satisfies ExportedHandler<Env>;
