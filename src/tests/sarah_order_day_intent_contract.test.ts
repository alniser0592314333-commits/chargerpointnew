import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const registry = readFileSync("supabase/functions/sarah-ai-chat/capabilityRegistry.ts", "utf8");
const gateway = readFileSync("supabase/functions/sarah-ai-chat/index.ts", "utf8");
const migration = readFileSync("supabase/migrations/20261203090000_sarah_ai_order_day_routing_and_secure_reopen.sql", "utf8");
const timezoneFix = readFileSync("supabase/migrations/20261217090000_sarah_ai_order_day_gaza_timezone.sql", "utf8");

describe("Sarah order day selection and duplicate-order prevention", () => {
  it("requires a customer order read before create and directs existing same-day orders to item addition", () => {
    expect(registry).toContain('create_order_with_items: ["lookup_customers", "get_customer_orders", "get_business_day_orders", "get_device_catalog"]');
    const create = registry.slice(registry.indexOf('name: "create_order_with_items"'), registry.indexOf('name: "create_orders_batch"'));
    expect(create).toContain("NEVER call this create capability");
    expect(create).toContain("add_item_to_existing_order");
    expect(create).toContain("business_date");
    expect(migration).toContain("p_business_date date");
    expect(migration).toContain("sarah_ai_get_customer_orders(text,text,integer,date)");
  });
  it("uses trusted current day by default and passes explicit date only when the user specified one", () => {
    const create = gateway.slice(gateway.indexOf('toolName === "create_order_with_items"'), gateway.indexOf('toolName === "lookup_customer_accounts"'));
    expect(create).toContain("explicitDateInRequest ? safeText(rawBusinessDate, 10) : null");
    expect(create).toContain("p_business_date: businessDate");
    expect(gateway).toContain("\\d{1,2}[/-]\\d{1,2}");
  });
  it("filters the customer order read to the exact target day, defaulting to Palestine today for implicit new orders", () => {
    expect(gateway).toContain("const isOrderCreationRequest =");
    expect(gateway).toContain("جهاز|جوال|هاتف|موبايل|آيفون");
    expect(gateway).toContain("isOrderCreationRequest ? palestineBusinessDate : null");
    expect(gateway).toContain('timeZone: "Asia/Gaza"');
    expect(gateway).not.toContain('timeZone: "Asia/Jerusalem"');
    expect(registry).toContain("otherwise pass today's Palestine business date");
    expect(migration).toContain("v_date_marker text := 'v_day_date:=(now() AT TIME ZONE ''Asia/Jerusalem'')::date;'");
    expect(timezoneFix).toContain("replace(v_definition, 'Asia/Jerusalem', 'Asia/Gaza')");
    expect(timezoneFix).toContain("Asia/Gaza");
  });
  it("requires secure confirmation for delivered-order additions and Super Admin to reopen closed days", () => {
    expect(registry).toContain('return args.requires_bin_confirmation === true');
    expect(registry).toContain('"create_order_with_items","add_item_to_existing_order"');
    expect(migration).toContain("public.admin_set_business_day_status(v_day_id,false,p_bin)");
    expect(migration).toContain("public.verify_admin_bin(p_bin)");
    expect(migration).toContain("BIN_REQUIRED");
    expect(migration).toContain("business_day_is_closed");
    expect(migration).toContain("OR v_day_closed IS TRUE OR v_day_status IS DISTINCT FROM 'OPEN'");
    expect(migration).toContain("PERFORM public.admin_set_business_day_status(v_day_id,false,p_bin)");
    expect(migration).toContain("Business day did not reopen successfully");
    expect(migration).toContain("SELECT bd.is_closed,bd.status INTO v_day_closed,v_day_status");
    expect(migration).toContain("ADDED_TO_EXISTING_ORDER");
    expect(migration).toContain("target_day.business_date = p_business_date");
    expect(migration).toContain("public.verify_admin_bin(p_bin)");
  });
  it("shows a clear secure BIN prompt when the database requires confirmation", () => {
    const chatPage = readFileSync("src/components/pages/SarahChatPage.tsx", "utf8");
    expect(chatPage).toContain('code === "BIN_CONFIRMATION_REQUIRED" || code === "BIN_REQUIRED"');
    expect(chatPage).toContain("نافذة التأكيد الآمنة");
  });
  it("does not persist BIN in the create-order idempotency payload", () => {
    const payload = migration.slice(migration.indexOf("v_payload_marker"), migration.indexOf("v_closed_marker"));
    expect(payload).not.toContain("p_bin");
    expect(migration).toContain("'business_date'',p_business_date");
  });
});
