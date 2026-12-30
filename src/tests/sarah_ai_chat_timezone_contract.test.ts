import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const gateway = readFileSync("supabase/functions/sarah-ai-chat/index.ts", "utf8");
const businessHours = readFileSync("src/services/businessHoursService.ts", "utf8");

describe("Sarah business date timezone contract", () => {
  it("derives the server-side business date using the canonical Gaza timezone", () => {
    expect(gateway).toContain('timeZone: "Asia/Gaza"');
    expect(gateway).toContain("Authoritative Palestine local date (Asia/Gaza):");
    expect(gateway).not.toContain("Asia/Jerusalem");
  });

  it("keeps the application business clock anchored to the same timezone", () => {
    expect(businessHours).toContain("export const BUSINESS_TIME_ZONE = 'Asia/Gaza'");
  });
});
