type SarahCapabilityLike = { name: string };

const CUSTOMER_REPORT_CAPABILITIES = [
  "lookup_customers",
  "get_customer_profile",
  "get_customer_orders",
  "get_customer_financial_summary",
  "get_customer_financial_history",
  "audit_customer_payment_allocations",
  "get_customer_account_statement",
  "list_pending_payments",
];

const ORDER_READ_CAPABILITIES = [
  "lookup_customers",
  "get_customer_profile",
  "get_customer_orders",
  "get_device_catalog",
  "get_business_day_orders",
];

const ORDER_CREATE_CAPABILITIES = [
  "create_order_with_items",
  "create_orders_batch",
  "add_item_to_existing_order",
];

const ORDER_EDIT_CAPABILITIES = [
  "get_customer_orders",
  "add_item_to_existing_order",
  "add_order_items_batch",
  "deliver_order_item",
  "cancel_order_item",
  "cancel_order",
  "renumber_day_orders",
];

const FINANCE_READ_CAPABILITIES = [
  "get_financial_summary",
  "get_customer_financial_summary",
  "get_customer_financial_history",
  "audit_customer_payment_allocations",
  "get_customer_account_statement",
  "list_pending_payments",
  "list_customers_above_debt_threshold",
];

const FINANCE_PAYMENT_WRITE_CAPABILITIES = ["record_and_approve_customer_payment"];
const FINANCE_APPROVAL_CAPABILITIES = ["approve_payment_submission", "reject_payment_submission"];
const FINANCE_ADJUST_CAPABILITIES = ["adjust_customer_finances"];
const FINANCE_REPAIR_CAPABILITIES = ["repair_customer_payment_allocations"];

const GOAL_READ_CAPABILITIES = ["get_customer_goal_proposal", "get_goals_overview"];
const GOAL_WRITE_CAPABILITIES = [
  "create_customer_goal",
  "approve_goal_request",
  "reject_goal_request",
  "update_customer_goal",
  "cancel_customer_goal",
  "review_goal_cancellation",
];

const ADMIN_READ_CAPABILITIES = [
  "list_subordinate_admins",
  "get_admin_custom_permissions",
  "get_admin_audit_logs",
];
const ADMIN_WRITE_CAPABILITIES = ["set_admin_permission", "suspend_admin", "activate_admin"];

const DEVICE_READ_CAPABILITIES = ["get_device_catalog"];
const DEVICE_WRITE_CAPABILITIES = ["create_device_type", "update_device_type", "retire_device_type"];

const CUSTOMER_WRITE_CAPABILITIES = [
  "lookup_customers",
  "lookup_customer_accounts",
  "create_customer",
  "update_customer_profile",
  "update_customer_protected_settings",
  "set_customer_active_status",
];

const SETTINGS_READ_CAPABILITIES = [
  "get_business_hours_settings",
  "get_jawwal_pay_recipient",
  "get_sarah_ai_provider_settings",
];
const SETTINGS_WRITE_CAPABILITIES = [
  "update_business_hours_settings",
  "update_jawwal_pay_recipient",
  "update_sarah_ai_provider_settings",
  "test_sarah_ai_provider_connection",
  "clear_sarah_ai_provider_settings",
];

const PHONE_READ_CAPABILITIES = ["lookup_customers", "list_customers_with_phone"];
const SMS_WRITE_CAPABILITIES = ["send_sms"];

const SYNC_CAPABILITIES = [
  "get_local_sync_status",
  "request_manual_sync",
];

const normalizeSarahIntentText = (value: string): string =>
  value.normalize("NFKC")
    .toLowerCase()
    .replace(/[ًٌٍَُِّْٰـ]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/\s+/g, " ")
    .trim();

/**
 * Narrow the model-visible tool declarations to the user's likely task domain.
 * The full permission-filtered list remains the server execution allowlist.
 * Ambiguous operational requests retain every enabled capability.
 */
