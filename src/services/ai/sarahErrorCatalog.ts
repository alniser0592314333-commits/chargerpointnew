export type SarahExecutionOutcome =
  | "NOT_STARTED"
  | "NOT_EXECUTED"
  | "CONFIRMED_SUCCEEDED"
  | "UNKNOWN";

export type SarahErrorCategory =
  | "INPUT"
  | "AUTHENTICATION"
  | "PERMISSION"
  | "DATA_INTEGRITY"
  | "CONFLICT"
  | "PROVIDER"
  | "TRANSPORT"
  | "SECURITY_CONFIRMATION"
  | "LOCAL_DEVICE"
  | "INTERNAL"
  | "UNKNOWN";

export type SarahErrorDefinition = {
  code: string;
  message: string;
  category: SarahErrorCategory;
  retryable: boolean;
  executionOutcome: SarahExecutionOutcome;
  nextAction: string;
};

export const SARAH_ERROR_MESSAGES: Readonly<Record<string, string>> = {
        METHOD_NOT_ALLOWED: "طريقة إرسال الطلب غير مدعومة.",
        SERVICE_UNAVAILABLE: "خدمة سارة غير متاحة مؤقتًا. لم يتم تأكيد تنفيذ العملية.",
        ADMIN_SESSION_UNAVAILABLE: "انتهت جلسة الأدمن أو لم تعد صالحة. سجّل الدخول مجددًا ثم تحقق من حالة العملية قبل تكرارها.",
        ADMIN_PERMISSION_CONTEXT_UNAVAILABLE: "تعذر التحقق من صلاحيات حسابك من قاعدة البيانات؛ أوقفت سارة التنفيذ احترازيًا.",
        AI_USE_PERMISSION_REQUIRED: "صلاحية استخدام سارة غير ممنوحة لهذا الحساب.",
        AI_PROVIDER_NOT_CONFIGURED: "إعدادات مزود الذكاء الاصطناعي غير مكتملة أو معطلة.",
        PRIMARY_PROVIDER_NOT_READY: "المزود الأساسي المحدد غير جاهز حاليًا. لم تبدأ المهمة؛ تحقق من إعداداته واختبار الاتصال أو اختر مزودًا آخر.",
        PROVIDER_CREDENTIAL_UNAVAILABLE: "تعذر الوصول إلى مفتاح مزود الذكاء الاصطناعي من التخزين الآمن.",
        AI_PROVIDER_CONFIGURATION_INVALID: "إعدادات النموذج تحتوي قيمة غير صالحة.",
        AI_PROVIDER_PREFLIGHT_UNAVAILABLE: "تعذر تهيئة اتصال Gemini مسبقًا. يمكنك إرسال رسالتك؛ سيحاول الخادم الاتصال مجددًا.",
        AI_PROVIDER_MODEL_UNAVAILABLE: "نموذج Gemini المحدد غير متاح حاليًا. لم تبدأ أي عملية؛ حاول مجددًا بعد قليل.",
        AI_REQUEST_TIMEOUT: "انتهت مهلة استجابة مزود الذكاء الاصطناعي. تم حفظ التقدم المؤكد.",
        AI_TASK_INTERRUPTED: "انقطع تنفيذ المهمة. تحقّق التقدم المحفوظ قبل استكمال الخطوات غير المنفذة.",
        AI_TASK_OUTCOME_UNKNOWN: "توقفت سارة أثناء خطوة لا يمكن إعادة تنفيذها بأمان تلقائيًا. قد تكون العملية نُفذت؛ لا تكررها الآن. افحص سجل المهمة والسجل المستهدف أولًا.",
        AI_TASK_INTERRUPTED_RETRY_LIMIT: "توقفت سارة بعد عدة محاولات استكمال آمنة دون اكتمال المهمة. التقدم المحفوظ لم يُحذف؛ افحص الخطوات قبل إعادة المتابعة.",
        AI_TASK_PLAN_INVALID: "تعذر اعتماد خطة التنفيذ الآمنة؛ لم تبدأ الخطوات. أعد صياغة الطلب أو اطلب توضيحًا.",
        AI_TASK_HISTORY_UNAVAILABLE: "تعذر قراءة سجل المهام السابقة؛ لم يتم تنفيذ أي إجراء بناءً على سجل غير متاح.",
        AI_TASK_HISTORY_READ_ONLY: "هذا الطلب مخصص للتحقق من نتيجة عملية سابقة فقط؛ لم تُنفذ أي عملية جديدة.",
        AI_PROGRESS_REQUEST_ID_INVALID: "تعذر تحديد مهمة سارة المطلوب عرض تقدمها.",
        AI_TASK_PROGRESS_NOT_FOUND: "لم يُحفظ تقدم هذه المهمة بعد؛ انتظر لحظة ثم تحقق مجددًا.",
        AI_TASK_PROGRESS_UNAVAILABLE: "تعذر قراءة تقدم المهمة مؤقتًا؛ لا تعِد تنفيذ العملية لمجرد تعذر عرض التقدم.",
        CUSTOMER_CREATE_INTENT_REQUIRED: "لن تنشئ سارة عميلًا جديدًا من مجرد ذكر الاسم. اطلب إضافة عميل جديد صراحةً إذا كان هذا قصدك.",
        CUSTOMER_POSSIBLE_DUPLICATE: "وجدت سارة عميلًا باسم مطابق أو قريبًا؛ لم يتم إنشاء عميل جديد. أكّد العميل المقصود أولًا.",
        AI_FINANCIAL_STATUS_NOT_VERIFIED: "لم تتمكن سارة من التحقق من السجل المالي الحالي للعميل؛ لم تُنفذ أي عملية جديدة. حدّد العميل بالاسم أو الرمز ثم أعد التحقق.",
        AI_AUDIT_CONTINUATION_NOT_VERIFIED: "تعذر استكمال تدقيق توزيع الدفعات من قاعدة البيانات؛ لم تعتمد سارة أي أسماء أو مبالغ إضافية. أعد المحاولة بعد التأكد من اتصال قاعدة البيانات.",
        AI_FRESH_DATABASE_READ_REQUIRED: "أوقفت سارة الإجابة لأن قراءة البيانات المطلوبة من قاعدة البيانات لم تكتمل بنجاح. لم تعرض أسماء أو أرقامًا أو أرصدة غير متحققة؛ أعد المحاولة بعد التأكد من الاتصال والصلاحيات.",
        AI_CAPABILITY_INPUT_INVALID: "بيانات العملية غير مكتملة أو بصيغة غير صحيحة. راجع الحقول المطلوبة والقيمة المدخلة.",
        INVALID_REQUEST_BODY: "تعذر قراءة محتوى الطلب؛ أعد إرسال الرسالة دون مرفقات أو بيانات غير مدعومة.",
        SUPABASE_NOT_CONFIGURED: "لم يتم إعداد اتصال قاعدة البيانات في هذه النسخة من التطبيق.",
        AUTH_IDENTITY_REQUIRED: "تعذر تحديد حساب الدخول الحالي؛ أعد تسجيل الدخول.",
        AUTH_SESSION_REQUIRED: "لا توجد جلسة دخول صالحة؛ سجّل الدخول ثم أعد فحص حالة العملية.",
        AUTH_TOKEN_REFRESH_FAILED: "تعذر تجديد جلسة الدخول؛ تحقق من اتصال الإنترنت ثم سجّل الدخول مجددًا.",
        TEXT_TOO_LARGE: "الطلب أطول من الحد المسموح؛ اختصر الرسالة ثم أعد إرسالها.",
        BIN_FORMAT_INVALID: "صيغة BIN غير صحيحة؛ أدخل الأرقام في نافذة التأكيد الأمني فقط.",
        QUEUE_UNAVAILABLE: "تعذر الوصول إلى سجل المهام المحفوظ على هذا الجهاز؛ لم تُرسل المهمة.",
        DURABLE_STORAGE_UNAVAILABLE: "التخزين المحلي الآمن غير متاح؛ لم تحفظ سارة المهمة ولم تبدأ تنفيذها.",
        DURABLE_STORAGE_UPGRADE_BLOCKED: "هناك تبويب آخر يمنع تحديث مخزن المهام؛ أغلق التبويبات القديمة ثم أعد المحاولة.",
        QUEUE_TRANSITION_REJECTED: "تغيرت حالة المهمة بطريقة لا تسمح بالانتقال المطلوب؛ أوقفت سارة التنفيذ لحماية عدم التكرار.",
        QUEUE_WRITE_FAILED: "تعذر حفظ حالة المهمة على الجهاز؛ تحقق من مساحة التخزين ثم أعد فتح سارة.",
        QUEUE_WRITE_ABORTED: "أُلغي حفظ المهمة محليًا قبل اكتماله؛ لم تعتبر سارة العملية مكتملة.",
        QUEUE_PENDING_LIMIT_REACHED: "يوجد عدد كبير من المهام غير المكتملة؛ أكمل أو راجع المهام السابقة قبل إضافة مهمة جديدة.",
        QUEUE_CAPACITY_CHECK_FAILED: "تعذر التحقق من مساحة قائمة المهام؛ لم تبدأ سارة مهمة جديدة.",
        QUEUE_SEQUENCE_READ_FAILED: "تعذر قراءة تسلسل المهام المحلي؛ لم يتم إنشاء مهمة مكررة.",
        UPLOAD_INTERRUPTED_REQUIRES_REVIEW: "انقطع إرسال المهمة قبل معرفة نتيجة الخادم؛ افحص الحالة المحفوظة قبل إعادة المحاولة.",
        TRANSCRIPT_SAVE_INTERRUPTED: "نجح إرسال المهمة لكن تعذر حفظ المحادثة؛ ستستعيد سارة الرد من نقطة الحفظ.",
        AI_TASK_INTERRUPTED_AFTER_CONFIRMED_ACTION: "تم تنفيذ العملية المحمية؛ تعذر فقط استكمال الرد. المتابعة لن تعيد تنفيذ العملية الناجحة.",

        TEXT_REQUIRED: "اكتب طلبًا واضحًا لسارة قبل الإرسال.",
        ADMIN_PERMISSION_CACHE_INCONSISTENT: "تعذر مطابقة نسخة الصلاحيات الحالية مع سجل الحساب؛ أوقفت سارة التنفيذ لحين تحديث السياق.",
        SMS_RECIPIENT_REQUIRED: "حدد رقم هاتف أو اسم عميل مسجل لإرسال الرسالة.",
        CUSTOMER_LOOKUP_QUERY_INVALID: "صيغة البحث عن العميل غير صحيحة؛ أدخل جزءًا واضحًا من الاسم أو رمز العميل.",
        CUSTOMER_PHONE_DIRECTORY_INPUT_INVALID: "بيانات صفحة أرقام الهواتف غير صالحة؛ لم يتم تنفيذ القراءة.",
        CUSTOMER_PROFILE_QUERY_INVALID: "تعذر قراءة ملف العميل لأن رمز العميل أو بيانات المطابقة غير صالحة.",
        CUSTOMER_FINANCIAL_HISTORY_INPUT_INVALID: "تعذر قراءة السجل المالي؛ بيانات العميل أو الفترة المطلوبة غير صحيحة.",
        CUSTOMER_ACCOUNT_STATEMENT_INPUT_INVALID: "بيانات العميل المطلوبة لكشف الحساب غير صالحة؛ أعد تحديد العميل من نتائج البحث.",
        FINANCIAL_HISTORY_UNAVAILABLE: "تعذر جلب أحدث حركات الدفتر المالي؛ بقية تفاصيل التدقيق متاحة، لكن كشف الحركات غير مكتمل.",
        CUSTOMER_FINANCIAL_ADJUSTMENT_INPUT_INVALID: "التسوية المالية تحتوي إجراءً أو مبلغًا أو مرجعًا غير صالح.",
        INSUFFICIENT_CUSTOMER_CREDIT: "الرصيد المتاح للعميل أقل من المبلغ المطلوب استخدامه؛ لم يُخصم أي مبلغ.",
        FINANCIAL_POSTCONDITION_FAILED: "تعذر التحقق من تطابق الدفعة أو توزيعها مع السجلات؛ أُلغيت العملية ولم يُعتمد التعديل.",
        BUSINESS_DATE_INVALID: "التاريخ المطلوب غير صالح؛ استخدم تاريخًا صحيحًا.",
        ORDER_RENUMBER_INPUT_INVALID: "تعذر إعادة ترتيب الطلبات؛ التاريخ أو قائمة الطلبات تحتوي قيماً غير صحيحة أو مكررة.",
        CUSTOMER_QUERY_INVALID: "صيغة البحث عن العملاء غير صحيحة أو قصيرة جدًا.",
        DEBTOR_QUERY_INVALID: "قيمة حد الدين أو معيار البحث عن المدينين غير صالحة.",
        ORDER_INPUT_INVALID: "بيانات الطلب غير مكتملة أو غير صالحة؛ راجع العميل والعناصر والتاريخ.",
        ORDER_BATCH_INPUT_INVALID: "بيانات مجموعة الطلبات غير صالحة؛ يلزم تحديد عميلين مختلفين على الأقل مع عناصر صحيحة.",
        ORDER_BATCH_ITEM_INVALID: "أحد طلبات المجموعة غير صالح؛ تحقق من رمز العميل والعناصر المطلوبة.",
        ORDER_ITEM_BATCH_INPUT_INVALID: "بيانات مجموعة تعديلات الطلبات غير صالحة؛ يلزم عنصران على الأقل وبحد أقصى عشرين إضافة.",
        ORDER_ITEM_BATCH_ENTRY_INVALID: "إحدى إضافات الأجهزة غير صالحة؛ تحقق من العميل والطلب ونوع الجهاز المحدد.",
        ORDER_ITEM_BATCH_DUPLICATE_ACTION: "تكررت هوية إحدى إضافات الطلبات؛ أوقفت سارة المجموعة لمنع تنفيذ عنصر مكرر دون تحقق.",
        ORDER_ITEM_INVALID: "أحد عناصر الطلب غير صالح أو لا يطابق نوع الجهاز المحدد.",
        MANUAL_PRICE_INVALID: "السعر اليدوي غير صالح؛ يجب أن يكون مبلغًا موجبًا بالشيكل.",
        ORDER_NOTES_INVALID: "ملاحظات الطلب أطول من الحد المسموح أو تحتوي أحرفًا غير مقبولة.",
        CUSTOMER_ACCOUNT_LOOKUP_INPUT_INVALID: "بيانات البحث عن حساب العميل غير صالحة.",
        CUSTOMER_ACCOUNT_STATUS_INPUT_INVALID: "تعذر تغيير حالة العميل؛ الرمز أو الحالة المطلوبة غير صالحين.",
        CUSTOMER_PROTECTED_SETTINGS_INPUT_INVALID: "بيانات الإعدادات المالية المحمية غير مكتملة أو غير صالحة.",
        CUSTOMER_UPDATE_INPUT_INVALID: "بيانات تعديل العميل غير صالحة أو لا تحتوي حقلاً مطلوبًا للتعديل.",
        DEVICE_CREATE_INPUT_INVALID: "بيانات نوع الجهاز الجديد غير مكتملة أو غير صالحة.",
        DEVICE_UPDATE_INPUT_INVALID: "بيانات تعديل نوع الجهاز أو السعر أو الإصدار غير صالحة.",
        CUSTOMER_CREATE_INPUT_INVALID: "بيانات العميل الجديد غير مكتملة أو غير صالحة.",
        PAYMENT_INPUT_INVALID: "بيانات الدفعة غير صالحة؛ تحقق من العميل والمبلغ والملاحظة.",
        PAYMENT_REVIEW_INPUT_INVALID: "بيانات اعتماد الدفعة المعلقة غير صالحة أو لا تحدد دفعة معروفة.",
        PAYMENT_REJECTION_INPUT_INVALID: "تعذر رفض الدفعة؛ يلزم تحديد الدفعة وسبب الرفض.",
        ADD_ORDER_ITEM_INPUT_INVALID: "بيانات العنصر المراد إضافته إلى الطلب غير صالحة.",
        ORDER_ACTION_INPUT_INVALID: "بيانات التسليم أو الإلغاء غير صالحة؛ تعذر تحديد العنصر المطلوب.",
        HISTORY_REVIEW_INPUT_INVALID: "طلب مراجعة سجل العميل غير صالح أو لم يعد متاحًا.",
        GOAL_CUSTOMER_ID_INVALID: "العميل المرتبط بالهدف غير صالح؛ لم يتم إنشاء الهدف.",
        GOAL_ACTION_INPUT_INVALID: "بيانات الهدف أو الطلب أو الكمية أو المدة غير صالحة.",
        ADMIN_TARGET_INVALID: "حساب الأدمن المحدد غير صالح أو غير موجود ضمن الحسابات المسموح بإدارتها.",
        ADMIN_PERMISSION_INPUT_INVALID: "تعديل الصلاحية غير صالح؛ لم يتم تغيير أي صلاحية.",
        BUSINESS_HOURS_INPUT_INVALID: "إعدادات ساعات العمل غير مكتملة أو غير صالحة.",
        BUSINESS_HOURS_TIME_INVALID: "وقت بداية أو نهاية الدوام غير صالح.",
        JAWAL_PAY_RECIPIENT_INVALID: "رقم أو بيانات مستلم جوال باي غير صالحة.",
        AI_PROVIDER_TEMPERATURE_INVALID: "درجة حرارة النموذج خارج النطاق المسموح.",
        AI_PROVIDER_TOKEN_LIMIT_INVALID: "الحد الأقصى لرموز رد النموذج خارج النطاق المسموح.",
        AI_PROVIDER_TIMEOUT_INVALID: "مهلة استجابة النموذج يجب أن تكون بين 5 و120 ثانية.",
        AI_PROVIDER_SETTINGS_INPUT_INVALID: "إعدادات مزود الذكاء الاصطناعي غير مكتملة أو غير صالحة.",
        GOALS_QUERY_INVALID: "معايير قراءة الأهداف غير صالحة.",
        READ_PREREQUISITES_REQUIRED: "لم تكتمل خطوة القراءة المطلوبة قبل التعديل؛ لم تنفذ سارة العملية.",
        MUTATION_DEFERRED_UNTIL_READS_COMPLETE: "أجلت سارة التعديل حتى تتحقق من بيانات العميل أو الطلب المطلوبة أولًا.",
        PENDING_ACTION_NOT_FOUND: "لم تعد خطوة التأكيد الأمني موجودة في قائمة المهام الحالية؛ يلزم فحص حالة العملية.",
        BIN_CONFIRMATION_NOT_ACKNOWLEDGED: "لم يصل تأكيد موثوق من الخادم على نجاح عملية BIN؛ لم تعتبر سارة العملية ناجحة.",
        ACCOUNT_CHANGED: "تغير الحساب أثناء تنفيذ العملية؛ أوقفت سارة الطلب لمنع استخدام جلسة حساب آخر.",
        SYNC_MANAGE_PERMISSION_REQUIRED: "حسابك لا يملك صلاحية إدارة المزامنة.",

        CAPABILITY_EXECUTION_INTERRUPTED: "انقطع تنفيذ قراءة مستقلة قبل اكتمال نتيجتها. لم تُعتبر القراءة ناجحة؛ يمكن استكمال المهمة من آخر نقطة محفوظة.",
        AI_CAPABILITY_NOT_FOUND: "لم يتم العثور على السجل أو العنصر المطلوب، أو أن مرجعه لم يعد صالحًا.",
        AI_CAPABILITY_UNAVAILABLE: "تعذر على قاعدة البيانات إكمال العملية بسبب خطأ داخلي. لم تعتبر سارة العملية ناجحة.",
        AI_DEVICE_DEFAULT_UNAVAILABLE: "تعذر العثور على نوع الهاتف الافتراضي (شاومي) في قائمة الأجهزة النشطة.",
        AI_TOOL_RATE_LIMITED: "رفض النظام تنفيذ المزيد من استدعاءات الأدوات ضمن هذه العملية.",
        AI_RATE_LIMITED: "وصل الطلب إلى حد الاستخدام المؤقت. حاول لاحقًا.",
        AI_DAILY_LIMIT_REACHED: "وصل الطلب إلى حد الاستخدام اليومي.",
        GEMINI_QUOTA_OR_RATE_LIMIT: "مزود Gemini رفض الطلب بسبب حد الاستخدام أو معدل الطلبات.",
        GEMINI_PROVIDER_UNAVAILABLE: "مزود Gemini غير متاح حاليًا.",
        GEMINI_REQUEST_REJECTED: "رفض مزود Gemini الطلب؛ راجع إعدادات النموذج أو صيغة الطلب.",
        AI_INVALID_PROVIDER_RESPONSE: "وصل رد غير مفهوم من مزود الذكاء الاصطناعي.",
        AI_EMPTY_RESPONSE: "لم يُرجع النموذج ردًا. لم تعتبر سارة أي خطوة غير مؤكدة ناجحة.",
        AI_PROVIDER_RESPONSE_TOO_LARGE: "رد مزود الذكاء الاصطناعي تجاوز الحجم المسموح.",
        AI_TOOL_UNKNOWN: "طلب النموذج أداة غير مسجلة؛ تم رفضها ولم تُنفذ.",
        AI_CAPABILITY_CONFLICT: "رفضت قاعدة البيانات العملية بسبب تعارض في حالة السجل أو شرط عمل. راجع الحالة الحالية قبل إعادة المحاولة.",
        AI_CAPABILITY_TARGET_NOT_FOUND: "لم يتم العثور على الهدف المطلوب. تأكد من العميل أو الطلب أو العنصر المحدد.",
        AI_CAPABILITY_STALE_DATA: "تغيرت البيانات منذ قراءتها؛ أعد تحميلها ثم أعد تحديد الإجراء المطلوب.",
        AI_CAPABILITY_DATABASE_RULE_REJECTED: "قاعدة البيانات رفضت العملية بسبب قاعدة عمل أو حالة غير مسموح بها.",
        AI_CAPABILITY_PERMISSION_REVOKED: "الصلاحية المطلوبة غير متاحة لهذا الحساب أو تم سحبها قبل التنفيذ.",
        BIN_REQUIRED: "تتطلب هذه الخطوة تأكيدًا أمنيًا عبر نافذة BIN.",
        BIN_CONFIRMATION_REQUIRED: "هذه العملية تحتاج تأكيدًا أمنيًا. أدخل BIN في نافذة التأكيد الآمنة لمتابعة التنفيذ.",
        BIN_INVALID: "رمز BIN غير صحيح. لم تُعتمد العملية بهذا الرمز.",
        BIN_VERIFICATION_UNAVAILABLE: "تعذر التحقق من رمز الأمان الآن؛ لم تُنفذ العملية. أعد المحاولة بعد استعادة الاتصال.",
        BIN_CONFIRMATION_EXPIRED: "انتهت صلاحية طلب التأكيد الأمني؛ ابدأ العملية من جديد بعد التحقق من حالتها.",
        BIN_CONFIRMATION_INVALID: "تعذر التحقق من رمز التأكيد المرتبط بهذه العملية أو أنه لا يخص الجلسة الحالية.",
        LOCAL_SYNC_REQUIRED: "تتطلب هذه الخطوة تنفيذ مزامنة محلية على الجهاز.",
        SMS_CUSTOMER_NOT_FOUND: "لم يتم العثور على العميل المطلوب لإرسال الرسالة.",
        SMS_CUSTOMER_PHONE_MISSING: "لا يوجد رقم هاتف مسجل للعميل المحدد.",
        SMS_PHONE_INVALID: "رقم الهاتف غير صالح.",
        SMS_MESSAGE_INVALID: "نص الرسالة فارغ أو يتجاوز الحد المسموح.",
        REQUEST_TOO_LARGE: "حجم الطلب أكبر من الحد المسموح.",
        INVALID_REQUEST: "صيغة الطلب المرسل غير صحيحة.",
        INVALID_HISTORY: "تعذر قراءة سجل المحادثة بسبب بيانات غير صالحة.",
        HISTORY_TOO_LARGE: "سجل المحادثة أطول من الحد المسموح.",
        AI_TOOL_CALL_BATCH_NOT_SAFE: "تعذر ترتيب بعض خطوات الطلب بأمان. لم تُنفذ الخطوات غير المؤكدة؛ أعد المحاولة وسيُعاد فحص المتطلبات قبل التنفيذ.",
        AI_CAPABILITY_PERMISSION_REQUIRED: "صلاحيات حسابك الحالية لا تسمح بهذا الإجراء.",
        AI_TOOL_CALL_NOT_ALLOWED: "الأداة المطلوبة غير متاحة لهذا الحساب. لم يتم تنفيذ أي تغيير.",
        AI_TOOL_CALL_LIMIT_REACHED: "توقفت دورة التنفيذ قبل اكتمال جميع الخطوات. أعد متابعة الطلب نفسه؛ ستُراجع النتائج السابقة قبل إعادة أي عملية.",
        AI_CUSTOMER_NEEDS_DISAMBIGUATION: "وجدت أكثر من عميل مطابق. حدّد العميل المقصود قبل المتابعة.",
        AI_TASK_CHECKPOINT_UNAVAILABLE: "تعذر استعادة المهمة السابقة ضمن جلسة الدخول الحالية. لم أعد تنفيذ العمليات تلقائيًا؛ راجع حالة المهمة قبل إرسال طلب جديد.",
        AI_TASK_CHECKPOINT_INVALID: "تعذر التحقق من سجل متابعة المهمة. لم يتم اعتماد أي نتيجة غير مؤكدة.",
        AI_TASK_CHECKPOINT_WRITE_FAILED: "تعذر حفظ تقدم المهمة بأمان. يمكنك إعادة المحاولة؛ ستُراجع النتائج المحفوظة قبل تنفيذ أي خطوة مرة أخرى.",

        BIN_MUST_USE_SECURE_PROMPT: "لا ترسل رمز BIN داخل المحادثة. أدخله فقط في خانة التأكيد الأمني التي تظهر داخل سارة.",
        SMS_PERMISSION_REQUIRED: "صلاحية إرسال الرسائل غير ممنوحة لهذا الحساب، أو تم سحبها قبل الإرسال.",
        SMS_CUSTOMER_LOOKUP_PERMISSION_REQUIRED: "لإرسال رسالة باسم العميل، يحتاج الحساب إلى صلاحية عرض العملاء بالإضافة إلى صلاحية إرسال SMS.",
        SMS_CUSTOMER_LOOKUP_FAILED: "تعذر التحقق من رقم العميل بأمان. لم يتم إرسال الرسالة.",
        SMS_CUSTOMER_AMBIGUOUS: "وجدت أكثر من عميل بهذا الاسم. حدّد الاسم بشكل أدق قبل الإرسال.",
        SMS_IDEMPOTENCY_STORAGE_UNAVAILABLE: "لم أرسل الرسالة لأن التطبيق لم يستطع حفظ حماية منع التكرار.",
        SMS_SUBMISSION_UNCERTAIN: "حالة إرسال الرسالة غير محسومة بسبب انقطاع سابق. لم أعد إرسالها حتى لا تصل مكررة؛ تحقق من الرسائل الصادرة في الهاتف.",
        SMS_PERMISSION_DENIED: "لم يمنح Android إذن إرسال الرسائل النصية. لم يتم الإرسال.",
        NO_DEFAULT_SMS_SIM: "لا توجد شريحة افتراضية محددة لإرسال الرسائل.",
        SMS_AVAILABLE_IN_ADMIN_ANDROID_APK_ONLY: "إرسال SMS متاح من تطبيق الأدمن على Android فقط.",
        FRESH_DATABASE_READ_NOT_VERIFIED: "تعذر التحقق من قراءة البيانات الحالية المطلوبة. لم تعرض سارة معلومات غير مؤكدة؛ راجع حالة خطوات المهمة قبل المتابعة.",
        FRESH_DATABASE_READ_PERMISSION_REQUIRED: "صلاحية قراءة البيانات المطلوبة غير متاحة لهذا الحساب؛ لم تنفذ سارة القراءة المحمية.",
        LOCAL_SMS_REQUIRED: "تحتاج هذه الخطوة إلى إرسال الرسالة من جهاز الأدمن. لم تعتبر سارة الرسالة مرسلة قبل تأكيد نتيجة الجهاز.",
        PAYMENT_ALLOCATION_AUDIT_INPUT_INVALID: "بيانات تدقيق توزيع الدفعات غير صالحة؛ لم يبدأ التدقيق.",
        PAYMENT_ALLOCATION_REPAIR_INPUT_INVALID: "بيانات إصلاح توزيع الدفعات غير صالحة؛ لم يتغير أي توزيع.",
        AI_DATABASE_ERROR: "تعذر إكمال خطوة في قاعدة البيانات. نتيجة هذه الخطوة غير مؤكدة؛ افحص سجل المهمة قبل إعادة المحاولة.",
        AI_CAPABILITY_RESULT_UNVERIFIED: "لم يصل تأكيد صريح من قاعدة البيانات على نتيجة العملية؛ لم تعتبر سارة العملية ناجحة.",
        AI_CAPABILITY_EXECUTION_FAILED: "تعذر تنفيذ العملية المطلوبة؛ افحص حالة المهمة والسجل قبل إعادة المحاولة.",
        SESSION_EXPIRED: "انتهت جلسة الأدمن أو لم تعد صالحة. سجّل الدخول مجددًا وافحص حالة المهمة قبل تكرار أي خطوة.",
        INVALID_OPERATION_INPUT: "بيانات العملية غير مكتملة أو غير صالحة؛ لم تعتمد سارة تنفيذها.",
      };;

