import { describe, expect, it } from "vitest";
import { formatSarahFastReadAnswer, resolveSarahFastReadRoute } from "./fastReadRouter";

describe("Sarah deterministic fast-read router", () => {
  it("routes only the known phone directory request to its bounded read", () => {
    expect(resolveSarahFastReadRoute("هاتي كل أرقام الهواتف الموجودة عندي في النظام")?.capability)
      .toBe("list_customers_with_phone");
  });

  it("routes an explicit device catalog read without sending all tools to Gemini", () => {
    expect(resolveSarahFastReadRoute("اعرض قائمة الأجهزة الموجودة عندي")?.capability).toBe("get_device_catalog");
  });

  it("routes an explicit today-orders read using a trusted-date placeholder", () => {
    expect(resolveSarahFastReadRoute("اعرض طلبات اليوم")).toEqual({
      route: "today_orders",
      capability: "get_business_day_orders",
      args: { business_date: "__TRUSTED_TODAY__" },
    });
  });

  it("routes pending-payment, business-hours, and recipient reads", () => {
    expect(resolveSarahFastReadRoute("اعرض الدفعات المعلقة")?.capability).toBe("list_pending_payments");
    expect(resolveSarahFastReadRoute("شو ساعات العمل الحالية؟")?.capability).toBe("get_business_hours_settings");
    expect(resolveSarahFastReadRoute("هات رقم مستلم جوال باي")?.capability).toBe("get_jawwal_pay_recipient");
  });

  it("falls back to Gemini for writes, compound requests, and ambiguous requests", () => {
    expect(resolveSarahFastReadRoute("اعرض الأجهزة وعدل سعر شاومي")).toBeNull();
    expect(resolveSarahFastReadRoute("أضف طلباً لأحمد")).toBeNull();
    expect(resolveSarahFastReadRoute("احكيلي عن الأجهزة")).toBeNull();
    expect(resolveSarahFastReadRoute("اعرض طلبات اليوم ودفعات اليوم")).toBeNull();
    expect(resolveSarahFastReadRoute("اعرض الدفعات المعلقة وسددها")).toBeNull();
    expect(resolveSarahFastReadRoute("اعرض الملخص المالي وحوّل 20")).toBeNull();
    expect(resolveSarahFastReadRoute("show pending payments and pay them")).toBeNull();
  });

  it("formats the aggregate financial summary with its actual sign and database timestamp", () => {
    const route = resolveSarahFastReadRoute("اعرض الملخص المالي")!;
    expect(route.capability).toBe("get_financial_summary");
    const answer = formatSarahFastReadAnswer(route, {
      totalLedgerRecords: 12,
      netBalanceMinor: -12345,
      generatedAt: "2026-11-30T09:00:00Z",
    });
    expect(answer).toContain("عدد قيود الدفتر المالي: 12");
    expect(answer).toContain("صافي رصيد الدفتر: -₪123.45");
    expect(answer).toContain("2026-11-30T09:00:00Z");
    const incomplete = formatSarahFastReadAnswer(route, { netBalanceMinor: 0 });
    expect(incomplete).toContain("تعذر الحصول على ملخص مالي مكتمل وموثوق");
  });

  it("formats device data only from the returned database rows", () => {
    const route = resolveSarahFastReadRoute("اعرض قائمة الأجهزة الموجودة")!;
    const answer = formatSarahFastReadAnswer(route, {
      ok: true,
      count: 1,
      devices: [{ name_ar: "شاومي", base_price_minor: 500, device_type_id: "internal-id" }],
    });
    expect(answer).toContain("شاومي");
    expect(answer).toContain("₪5.00");
    expect(answer).not.toContain("internal-id");
  });

  it("preserves the database order display number instead of substituting a row index", () => {
    const route = resolveSarahFastReadRoute("اعرض طلبات اليوم")!;
    const answer = formatSarahFastReadAnswer(route, {
      found: true,
      business_date: "2026-11-30",
      order_count: 1,
      orders: [{ display_number: 42, customer_name: "أحمد", item_count: 2, status: "SHIPPING" }],
    });
    expect(answer).toContain("42. أحمد");
  });

  it("never invents a human-readable order number from the row position", () => {
    const route = resolveSarahFastReadRoute("اعرض طلبات اليوم")!;
    const answer = formatSarahFastReadAnswer(route, {
      found: true,
      business_date: "2026-11-30",
      order_count: 1,
      orders: [{ customer_name: "أحمد", item_count: 1, status: "SHIPPING" }],
    });
    expect(answer).toContain("رقم غير متاح. أحمد");
    expect(answer).not.toContain("1. أحمد");
  });

  it("does not convert missing order totals or item counts into zero", () => {
    const route = resolveSarahFastReadRoute("اعرض طلبات اليوم")!;
    const answer = formatSarahFastReadAnswer(route, {
      found: true,
      business_date: "2026-11-30",
      orders: [{ customer_name: "أحمد", status: "SHIPPING" }],
    });
    expect(answer).toContain("عدد الطلبات غير متاح");
    expect(answer).toContain("عدد العناصر غير متاح");
    expect(answer).not.toContain("0 طلب");
    expect(answer).not.toContain("0 عناصر");
  });

  it("formats missing days and empty pending-payment lists truthfully", () => {
    const orders = resolveSarahFastReadRoute("اعرض طلبات اليوم")!;
    expect(formatSarahFastReadAnswer(orders, { found: false, business_date: "2026-11-30", orders: [] }))
      .toContain("لا يوجد يوم عمل مسجل");
    const payments = resolveSarahFastReadRoute("اعرض الدفعات المعلقة")!;
    expect(formatSarahFastReadAnswer(payments, [])).toContain("لا توجد دفعات معلقة");
  });
});
