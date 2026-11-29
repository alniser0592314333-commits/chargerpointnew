import { assertEquals } from "jsr:@std/assert@1";
import { isEligibleForAutomaticDelivery } from "./eligibility.ts";

Deno.test("item created before 17:00 Palestine time remains eligible for automatic delivery", () => {
  assertEquals(isEligibleForAutomaticDelivery("2026-11-29T14:59:00.000Z"), true); // 16:59 in Gaza
});

Deno.test("item created exactly at 17:00 Palestine time is not auto-delivered", () => {
  assertEquals(isEligibleForAutomaticDelivery("2026-11-29T15:00:00.000Z"), false); // 17:00 in Gaza
});

Deno.test("item created after 17:00 remains excluded even on later days", () => {
  assertEquals(isEligibleForAutomaticDelivery("2026-11-29T20:30:00.000Z"), false); // 22:30 in Gaza
});

Deno.test("an after-hours item is not made eligible by a later cron run", () => {
  // Eligibility is derived from the item's creation time, never the current run time.
  assertEquals(isEligibleForAutomaticDelivery("2026-11-29T15:01:00.000Z"), false);
});

Deno.test("missing or invalid creation timestamps fail closed", () => {
  assertEquals(isEligibleForAutomaticDelivery(null), false);
  assertEquals(isEligibleForAutomaticDelivery("not-a-timestamp"), false);
});