const metadata: Readonly<Record<string, Omit<SarahErrorDefinition, "code" | "message">>> = {
  PRIMARY_PROVIDER_NOT_READY: {
    category: "PROVIDER", retryable: true, executionOutcome: "NOT_EXECUTED",
    nextAction: "تحقق من أن المزود الأساسي ما زال مفعّلًا ومختبرًا، أو اختر مزودًا آخر قبل إعادة الطلب.",
  },
  AI_PROVIDER_PREFLIGHT_UNAVAILABLE: {
    category: "PROVIDER", retryable: true, executionOutcome: "NOT_EXECUTED",
    nextAction: "أعد محاولة تهيئة الاتصال عند الحاجة؛ لم تُنشأ مهمة ولم يبدأ أي إجراء.",
  },
  AI_PROVIDER_MODEL_UNAVAILABLE: {
    category: "PROVIDER", retryable: true, executionOutcome: "NOT_EXECUTED",
    nextAction: "تحقق من اسم النموذج وإتاحته ثم أعد المحاولة؛ لم يبدأ أي إجراء.",
  },
  CUSTOMER_PHONE_DIRECTORY_INPUT_INVALID: {
    category: "INPUT", retryable: false, executionOutcome: "NOT_EXECUTED",
    nextAction: "لا يلزم تكرار العملية؛ تحقق من بيانات الصفحة المطلوبة.",
  },
  FRESH_DATABASE_READ_NOT_VERIFIED: {
    category: "DATA_INTEGRITY", retryable: false, executionOutcome: "UNKNOWN",
    nextAction: "راجع تقرير الخطوات والقراءات المؤكدة؛ لا تعِد أي تعديل قبل مطابقة حالته.",
  },
  AI_FRESH_DATABASE_READ_REQUIRED: {
    category: "DATA_INTEGRITY", retryable: false, executionOutcome: "UNKNOWN",
    nextAction: "أعد طلب القراءة بعد التحقق من اتصال قاعدة البيانات وصلاحيات الحساب؛ لا تعتمد أي تفاصيل لم تُرجعها القراءة الحالية.",
  },
  FRESH_DATABASE_READ_PERMISSION_REQUIRED: {
    category: "PERMISSION", retryable: false, executionOutcome: "NOT_EXECUTED",
    nextAction: "راجع صلاحيات الحساب الحالية.",
  },
  SESSION_EXPIRED: {
    category: "AUTHENTICATION", retryable: false, executionOutcome: "UNKNOWN",
    nextAction: "سجّل الدخول مجددًا ثم افحص الخطوات المؤكدة قبل المتابعة.",
  },
  INVALID_OPERATION_INPUT: {
    category: "INPUT", retryable: false, executionOutcome: "NOT_EXECUTED",
    nextAction: "راجع بيانات العملية والحقول المطلوبة.",
  },
  AI_CAPABILITY_RESULT_UNVERIFIED: {
    category: "DATA_INTEGRITY", retryable: false, executionOutcome: "UNKNOWN",
    nextAction: "لا تعِد العملية. افحص السجل المستهدف وسجل المهمة أولًا.",
  },
  AI_CAPABILITY_EXECUTION_FAILED: {
    category: "INTERNAL", retryable: false, executionOutcome: "UNKNOWN",
    nextAction: "افحص نتيجة التنفيذ في قاعدة البيانات قبل أي محاولة جديدة.",
  },
  AI_DATABASE_ERROR: {
    category: "INTERNAL", retryable: false, executionOutcome: "UNKNOWN",
    nextAction: "افحص سجل المهمة وحالة السجل المستهدف قبل أي إعادة.",
  },
  AI_TASK_INTERRUPTED: {
    category: "TRANSPORT", retryable: true, executionOutcome: "UNKNOWN",
    nextAction: "استكمل المهمة نفسها من آخر نقطة محفوظة بعد فحص نتائج الخطوات السابقة.",
  },
  AI_TASK_OUTCOME_UNKNOWN: {
    category: "DATA_INTEGRITY", retryable: false, executionOutcome: "UNKNOWN",
    nextAction: "لا تعِد العملية. طابق سجل المهمة مع السجل المستهدف يدويًا قبل أي متابعة.",
  },
  AI_TASK_INTERRUPTED_RETRY_LIMIT: {
    category: "TRANSPORT", retryable: false, executionOutcome: "UNKNOWN",
    nextAction: "افحص الخطوات المحفوظة وحدد أول خطوة غير مكتملة قبل طلب استكمال جديد.",
  },
  AI_TASK_HISTORY_READ_ONLY: {
    category: "DATA_INTEGRITY", retryable: false, executionOutcome: "NOT_EXECUTED",
    nextAction: "هذا الطلب للقراءة فقط؛ أعد صياغة سؤال التحقق دون طلب تنفيذ عملية جديدة.",
  },
  AI_PROGRESS_REQUEST_ID_INVALID: {
    category: "INPUT", retryable: false, executionOutcome: "NOT_EXECUTED",
    nextAction: "أعد فتح المحادثة ثم أرسل الطلب من جديد إذا لزم الأمر.",
  },
  AI_TASK_PROGRESS_NOT_FOUND: {
    category: "TRANSPORT", retryable: true, executionOutcome: "UNKNOWN",
    nextAction: "انتظر قليلًا ثم اقرأ تقدم المهمة نفسها؛ لا تنشئ طلبًا بديلًا.",
  },
  AI_TASK_PROGRESS_UNAVAILABLE: {
    category: "TRANSPORT", retryable: true, executionOutcome: "UNKNOWN",
    nextAction: "أعد قراءة تقدم المهمة نفسها لاحقًا، ولا تكرر أي إجراء مالي أو إداري.",
  },
  CUSTOMER_CREATE_INTENT_REQUIRED: {
    category: "INPUT", retryable: false, executionOutcome: "NOT_EXECUTED",
    nextAction: "اطلب إضافة عميل جديد صراحةً إذا كان هذا قصدك، أو حدّد العميل الموجود.",
  },
  CUSTOMER_POSSIBLE_DUPLICATE: {
    category: "CONFLICT", retryable: false, executionOutcome: "NOT_EXECUTED",
    nextAction: "راجع الأسماء المرشحة وأكّد العميل المقصود قبل إنشاء أي سجل جديد.",
  },
  AI_FINANCIAL_STATUS_NOT_VERIFIED: {
    category: "DATA_INTEGRITY", retryable: false, executionOutcome: "UNKNOWN",
    nextAction: "أعد قراءة العميل وسجله المالي الحالي. لا تكرر أي دفعة أو تعديل مالي.",
  },
  AI_AUDIT_CONTINUATION_NOT_VERIFIED: {
    category: "DATA_INTEGRITY", retryable: false, executionOutcome: "UNKNOWN",
    nextAction: "أعد قراءة تدقيق توزيع الدفعات من قاعدة البيانات. لا تعتمد أي تفاصيل إضافية من المحادثة السابقة.",
  },
  AI_TASK_PLAN_INVALID: {
    category: "INPUT", retryable: false, executionOutcome: "NOT_EXECUTED",
    nextAction: "أعد صياغة الطلب أو وضّح الهدف؛ لم تبدأ أي خطوة من الخطة غير المعتمدة.",
  },
  AI_TASK_INTERRUPTED_AFTER_CONFIRMED_ACTION: {
    category: "TRANSPORT", retryable: true, executionOutcome: "CONFIRMED_SUCCEEDED",
    nextAction: "استكمل صياغة الرد فقط؛ لا تعِد العملية المؤكدة.",
  },
  AI_TASK_CHECKPOINT_UNAVAILABLE: {
    category: "DATA_INTEGRITY", retryable: false, executionOutcome: "UNKNOWN",
    nextAction: "افحص سجل المهمة والنتيجة في قاعدة البيانات قبل إنشاء طلب بديل.",
  },
  AI_TASK_CHECKPOINT_INVALID: {
    category: "DATA_INTEGRITY", retryable: false, executionOutcome: "UNKNOWN",
    nextAction: "أوقف الاستكمال وافحص سجل المهمة.",
  },
  AI_CAPABILITY_PERMISSION_REQUIRED: {
    category: "PERMISSION", retryable: false, executionOutcome: "NOT_EXECUTED",
    nextAction: "راجع صلاحية العملية المطلوبة.",
  },
  AI_CAPABILITY_PERMISSION_REVOKED: {
    category: "PERMISSION", retryable: false, executionOutcome: "UNKNOWN",
    nextAction: "راجع سجل الخطوات السابقة ثم حدّث الصلاحيات قبل المتابعة.",
  },
  AI_CAPABILITY_STALE_DATA: {
    category: "CONFLICT", retryable: true, executionOutcome: "NOT_EXECUTED",
    nextAction: "أعد قراءة السجل وحدد العملية مجددًا على أحدث إصدار.",
  },
  AI_CAPABILITY_TARGET_NOT_FOUND: {
    category: "INPUT", retryable: false, executionOutcome: "NOT_EXECUTED",
    nextAction: "تحقق من هوية العميل أو الطلب أو العنصر.",
  },
  AI_CAPABILITY_DATABASE_RULE_REJECTED: {
    category: "CONFLICT", retryable: false, executionOutcome: "NOT_EXECUTED",
    nextAction: "راجع حالة السجل وقاعدة العمل التي تمنع الإجراء.",
  },
  INSUFFICIENT_CUSTOMER_CREDIT: {
    category: "CONFLICT", retryable: false, executionOutcome: "NOT_EXECUTED",
    nextAction: "تحقق من الرصيد المتاح قبل استخدام الرصيد أو خفّض المبلغ المطلوب.",
  },
  FINANCIAL_POSTCONDITION_FAILED: {
    category: "DATA_INTEGRITY", retryable: false, executionOutcome: "NOT_EXECUTED",
    nextAction: "لم تعتمد قاعدة البيانات العملية؛ افحص سجل الدفعة والتوزيعات قبل أي إعادة.",
  },
  AI_CAPABILITY_CONFLICT: {
    category: "CONFLICT", retryable: false, executionOutcome: "NOT_EXECUTED",
    nextAction: "أعد قراءة الحالة الحالية ولا تكرر التعديل نفسه تلقائيًا.",
  },
  AI_TOOL_UNKNOWN: {
    category: "INTERNAL", retryable: false, executionOutcome: "NOT_EXECUTED",
    nextAction: "يحتاج تعريف الأداة إلى مراجعة هندسية.",
  },
  AI_INVALID_PROVIDER_RESPONSE: {
    category: "PROVIDER", retryable: true, executionOutcome: "UNKNOWN",
    nextAction: "استكمل من نقطة الحفظ بعد التحقق من الخطوات المنفذة.",
  },
  GEMINI_PROVIDER_UNAVAILABLE: {
    category: "PROVIDER", retryable: true, executionOutcome: "UNKNOWN",
    nextAction: "أعد استكمال المهمة نفسها بعد فحص تقدمها المحفوظ.",
  },
  GEMINI_QUOTA_OR_RATE_LIMIT: {
    category: "PROVIDER", retryable: true, executionOutcome: "UNKNOWN",
    nextAction: "انتظر فترة قصيرة ثم استكمل المهمة نفسها من نقطة الحفظ.",
  },
  BIN_CONFIRMATION_REQUIRED: {
    category: "SECURITY_CONFIRMATION", retryable: true, executionOutcome: "NOT_EXECUTED",
    nextAction: "اطلب إدخال BIN عبر واجهة التأكيد الآمنة ثم استأنف المهمة المحفوظة دون إعادة الخطوات الناجحة.",
  },
  BIN_INVALID: {
    category: "SECURITY_CONFIRMATION", retryable: true, executionOutcome: "NOT_EXECUTED",
    nextAction: "أعد إدخال الرمز في نافذة التأكيد الأمني فقط.",
  },
  BIN_VERIFICATION_UNAVAILABLE: {
    category: "SECURITY_CONFIRMATION", retryable: true, executionOutcome: "NOT_EXECUTED",
    nextAction: "أعد المحاولة بعد استعادة اتصال قاعدة البيانات؛ لم يتم تنفيذ العملية.",
  },
  BIN_CONFIRMATION_EXPIRED: {
    category: "SECURITY_CONFIRMATION", retryable: false, executionOutcome: "UNKNOWN",
    nextAction: "افحص حالة العملية ثم ابدأ تأكيدًا جديدًا عند الحاجة.",
  },
  LOCAL_SMS_REQUIRED: {
    category: "LOCAL_DEVICE", retryable: true, executionOutcome: "NOT_EXECUTED",
    nextAction: "أكمل خطوة الإرسال من جهاز الأدمن المتصل.",
  },
};

