/**
 * Ring group and Cancel ring are off for public DIY and on for the yada-diy-test
 * Worker. Calls, the call log, recordings, and transcript.json ship in both builds.
 *
 * Public builds (`npm run build`, `npm run build:live`) leave this off.
 * `npm run build:test` is Vite mode `diy-test`, which loads the checked-in
 * `.env.diy-test` (`VITE_DIY_EVENT_FEATURES=1`). That mode is not Vitest's
 * mode, so unit tests do not pick the file up. This is a dashboard flag only.
 * It does not change the Worker.
 */
export const EVENT_FEATURES_BUILD =
  import.meta.env.VITE_DIY_EVENT_FEATURES === "1" || import.meta.env.VITE_DIY_EVENT_FEATURES === "true";

/** Folded into the bundle. The bundle check looks for this exact text. */
export const eventFeaturesMarker: "yy-event-features:on" | "yy-event-features:off" = EVENT_FEATURES_BUILD
  ? "yy-event-features:on"
  : "yy-event-features:off";

let override: boolean | null = null;

export function eventFeaturesEnabled(): boolean {
  // Vitest keeps a runtime override. A dashboard build folds this branch away,
  // so a public bundle does not keep Ring group or Cancel ring. Calls stay.
  if (import.meta.env.VITEST && override !== null) return override;
  return EVENT_FEATURES_BUILD;
}

/**
 * Tests pin the flag. A production page never calls this, so the public
 * default stays off unless the build is `npm run build:test`.
 */
export function setEventFeaturesForTest(enabled: boolean | null): void {
  override = enabled;
}
