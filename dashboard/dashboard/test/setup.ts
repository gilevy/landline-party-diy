import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";
import { forgetAddedTickersForTest } from "@/components/quiet-mark";
import { setEventFeaturesForTest } from "@/config/event-features";

// This suite turns the event flag on so the ring coverage still runs. Calls ship
// either way. Flag-off tests set the flag false themselves.
setEventFeaturesForTest(true);

afterEach(() => {
  cleanup();
  setEventFeaturesForTest(true);
  forgetAddedTickersForTest();
});
