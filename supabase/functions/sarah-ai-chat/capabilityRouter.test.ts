import { describe, expect, it } from "vitest";
import { resolveSarahProviderCapabilities } from "./capabilityRouter";

const names = [
  "lookup_customers",
  "list_customers_with_phone",
  "send_sms",
  "get_local_sync_status",
  "request_manual_sync",
  "get_customer_profile",
  "get_customer_orders",
  "get_customer_financial_summary",
  "get_customer_financial_history",
  "audit_customer_payment_allocations",
  "get_customer_account_statement",
  "list_pending_payments",
  "record_and_approve_customer_payment",
  "adjust_customer_finances",
  "repair_customer_payment_allocations",
  "get_device_catalog",
  "get_business_day_orders",
  "create_order_with_items",
  "create_orders_batch",
  "add_item_to_existing_order",
  "add_order_items_batch",
  "deliver_order_item",
  "cancel_order_item",
  "cancel_order",
  "renumber_day_orders",
  "get_customer_goal_proposal",
  "create_customer_goal",
  "update_customer_goal",
  "get_goals_overview",
  "list_subordinate_admins",
  "get_admin_custom_permissions",
  "get_admin_audit_logs",
  "set_admin_permission",
  "suspend_admin",
  "activate_admin",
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

  it("routes a single-customer account statement through one financial read", () => {
    const selectedNames = resolveSarahProviderCapabilities("اعمل كشف حساب لمحمد", enabled)
      .map((item) => item.name);
    expect(selectedNames).toContain("lookup_customers");
    expect(selectedNames).toContain("get_customer_account_statement");
    expect(selectedNames).not.toContain("get_customer_financial_summary");
    expect(selectedNames).not.toContain("get_customer_financial_history");
    expect(selectedNames).not.toContain("audit_customer_payment_allocations");
    expect(selectedNames).not.toContain("list_pending_payments");
  });

  it("exposes batch order creation when one message targets multiple customers", () => {
    const selectedNames = resolveSarahProviderCapabilities(
      "اضيفي جوال لمحمد وجوالين لختام",
      enabled,
    ).map((item) => item.name);
    expect(selectedNames).toContain("lookup_customers");
    expect(selectedNames).toContain("get_device_catalog");
    expect(selectedNames).toContain("create_orders_batch");
  });

  it("exposes the existing-order item batch for edits across customer orders", () => {
    const selectedNames = resolveSarahProviderCapabilities(
      "ضيفي جوال على طلب محمد وجوال على طلب ختام",
      enabled,
    ).map((item) => item.name);
    expect(selectedNames).toContain("lookup_customers");
    expect(selectedNames).toContain("get_customer_orders");
    expect(selectedNames).toContain("get_device_catalog");
    expect(selectedNames).toContain("add_order_items_batch");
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

  it("keeps admin permission lookups read-only unless a change is requested", () => {
    const selected = resolveSarahProviderCapabilities("اعرض صلاحيات المدير وسجل تدقيقه", enabled).map((item) => item.name);
    expect(selected).toContain("get_admin_custom_permissions");
    expect(selected).toContain("get_admin_audit_logs");
    expect(selected).not.toContain("set_admin_permission");
    expect(selected).not.toContain("suspend_admin");
  });

  it("keeps goal overview requests read-only", () => {
    const selected = resolveSarahProviderCapabilities("اعرض أهداف العميل", enabled).map((item) => item.name);
    expect(selected).toContain("get_customer_goal_proposal");
    expect(selected).toContain("get_goals_overview");
    expect(selected).not.toContain("create_customer_goal");
    expect(selected).not.toContain("update_customer_goal");
  });

  it("selects phone-directory tools without exposing SMS sending unless requested", () => {
    const selected = resolveSarahProviderCapabilities("اعطيني ارقام جوالات العملاء", enabled).map((item) => item.name);
    expect(selected).toContain("list_customers_with_phone");
    expect(selected).not.toContain("send_sms");
  });

  it("selects sync tools for an explicit synchronization request", () => {
    const selected = resolveSarahProviderCapabilities("نفذي مزامنة الآن", enabled).map((item) => item.name);
    expect(selected).toContain("get_local_sync_status");
    expect(selected).toContain("request_manual_sync");
  });
});
