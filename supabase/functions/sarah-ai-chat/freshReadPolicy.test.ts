import { describe, expect, it } from "vitest";
import { freshReadRequirementGroups, hasSuccessfulFreshReads } from "./freshReadPolicy";

describe("Sarah fresh database read policy", () => {
  it("requires a fresh financial read for payment and balance questions", () => {
    const groups = freshReadRequirementGroups("افحص دفعات العميل ورصيده");
    expect(groups.some((group) => group.includes("audit_customer_payment_allocations"))).toBe(true);
    expect(groups.some((group) => group.includes("lookup_customers"))).toBe(true);
  });

  it("does not treat a pending-payment list as a full financial audit", () => {
    const groups = freshReadRequirementGroups("افحص دفعات العميل");
    const financialGroup = groups.find((group) => group.includes("audit_customer_payment_allocations"));
    expect(financialGroup).toBeDefined();
    expect(financialGroup).not.toContain("list_pending_payments");
    expect(freshReadRequirementGroups("اعرض الدفعات المعلقة").some((group) => group.includes("list_pending_payments"))).toBe(true);
  });
  it("requires live order and goal reads", () => {
    expect(freshReadRequirementGroups("اعرض طلبات اليوم").some((group) => group.includes("get_business_day_orders") || group.includes("get_customer_orders"))).toBe(true);
    expect(freshReadRequirementGroups("اعرض أهداف العميل").some((group) => group.includes("get_goals_overview"))).toBe(true);
  });

  it("requires fresh reads for device catalog, history requests, audit logs, and sync status", () => {
    expect(freshReadRequirementGroups("اعرض قائمة الأجهزة").some((group) => group.includes("get_device_catalog"))).toBe(true);
    expect(freshReadRequirementGroups("اعرض طلبات مراجعة السجل").some((group) => group.includes("list_customer_history_requests"))).toBe(true);
    expect(freshReadRequirementGroups("اعرض سجلات التدقيق للأدمن").some((group) => group.includes("get_admin_audit_logs"))).toBe(true);
    expect(freshReadRequirementGroups("افحص حالة المزامنة").some((group) => group.includes("get_local_sync_status"))).toBe(true);
  });
  it("does not force database reads for ordinary conversation", () => {
    expect(freshReadRequirementGroups("مرحبا، كيف حالك؟")).toEqual([]);
  });

  it("fails closed when no required read succeeded in this task", () => {
    const groups = freshReadRequirementGroups("افحص دفعات تجريب");
    expect(hasSuccessfulFreshReads(groups, new Set())).toBe(false);
  });

  it("requires every detected data domain to have a successful read", () => {
    const groups = freshReadRequirementGroups("افحص دفعات العميل وطلباته");
    expect(hasSuccessfulFreshReads(groups, new Set(["lookup_customers", "get_customer_orders"]))).toBe(false);
    expect(hasSuccessfulFreshReads(groups, new Set(["lookup_customers", "get_customer_orders", "audit_customer_payment_allocations"]))).toBe(true);
  });
});