import { describe, expect, it } from "vitest";
import { freshReadRequirementGroups, hasSuccessfulFreshReads, isPhoneDirectoryReadIntent } from "./freshReadPolicy";

describe("Sarah fresh database read policy", () => {
  it("requires a fresh financial read for payment and balance questions", () => {
    const groups = freshReadRequirementGroups("افحص دفعات العميل ورصيده");
    expect(groups.some((group) => group.includes("audit_customer_payment_allocations"))).toBe(true);
    expect(groups.some((group) => group.includes("lookup_customers"))).toBe(true);
    expect(hasSuccessfulFreshReads(groups, new Set(["audit_customer_payment_allocations", "lookup_customers"]))).toBe(true);
  });


  it("does not let an aggregate global report satisfy a customer-specific financial query", () => {
    const groups = freshReadRequirementGroups("افحص دفعات العميل ورصيده");
    expect(hasSuccessfulFreshReads(groups, new Set(["get_financial_summary", "lookup_customers"]))).toBe(false);
    expect(hasSuccessfulFreshReads(groups, new Set(["get_customer_financial_history", "lookup_customers"]))).toBe(true);
  });

  it("does not accept the aggregate financial summary for a named payment-history lookup", () => {
    const groups = freshReadRequirementGroups("افحص دفعات تجريب");
    expect(hasSuccessfulFreshReads(groups, new Set(["get_financial_summary"]))).toBe(false);
    expect(hasSuccessfulFreshReads(groups, new Set(["audit_customer_payment_allocations"]))).toBe(true);
  });

  it("does not confuse pending-payment lists with full financial audits or order lists", () => {
    const groups = freshReadRequirementGroups("اعرض طلبات الدفع والدفعات المعلقة");
    expect(groups.some((group) => group.includes("list_pending_payments"))).toBe(true);
    expect(groups.some((group) => group.includes("audit_customer_payment_allocations"))).toBe(false);
    expect(groups.some((group) => group.includes("get_customer_orders") || group.includes("get_business_day_orders"))).toBe(false);
    expect(hasSuccessfulFreshReads(groups, new Set(["list_pending_payments"]))).toBe(true);
  });

  it("carries the prior user intent into a referential follow-up without treating prior answers as evidence", () => {
    const groups = freshReadRequirementGroups("افحص دفعات تجريب\nافحصها");
    expect(groups.some((group) => group.includes("audit_customer_payment_allocations"))).toBe(true);
    expect(hasSuccessfulFreshReads(groups, new Set(["get_local_sync_status"]))).toBe(false);
    expect(hasSuccessfulFreshReads(groups, new Set(["audit_customer_payment_allocations"]))).toBe(true);
  });

  it("requires a full audit for customer payment history", () => {
    const groups = freshReadRequirementGroups("افحص دفعات العميل");
    expect(groups.some((group) => group.includes("audit_customer_payment_allocations"))).toBe(true);
  });

  it("never presents five-candidate customer lookup results as a complete all-customer directory", () => {
    const groups = freshReadRequirementGroups("اعرض قائمة كل العملاء");
    expect(groups.some((group) => group.includes("list_all_customers"))).toBe(true);
    const namesOnly = freshReadRequirementGroups("اعطيني كل أسماء العملاء");
    expect(namesOnly.some((group) => group.includes("list_all_customers"))).toBe(true);
    expect(hasSuccessfulFreshReads(groups, new Set(["lookup_customers"]))).toBe(false);
    expect(hasSuccessfulFreshReads(groups, new Set())).toBe(false);
  });

  it("never lets a customer lookup substitute for an actual order read", () => {
    const orderGroups = freshReadRequirementGroups("اعرض طلبات اليوم");
    expect(hasSuccessfulFreshReads(orderGroups, new Set(["lookup_customers"]))).toBe(false);
    expect(hasSuccessfulFreshReads(orderGroups, new Set(["get_business_day_orders"]))).toBe(true);
  });

  it("requires live order and goal reads", () => {
    expect(freshReadRequirementGroups("اعرض طلبات اليوم").some((group) => group.includes("get_business_day_orders") || group.includes("get_customer_orders"))).toBe(true);
    expect(freshReadRequirementGroups("اعرض أهداف العميل").some((group) => group.includes("get_goals_overview"))).toBe(true);
  });

  it("allows a matching domain read to satisfy a generic current-data request", () => {
    const deviceGroups = freshReadRequirementGroups("اعرض تفاصيل قائمة الأجهزة");
    expect(hasSuccessfulFreshReads(deviceGroups, new Set(["get_device_catalog"]))).toBe(true);
    const syncGroups = freshReadRequirementGroups("افحص حالة المزامنة");
    expect(hasSuccessfulFreshReads(syncGroups, new Set(["get_local_sync_status"]))).toBe(true);
    const auditGroups = freshReadRequirementGroups("اعرض سجلات التدقيق للأدمن");
    expect(hasSuccessfulFreshReads(auditGroups, new Set(["get_admin_audit_logs", "list_subordinate_admins"]))).toBe(true);
  });

  it("does not mistake payment-recipient settings for customer payment history", () => {
    const groups = freshReadRequirementGroups("اعرض إعدادات مستلم الدفع");
    expect(groups.some((group) => group.includes("get_business_hours_settings") || group.includes("get_jawwal_pay_recipient"))).toBe(true);
    expect(groups.some((group) => group.includes("audit_customer_payment_allocations"))).toBe(false);
  });

  it("requires fresh reads for history requests and settings", () => {
    const historyGroups = freshReadRequirementGroups("اعرض طلبات مراجعة السجل");
    expect(hasSuccessfulFreshReads(historyGroups, new Set(["list_customer_history_requests"]))).toBe(true);
    const settingsGroups = freshReadRequirementGroups("اعرض ساعات العمل");
    expect(hasSuccessfulFreshReads(settingsGroups, new Set(["get_business_hours_settings"]))).toBe(true);
  });

  it("routes explicit customer phone-directory requests to one dedicated tool", () => {
    expect(isPhoneDirectoryReadIntent("هاتي كل أرقام الهواتف الموجودة عندي في النظام")).toBe(true);
    expect(freshReadRequirementGroups("هاتي كل أرقام الهواتف الموجودة عندي في النظام"))
      .toEqual([["list_customers_with_phone"]]);
    expect(isPhoneDirectoryReadIntent("اعرض أرقام هواتف العملاء")).toBe(true);
    expect(isPhoneDirectoryReadIntent("مين صاحب الرقم 0590000000؟")).toBe(false);
    expect(isPhoneDirectoryReadIntent("اعرض طلبات اليوم")).toBe(false);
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
