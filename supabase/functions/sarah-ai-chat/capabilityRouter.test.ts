import { describe, expect, it } from "vitest";
import { resolveSarahProviderCapabilities } from "./capabilityRouter";

const names = [
  "lookup_customers",
  "get_customer_profile",
  "get_customer_orders",
  "get_customer_financial_summary",
  "get_customer_financial_history",
  "audit_customer_payment_allocations",
  "list_pending_payments",
  "record_and_approve_customer_payment",
  "adjust_customer_finances",
  "repair_customer_payment_allocations",
  "get_device_catalog",
  "get_business_day_orders",
  "create_order_with_items",
  "add_item_to_existing_order",
  "deliver_order_item",
  "cancel_order_item",
  "cancel_order",
  "renumber_day_orders",
  "get_customer_goal_proposal",
  "create_customer_goal",
  "get_goals_overview",
  "list_subordinate_admins",
  "get_admin_custom_permissions",
  "set_admin_permission",
  "get_business_hours_settings",
  "update_business_hours_settings",
  "create_device_type",
  "update_device_type",
  "retire_device_type",
];
const enabled = names.map((name) => ({ name }));

describe("Sarah model-visible capability routing", () => {
  it("keeps a customer account report read-only and exposes the necessary report tools", () => {
    const selected = resolveSarahProviderCapabilities("اعطيني كشف تقرير عن حساب العميل", enabled);
    const selectedNames = selected.map((item) => item.name);
    expect(selectedNames).toContain("lookup_customers");
    expect(selectedNames).toContain("get_customer_orders");
    expect(selectedNames).toContain("get_customer_financial_summary");
    expect(selectedNames).toContain("get_customer_financial_history");
    expect(selectedNames).toContain("audit_customer_payment_allocations");
    expect(selectedNames).not.toContain("record_and_approve_customer_payment");
    expect(selectedNames).not.toContain("adjust_customer_finances");
    expect(selected.length).toBeLessThan(12);
  });

  it("combines order and finance tools for a multi-part request", () => {
    const selected = resolveSarahProviderCapabilities("ضيف طلب للزبون وسجل دفعة نقدية", enabled);
    const selectedNames = selected.map((item) => item.name);
    expect(selectedNames).toContain("create_order_with_items");
    expect(selectedNames).toContain("add_item_to_existing_order");
    expect(selectedNames).toContain("record_and_approve_customer_payment");
    expect(selectedNames).toContain("lookup_customers");
  });

  it("does not send tool schemas for a clearly conversational greeting", () => {
    expect(resolveSarahProviderCapabilities("مرحبا سارة، كيفك اليوم؟", enabled)).toEqual([]);
  });

  it("preserves all enabled tools for an ambiguous operational request", () => {
    expect(resolveSarahProviderCapabilities("نفذي المهمة المركبة حسب التفاصيل السابقة", enabled)).toEqual(enabled);
  });

  it("never adds capabilities outside the live permission-filtered list", () => {
    const permitted = enabled.filter((item) => item.name === "lookup_customers");
    expect(resolveSarahProviderCapabilities("اعطيني كشف حساب عميل", permitted)).toEqual(permitted);
  });
});
