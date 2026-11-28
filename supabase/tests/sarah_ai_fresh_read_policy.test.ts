import { describe, expect, it } from "vitest";
import { freshReadRequirementGroups } from "../functions/sarah-ai-chat/freshReadPolicy.ts";

const hasFinancialRead = (groups: string[][]) =>
  groups.some((group) => group.some((name) =>
    name === "audit_customer_payment_allocations"
    || name === "get_customer_financial_summary"
    || name === "get_customer_financial_history"
    || name === "get_financial_summary"
  ));

describe("Sarah fresh-read intent policy", () => {
  it("does not require financial reads for explicitly negated financial mentions", () => {
    const groups = freshReadRequirementGroups(
      "ابحث عن العميل تجريب، واعرض الاسم ورمز العميل فقط، ولا تعرض الرصيد أو المدفوعات ولا تنفذ أي تعديل.",
    );

    expect(groups).toEqual([["lookup_customers", "lookup_customer_accounts", "get_customer_profile"]]);
    expect(hasFinancialRead(groups)).toBe(false);
  });

  it("does not treat 'لا تعرض أي بيانات مالية' as a positive finance request", () => {
    const groups = freshReadRequirementGroups(
      "ابحث عن العميل الذي رمز العميل الخاص به 7210 فقط، واعرض اسمه ورمزه فقط. لا تبحث بأجزاء الاسم ولا تعرض أي بيانات مالية.",
    );

    expect(groups).toEqual([["lookup_customers", "lookup_customer_accounts", "get_customer_profile"]]);
    expect(hasFinancialRead(groups)).toBe(false);
  });

  it("still requires financial reads when the user positively asks for a balance", () => {
    const groups = freshReadRequirementGroups("اعرض رصيد العميل تجريب.");

    expect(hasFinancialRead(groups)).toBe(true);
  });

  it("preserves positive financial intent when another financial field is negated", () => {
    const groups = freshReadRequirementGroups("اعرض رصيد العميل، ولا تعرض مدفوعاته.");

    expect(hasFinancialRead(groups)).toBe(true);
  });

  it("does not let a negated payment list trigger payment-history reads", () => {
    const groups = freshReadRequirementGroups("ابحث عن العميل، ولا تعرض الدفعات أو المدفوعات.");

    expect(hasFinancialRead(groups)).toBe(false);
  });
});
