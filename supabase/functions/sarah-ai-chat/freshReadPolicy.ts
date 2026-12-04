const financialTerms = String.raw`(?:رصيد|أرصدة|دين|ديون|عليه|عليها|مستحقات|مستحق|المتبقي|الباقي|الحساب المالي|مالية|مالي|تدقيق مالي|كشف حساب|توزيع الدفعات|تخصيص الدفعات|تحصيل|سدد|سدّد|دفعات|دفعة|مدفوعات|الدفع|دفع|payment history|financial|ledger|allocation|debt|balance)`;

const negatedFinancialMention = new RegExp(
  String.raw`(?<![\p{L}\p{N}_])و?(?:لا|لم|لن|بدون|دون|ليس|ليست|مش|ما\s+(?:بدي|أريد|اريد))(?![\p{L}\p{N}_])\s*(?:(?:تعرض|تظهر|تجيب|تقرأ|تفحص|تسحب|تراجع|تذكر|تدرج|تحسب|تستعرض|اعرض|أعرض|اظهر|أظهر|اذكر|افحص|راجع|احسب|استعرض|عرض|إظهار|اظهار|قراءة|كشف|show|display|include|fetch|read|list)\s+)*(?:(?:أيّ?|كل|كافة)\s+)?(?:(?:بيانات|معلومات|تفاصيل|سجلات|قائمة)\s+(?:عن\s+)?)*(?:ال)?${financialTerms}(?:\s*(?:و|أو|ولا|and|or)\s*(?:ال)?${financialTerms})*`,
  "giu",
);

const positiveIntentText = (value: string): string => value.replace(negatedFinancialMention, " ");