export const resolveSarahProviderCapabilities = <T extends SarahCapabilityLike>(
  userText: string,
  enabledCapabilities: T[],
): T[] => {
  const text = normalizeSarahIntentText(userText);
  const selected = new Set<string>();
  const has = (pattern: RegExp) => pattern.test(text);
  const customerContext = has(/عميل|زبون|حساب|customer|client/);
  const reportIntent = has(/كشف|تقرير|حساب|رصيد|مديون|دفعات|مدفوعات|حركه|financial report|account report/);
  const singleCustomerStatementIntent = customerContext
    && has(/كشف حساب|account statement|customer statement/)
    && !has(/كل العملاء|جميع العملاء|كل الزبائن|جميع الزبائن|all customers|global scan/);
  const orderIntent = has(/طلب|طلبات|اوردر|order|شحن|جهاز/)
    || (has(/جوال|موبايل|هاتف|phone|mobile/) && has(/اضف|اضيف|ضيف|سجل|اعمل|انشئ|create|add|edit|update/));
  const financeIntent = has(/دفع|دفعه|دفعات|سداد|رصيد|مديون|محفظه|تحويل|خصم|زياده|مبلغ|شيكل|payment|balance|debt|finance/);
  const writeIntent = has(/اضف|اضيف|ضيف|سجل|اعمل|انشئ|عدل|تعديل|صحح|تصحيح|وافق|اعتمد|ارفض|الغ|الغاء|احذف|حذف|سلم|تسليم|وزع|اصلاح|زود|خصم|create|add|edit|update|approve|reject|cancel|delete|deliver|repair/);

  if (customerContext && reportIntent) {
    if (singleCustomerStatementIntent) {
      selected.add("lookup_customers");
      selected.add("get_customer_account_statement");
    } else {
      CUSTOMER_REPORT_CAPABILITIES.forEach((name) => selected.add(name));
      FINANCE_READ_CAPABILITIES.forEach((name) => selected.add(name));
    }
  }

  if (orderIntent) {
    ORDER_READ_CAPABILITIES.forEach((name) => selected.add(name));
    if (writeIntent) {
      ORDER_CREATE_CAPABILITIES.forEach((name) => selected.add(name));
      ORDER_EDIT_CAPABILITIES.forEach((name) => selected.add(name));
    }
  }

  if (financeIntent) {
    if (!singleCustomerStatementIntent) {
      FINANCE_READ_CAPABILITIES.forEach((name) => selected.add(name));
    }
    selected.add("lookup_customers");
    if (has(/سجل|اضف|اضيف|ضيف|ادخل|اعمل|record|add payment/)) {
      FINANCE_PAYMENT_WRITE_CAPABILITIES.forEach((name) => selected.add(name));
    }
    if (has(/وافق|اعتمد|ارفض|رفض|approve|reject/)) {
      FINANCE_APPROVAL_CAPABILITIES.forEach((name) => selected.add(name));
    }
    if (has(/خصم|زود|زياده|عدل رصيد|تصحيح رصيد|adjust balance/)) {
      FINANCE_ADJUST_CAPABILITIES.forEach((name) => selected.add(name));
    }
    if (has(/توزيع|اعاده توزيع|اصلاح توزيع|repair allocation/)) {
      FINANCE_REPAIR_CAPABILITIES.forEach((name) => selected.add(name));
    }
  }

  if (has(/هدف|اهداف|مكافاه|مكافأة|goal|bonus/)) {
    GOAL_READ_CAPABILITIES.forEach((name) => selected.add(name));
    selected.add("lookup_customers");
    if (writeIntent) GOAL_WRITE_CAPABILITIES.forEach((name) => selected.add(name));
  }

  if (has(/رقم الهاتف|رقم جوال|ارقام جوال|ارقام جوالات|ارقام العملاء|ارقام الزبائن|ارسال رساله|ارسل رساله|رساله نصيه|sms|phone number|send text/)) {
    PHONE_READ_CAPABILITIES.forEach((name) => selected.add(name));
    if (has(/ارسال رساله|ارسل رساله|رساله نصيه|sms|send text/)) {
      SMS_WRITE_CAPABILITIES.forEach((name) => selected.add(name));
    }
  }

  if (has(/مزامنه|زامن|مزامنة|sync/)) {
    SYNC_CAPABILITIES.forEach((name) => selected.add(name));
  }

  if (has(/مدير|مشرف|صلاحيات|صلاحية|صلاحيه|حساب اداري|admin|permission/)) {
    ADMIN_READ_CAPABILITIES.forEach((name) => selected.add(name));
    if (has(/عدل|غير|امنح|اسحب|عطل|فعل|علق|set permission|suspend|activate|change permission/)) {
      ADMIN_WRITE_CAPABILITIES.forEach((name) => selected.add(name));
    }
  }

  if (has(/كتالوج|نوع جهاز|تسعيره|تسعيرة|سعر الجهاز|سعر|بكم|شاحن|شواحن|device catalog|device type|catalog/)) {
    DEVICE_READ_CAPABILITIES.forEach((name) => selected.add(name));
    if (has(/انشئ|اضف نوع|ضيف نوع|عدل نوع|تقاعد|احذف نوع|create device|update device|retire device/)) {
      DEVICE_WRITE_CAPABILITIES.forEach((name) => selected.add(name));
    }
  }

  if (has(/ساعات العمل|دوام|جوال باي|مستلم التحويل|اعدادات ساره|مزود الذكاء|gemini settings|provider settings/)) {
    SETTINGS_READ_CAPABILITIES.forEach((name) => selected.add(name));
    if (has(/عدل|غير|حدث|اختبر|امسح|احذف|update|test|clear/)) {
      SETTINGS_WRITE_CAPABILITIES.forEach((name) => selected.add(name));
    }
  }

  if (has(/انشاء عميل|اضف عميل|ضيف عميل|تعديل بيانات عميل|تعطيل عميل|تفعيل عميل|customer profile/)) {
    CUSTOMER_WRITE_CAPABILITIES.forEach((name) => selected.add(name));
  }

  if (selected.size > 0) {
    return enabledCapabilities.filter((capability) => selected.has(capability.name));
  }

  // Clearly conversational messages do not need 58 tool schemas. Unknown
  // operational requests deliberately keep the full enabled capability set.
  const hasBusinessDomain = has(/عميل|زبون|حساب|طلب|اوردر|جهاز|شحن|دفع|دفعة|رصيد|مديون|محفظة|تحويل|هدف|مكافأة|مدير|مشرف|صلاحية|كتالوج|تسعيرة|ساعات العمل|جوال باي|admin|customer|order|payment|balance|goal|device|finance|sync|مزامنة/);
  const hasActionVerb = has(/اضف|اضيف|ضيف|سجل|اعمل|انشئ|عدل|صحح|وافق|اعتمد|ارفض|الغ|احذف|سلم|وزع|ارفع|نزّل|نفذ|شغل|حدث|create|add|edit|update|approve|reject|cancel|delete|deliver|run|sync/);
  if (!hasBusinessDomain && !hasActionVerb) return [];
  return enabledCapabilities;
};
