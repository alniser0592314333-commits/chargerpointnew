export const freshReadRequirementGroups = (value: string): string[][] => {
  const groups: string[][] = [];
  const has = (pattern: RegExp) => pattern.test(value);
  if (has(/(?:رصيد|أرصدة|دفعات|دفعة|دفع|مدفوعات|المدفوعات|دين|ديون|عليه|عليها|مستحقات|مستحق|المتبقي|الباقي|الحساب|مالية|مالي|تدقيق مالي|كشف حساب|توزيع الدفعات|تحصيل|سدد|سدّد|payment|balance|financial|ledger|allocation|debt)/iu)) {
    groups.push(["audit_customer_payment_allocations", "get_financial_summary", "get_customer_financial_summary", "get_customer_financial_history"]);
  }
  if (has(/(?:معلقة|بانتظار|قيد المراجعة|طلبات الدفع|دفعات معلقة|pending payments|pending payment)/iu)) groups.push(["list_pending_payments"]);\n  if (has(/(?:طلبات|الطلب|الطلبات|طلب|تسليم|تم الشحن|قيد الشحن|order|orders|delivery)/iu)) {
    groups.push(["get_customer_orders", "get_business_day_orders", "lookup_customers"]);
  }
  if (has(/(?:أهداف|هدف|الهدف|الأهداف|مكافأة|goal|goals)/iu)) groups.push(["get_goals_overview"]);
  if (has(/(?:عميل|العميل|العملاء|الزبون|الزبائن|customer|customers)/iu)) groups.push(["lookup_customers", "lookup_customer_accounts", "get_customer_profile"]);
  if (has(/(?:بيانات|تفاصيل|سجل|حالة|اعرض|افحص|تحقق|ابحث|data|details|record|status|inspect|lookup)/iu)) groups.push(["lookup_customers", "lookup_customer_accounts", "get_customer_profile", "get_customer_orders", "get_goals_overview"]);
  if (has(/(?:أدمن|ادمن|مدير|المشرفين|الصلاحيات|صلاحية|حسابات الأدمن|admin|permissions)/iu)) groups.push(["list_subordinate_admins", "get_admin_custom_permissions"]);\n  if (has(/(?:سجلات التدقيق|سجل الأدمن|سجل المدير|admin audit|audit logs)/iu)) groups.push(["get_admin_audit_logs"]);\n  if (has(/(?:أجهزة|جهاز|الأجهزة|نوع الجهاز|قائمة الأجهزة|device catalog|devices)/iu)) groups.push(["get_device_catalog"]);\n  if (has(/(?:طلب سجل|طلبات السجل|طلبات مراجعة السجل|history requests|customer history)/iu)) groups.push(["list_customer_history_requests"]);\n  if (has(/(?:مزامنة|حالة المزامنة|sync status|sync center)/iu)) groups.push(["get_local_sync_status"]);
  if (has(/(?:ساعات العمل|دوام|جوال باي|مستلم الدفع|إعدادات سارة|إعدادات النظام|business hours|settings)/iu)) groups.push(["get_business_hours_settings", "get_jawwal_pay_recipient", "get_sarah_ai_provider_settings"]);
  return groups;
};

export const hasSuccessfulFreshReads = (groups: string[][], successfulNames: ReadonlySet<string>): boolean =>
  groups.every((group) => group.some((name) => successfulNames.has(name)));