export const freshReadRequirementGroups = (value: string): string[][] => {
  const groups: string[][] = [];
  if (isPhoneDirectoryReadIntent(value)) groups.push(["list_customers_with_phone"]);
  // Name lookup returns at most five candidates; it is not a complete customer directory.
  // Until a dedicated paginated all-customer read exists, block requests that explicitly ask for every customer.
  const allCustomersDirectoryIntent = !isPhoneDirectoryReadIntent(value)
    && /(?:كل|جميع|كافة|كامل|كاملين|all)\s*(?:(?:أسماء|اسماء|قائمة)\s+)?(?:ال)?(?:عملاء|العملاء|زبائن|الزبائن|customers)|(?:قائمة|اعرض|أعرض|هات|جيب|اعطيني|أعطيني|اعطني|أعطني|show|list|give\s+me)\s+(?:كل|جميع|كافة|all)\s+(?:(?:أسماء|اسماء)\s+)?(?:ال)?(?:عملاء|زبائن|customers)/iu.test(value);
  if (allCustomersDirectoryIntent) groups.push(["list_all_customers"]);
  // Ignore explicitly negated financial fields, including phrases such as
  // "لا تعرض أي بيانات مالية". Positive financial intent elsewhere remains authoritative.
  const intentText = positiveIntentText(value);
  const has = (pattern: RegExp) => pattern.test(intentText);
  const pendingListIntent = has(/(?:معلقة|بانتظار|قيد المراجعة|طلبات الدفع|دفعات معلقة|pending payments|pending payment)/iu);
  const historyRequestIntent = has(/(?:طلب سجل|طلبات السجل|طلبات مراجعة السجل|history requests|customer history)/iu);
  const explicitFinancialIntent = has(/(?:رصيد|أرصدة|دين|ديون|عليه|عليها|مستحقات|مستحق|المتبقي|الباقي|الحساب المالي|مالية|مالي|تدقيق مالي|كشف حساب|توزيع الدفعات|تخصيص الدفعات|تحصيل|سدد|سدّد|payment history|financial|ledger|allocation|debt|balance)/iu);
  const paymentHistoryIntent = has(/(?:دفعات العميل|دفعات الزبون|سجل الدفعات|تاريخ الدفعات|مدفوعات العميل|customer payments|payment records)/iu);
  const paymentRecipientSettingsIntent = has(/(?:مستلم الدفع|رقم مستلم|recipient settings)/iu);
  const generalPaymentIntent = !paymentRecipientSettingsIntent && has(/(?:دفعات|دفعة|مدفوعات|الدفع|دفع|payment)/iu);

  if (explicitFinancialIntent || paymentHistoryIntent || (generalPaymentIntent && !pendingListIntent)) {
    const customerScopedFinance = paymentHistoryIntent || generalPaymentIntent || has(/(?:عميل|العميل|العملاء|الزبون|الزبائن|customer|customers)/iu);
    groups.push(customerScopedFinance
      ? ["audit_customer_payment_allocations", "get_customer_financial_summary", "get_customer_financial_history"]
      : ["audit_customer_payment_allocations", "get_financial_summary", "get_customer_financial_summary", "get_customer_financial_history"]);
  }
  if (pendingListIntent) groups.push(["list_pending_payments"]);
  if (!pendingListIntent && !historyRequestIntent && has(/(?:طلبات|الطلب|الطلبات|طلب|تسليم|تم الشحن|قيد الشحن|order|orders|delivery)/iu)) {
    // A customer lookup alone is never evidence that any orders were read.
    groups.push(["get_customer_orders", "get_business_day_orders"]);
  }
  if (has(/(?:أهداف|هدف|الهدف|الأهداف|مكافأة|goal|goals)/iu)) groups.push(["get_goals_overview"]);
  if (has(/(?:عميل|العميل|العملاء|الزبون|الزبائن|customer|customers)/iu)) {
    groups.push(["lookup_customers", "lookup_customer_accounts", "get_customer_profile"]);
  }
  if (has(/(?:بيانات|تفاصيل|سجل|حالة|افحصه|افحصها|افحصهم|تحقق منه|تحقق منها|راجعها|تغير|تغيرت|تغيّر|تغيّرت|تحديث|آخر تحديث|مستجدات|data|details|record|status|inspect|lookup)/iu)) {
    groups.push([
      "lookup_customers", "lookup_customer_accounts", "get_customer_profile", "get_customer_orders",
      "get_business_day_orders", "get_goals_overview", "get_customer_goal_proposal", "get_device_catalog",
      "audit_customer_payment_allocations", "get_financial_summary", "list_pending_payments",
      "get_customer_financial_summary", "get_customer_financial_history", "list_subordinate_admins",
      "get_admin_custom_permissions", "get_admin_audit_logs", "get_business_hours_settings",
      "get_jawwal_pay_recipient", "get_local_sync_status", "get_sarah_ai_provider_settings",
      "test_sarah_ai_provider_connection", "list_customer_history_requests", "list_customers_above_debt_threshold",
    ]);
  }
  if (has(/(?:أدمن|ادمن|مدير|المشرفين|الصلاحيات|صلاحية|حسابات الأدمن|admin|permissions)/iu)) {
    groups.push(["list_subordinate_admins", "get_admin_custom_permissions"]);
  }
  if (has(/(?:سجلات التدقيق|سجل الأدمن|سجل المدير|admin audit|audit logs)/iu)) groups.push(["get_admin_audit_logs"]);
  if (has(/(?:أجهزة|جهاز|الأجهزة|نوع الجهاز|قائمة الأجهزة|device catalog|devices)/iu)) groups.push(["get_device_catalog"]);
  if (historyRequestIntent) groups.push(["list_customer_history_requests"]);
  if (has(/(?:مزامنة|حالة المزامنة|sync status|sync center)/iu)) groups.push(["get_local_sync_status"]);
  if (has(/(?:ساعات العمل|دوام|جوال باي|مستلم الدفع|إعدادات سارة|إعدادات النظام|business hours|settings)/iu)) {
    groups.push(["get_business_hours_settings", "get_jawwal_pay_recipient", "get_sarah_ai_provider_settings"]);
  }
  return groups;
};

export const hasSuccessfulFreshReads = (groups: string[][], successfulNames: ReadonlySet<string>): boolean =>
  groups.every((group) => group.some((name) => successfulNames.has(name)));


/** Narrow routing for explicit customer phone-directory requests only. */
export const isPhoneDirectoryReadIntent = (value: string): boolean => {
  const hasPhoneField = /(?:أرقام?\s*(?:ال)?هواتف|أرقام?\s*(?:ال)?جوالات|أرقام?\s*(?:ال)?موبايلات|هواتف\s*(?:ال)?عملاء|أرقام?\s*التواصل|phone\s*numbers?|customer\s*phones?)/iu.test(value);
  const hasListIntent = /(?:هات|هاتي|اعطيني|أعطيني|اعطني|أعطني|اعرض|أعرض|أظهر|اظهر|جيب|جيبي|قائمة|كل|جميع|كافة|اعرضلي|show|list|get|give\s+me|fetch)/iu.test(value);
  const asksForOneTarget = /(?:رقم\s+(?:هاتف|جوال|موبايل)\s+(?:العميل|الزبون)|رقم\s+فلان|لمن\s+هذا\s+الرقم|who\s+owns|lookup\s+phone)/iu.test(value);
  return hasPhoneField && hasListIntent && !asksForOneTarget;
};
