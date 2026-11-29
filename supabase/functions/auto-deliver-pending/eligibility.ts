const PALESTINE_TIME_ZONE = "Asia/Gaza";
const AUTO_DELIVERY_CUTOFF_HOUR = 17;

/**
 * Automatic delivery is reserved for items created before 17:00 Palestine time.
 * Items created at or after 17:00 stay in CHARGING until an admin delivers them.
 * Evaluate each item's own creation timestamp so a later cron run cannot pick up
 * an after-hours item the following morning.
 */
export function isEligibleForAutomaticDelivery(createdAt: string | null | undefined): boolean {
  if (!createdAt) return false;
  const timestamp = new Date(createdAt);
  if (!Number.isFinite(timestamp.getTime())) return false;

  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: PALESTINE_TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(timestamp);
  const hour = Number(parts.find((part) => part.type === "hour")?.value);
  return Number.isInteger(hour) && hour < AUTO_DELIVERY_CUTOFF_HOUR;
}