export function resolveSarahError(codeValue: unknown, fallbackCodeValue?: unknown): SarahErrorDefinition {
  const raw = typeof codeValue === "string" ? codeValue.trim() : "";
  const fallbackRaw = typeof fallbackCodeValue === "string" ? fallbackCodeValue.trim() : "";
  const code = /^[A-Z][A-Z0-9_]{0,79}$/.test(raw) ? raw : "UNKNOWN_SERVER_ERROR";
  const fallbackCode = /^[A-Z][A-Z0-9_]{0,79}$/.test(fallbackRaw) ? fallbackRaw : "";
  const fallbackKnown = fallbackCode && (metadata[fallbackCode] || SARAH_ERROR_MESSAGES[fallbackCode])
    ? fallbackCode
    : "";
  const details = metadata[code] ?? (fallbackKnown ? metadata[fallbackKnown] : undefined) ?? {
    category: (SARAH_ERROR_MESSAGES[code] || (fallbackKnown && SARAH_ERROR_MESSAGES[fallbackKnown]) ? "INTERNAL" : "UNKNOWN") as SarahErrorCategory,
    retryable: false,
    executionOutcome: "UNKNOWN" as SarahExecutionOutcome,
    nextAction: "لا تعِد العملية الآن. افحص حالة المهمة والسجل المستهدف أولًا.",
  };
  const message = SARAH_ERROR_MESSAGES[code]
    ?? (fallbackKnown ? SARAH_ERROR_MESSAGES[fallbackKnown] : undefined)
    ?? `تعذر إكمال الخطوة بأمان ولم تُعتبر ناجحة. رمز التشخيص: ${code}. افحص حالة المهمة قبل إعادة المحاولة.`;
  return { code, message, ...details };
}
