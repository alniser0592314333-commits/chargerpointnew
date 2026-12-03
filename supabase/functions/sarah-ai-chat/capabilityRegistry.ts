// Single source module for Sarah's tool declarations and execution policy.
// Keep the capability declaration, permission groups, read/write class,
// prerequisites, and secure-confirmation classification together.

export const capabilityRegistry = [
    {
      name: "lookup_customers",
      requiredPermissionGroups: [["customers:view", "customers:read"]],
      declaration: {
        name: "lookup_customers",
        description: "Find active ChargerPoint customers using ONLY a customer-name fragment or exact four-character customer code. Extract the customer name from the user sentence first; never include action words, payment verbs, amounts, dates, filler words, or the rest of the sentence in query. Example: for «الزبون تجريب دفع عشرة» search query «تجريب» only. Uses typo-tolerant Arabic candidate matching for common spelling/keyboard variants and returns up to five candidate names and codes. Resolve one uniquely strong match automatically when the only differences are harmless Arabic orthographic variants (hamza/alif forms, ya/alif maqsura, spacing, tatweel/diacritics, or a minor obvious typo) and the full name otherwise clearly identifies the same person. Ask the administrator only when multiple candidates exist or the difference could indicate a different person. For one message mentioning multiple different customers, issue one independent lookup_customers call per customer in the SAME model response so the executor can run those lookups concurrently; do not look them up one at a time. Never create a customer as a fallback for an unsuccessful or ambiguous lookup.",
        parameters: {
          type: "OBJECT",
          properties: {
            query: { type: "STRING", description: "Customer name fragment (at least two characters) or exact four-character customer code." },
          },
          required: ["query"],
        },
      },
    },
    {
      name: "list_customers_with_phone",
      requiredPermissionGroups: [["customers:view", "customers:read"]],
      declaration: {
        name: "list_customers_with_phone",
        description: "Dedicated read-only directory: return customer names and registered phone numbers for all non-deleted accounts that have a non-empty phone. Includes active and inactive accounts. Use immediately for requests to list/show all customer phone numbers; do not call customer lookup/profile, financial, order, or unrelated tools. Returns one bounded page (up to 200 rows), total_count, has_more and next_offset. Never request balances, notes, addresses or other fields.",
        parameters: { type: "OBJECT", properties: {
          limit: { type: "INTEGER", description: "Optional page size from 1 to 200; default 200." },
          offset: { type: "INTEGER", description: "Optional zero-based offset for a later page; default 0." },
        } },
      },
    },
    {
      name: "send_sms",
      requiredPermissionGroups: [["customers:send-sms"]],
      declaration: {
        name: "send_sms",
        description: "Send one SMS immediately from the currently active Android Admin APK using the system-default SIM. Use only when the administrator explicitly asks to send a message and supplies either an exact phone number or a registered customer name, plus the exact message text. No extra confirmation is requested. Never invent a recipient or message content.",
        parameters: {
          type: "OBJECT",
          properties: {
            phone: { type: "STRING", description: "Exact recipient phone number supplied by the administrator; use this or customer_name, not both." },
            customer_name: { type: "STRING", description: "Registered customer name when the administrator asks to send to a named customer; use this or phone, not both." },
            message: { type: "STRING", description: "Exact SMS message to send, preserving its text and line breaks." },
          },
          required: ["message"],
        },
      },
    },
    {
      name: "get_customer_profile",
      requiredPermissionGroups: [["customers:view", "customers:read"]],
      declaration: {
        name: "get_customer_profile",
        description: "Read a limited non-financial customer profile after an exact four-character customer code has been found. Use name_hint only to disambiguate multiple customers sharing the code. No phone, balance, debt, notes, orders, or financial history.",
        parameters: {
          type: "OBJECT",
          properties: {
            customer_code: { type: "STRING", description: "Exact four-character hexadecimal customer code returned by lookup_customers." },
            name_hint: { type: "STRING", description: "Optional two-to-64-character customer name fragment supplied by the user to disambiguate a colliding code." },
          },
          required: ["customer_code"],
        },
      },
    },
    {
      name: "lookup_customer_accounts",
      requiredPermissionGroups: [["customers:view", "customers:read"], ["customers:deactivate"]],
      declaration: {
        name: "lookup_customer_accounts",
        description: "Find up to five active or inactive customer accounts for activation/deactivation. Returns only name, four-character code, and active state, and creates a five-minute same-session target proof.",
        parameters: {
          type: "OBJECT",
          properties: {
            query: { type: "STRING", description: "Customer name or four-character customer code, 2 to 64 characters." },
          },
          required: ["query"],
        },
      },
    },
    {
      name: "set_customer_active_status",
      requiredPermissionGroups: [
        ["customers:view", "customers:read"],
        ["customers:edit", "customers:write"],
        ["customers:deactivate"],
      ],
      declaration: {
        name: "set_customer_active_status",
        description: "Activate or deactivate one exact customer account using the original UPDATE_CUSTOMER command. Requires customers:deactivate and customers:edit.",
        parameters: {
          type: "OBJECT",
          properties: {
            customer_code: { type: "STRING", description: "Exact four-character code returned by lookup_customer_accounts." },
            name_hint: { type: "STRING", description: "Customer name fragment returned by lookup_customer_accounts." },
            is_active: { type: "BOOLEAN", description: "True to activate; false to deactivate." },
          },
          required: ["customer_code", "name_hint", "is_active"],
        },
      },
    },
    {
      name: "update_customer_profile",
      requiredPermissionGroups: [["customers:view", "customers:read"], ["customers:edit", "customers:write"]],
      declaration: {
        name: "update_customer_profile",
        description: "Update only a customer's basic name, phone, or notes after a same-session lookup. Debt limits and charger-fee exemption are protected fields and are not editable through this tool.",
        parameters: {
          type: "OBJECT",
          properties: {
            customer_code: { type: "STRING", description: "Exact four-character customer code returned by lookup_customers." },
            name_hint: { type: "STRING", description: "Exact or distinctive customer name fragment returned by lookup_customers, 2 to 64 characters." },
            name: { type: "STRING", description: "Optional new customer name, 1 to 80 characters." },
            phone: { type: "STRING", description: "Optional new phone number, up to 32 characters." },
            notes: { type: "STRING", description: "Optional replacement notes, up to 500 characters." },
          },
          required: ["customer_code", "name_hint"],
        },
      },
    },
    {
      name: "update_customer_protected_settings",
      requiredPermissionGroups: [["customers:view", "customers:read"], ["customers:edit", "customers:write"], ["customers:debt-limit", "customers:charger-exemption"]],
      declaration: {
        name: "update_customer_protected_settings",
        description: "Change a customer's debt limit or charger-fee exemption. First use lookup_customers in this same request and pass its exact code and name hint. Each protected field is separately checked against the app's live customers:debt-limit or customers:charger-exemption permission and uses the existing idempotent protected-settings workflow. Both changes require the separate secure BIN confirmation; never ask for BIN in chat.",
        parameters: {
          type: "OBJECT",
          properties: {
            customer_code: { type: "STRING" },
            name_hint: { type: "STRING" },
            debt_limit_minor: { type: "INTEGER", description: "Optional debt limit in ILS minor units using the customer edit screen sign convention: use a negative value (for example -2000 for ₪20)." },
            charger_fee_exempt: { type: "BOOLEAN", description: "Optional charger-fee exemption state." },
          },
          required: ["customer_code", "name_hint"],
        },
      },
    },
    {
      name: "create_device_type",
      requiredPermissionGroups: [["devices:manage"], ["devices:pricing"], ["devices:charger-policy"]],
      declaration: {
        name: "create_device_type",
        description: "Create a device type in the app's canonical catalog. Requires device management, pricing, and charger-policy permissions. Price is in ILS minor units; use exact values supplied by the user.",
        parameters: {
          type: "OBJECT",
          properties: {
            name: { type: "STRING" },
            name_ar: { type: "STRING" },
            name_en: { type: "STRING" },
            icon: { type: "STRING" },
            base_price_minor: { type: "INTEGER" },
            charger_fee_enabled: { type: "BOOLEAN" },
            charger_fee_applicable: { type: "BOOLEAN" },
            sort_order: { type: "INTEGER" },
          },
          required: ["name", "base_price_minor"],
        },
      },
    },
    {
      name: "update_device_type",
      requiredPermissionGroups: [["devices:manage"]],
      declaration: {
        name: "update_device_type",
        description: "Update a device type returned by get_device_catalog. Pass its exact id and version. Changing base price additionally requires devices:pricing; changing charger fee policy additionally requires devices:charger-policy.",
        parameters: {
          type: "OBJECT",
          properties: {
            device_id: { type: "STRING" },
            expected_version: { type: "INTEGER" },
            name: { type: "STRING" },
            name_ar: { type: "STRING" },
            name_en: { type: "STRING" },
            icon: { type: "STRING" },
            base_price_minor: { type: "INTEGER" },
            charger_fee_enabled: { type: "BOOLEAN" },
            charger_fee_applicable: { type: "BOOLEAN" },
            is_active: { type: "BOOLEAN" },
            sort_order: { type: "INTEGER" },
          },
          required: ["device_id", "expected_version"],
        },
      },
    },
    {
      name: "retire_device_type",
      requiredPermissionGroups: [["devices:manage"]],
      declaration: {
        name: "retire_device_type",
        description: "Retire a device type returned by get_device_catalog using its exact id and version. Existing order history is preserved; the canonical command rejects unsafe retirement.",
        parameters: {
          type: "OBJECT",
          properties: {
            device_id: { type: "STRING" },
            expected_version: { type: "INTEGER" },
          },
          required: ["device_id", "expected_version"],
        },
      },
    },
    {
      name: "create_customer",
      requiredPermissionGroups: [["customers:create"]],
      declaration: {
        name: "create_customer",
        description: "HIGH-RISK IDENTITY CREATION. NEVER create a customer merely because lookup returned no result, a name is misspelled, spelling differs, a customer is ambiguous, an order needs a customer, or the model thinks a new account would help. First search existing customers. If no single reliable match exists, STOP and ask the administrator: «لم أجد عميلاً مطابقاً. هل تريد إنشاء عميل جديد باسم [الاسم]؟». A correction, repeat search request, or unrelated «نعم» is NOT permission. Call this capability only when the current administrator message itself contains a clear imperative request to create a new customer/account (for example: «أضيفي عميل جديد باسم ...»، «سوي زبون جديد ...»، «افتحي حساب جديد باسم ...») or an explicit approval that repeats the creation action (for example: «نعم، أنشئي عميل جديد باسم ...»). If the administrator only says «نعم»، ask them to explicitly confirm creation; do not call this capability. If a single strong existing customer match is found, use that customer instead and do not create. If multiple or uncertain matches exist, ask which customer they mean. The server independently rejects calls without explicit creation intent, and the database independently blocks likely duplicate names. The app's default debt limit is 2000 ILS minor units (₪20); charger-fee exemption is off. Do not invent a phone number. A customer name mentioned in an order, payment, or lookup request is NOT creation intent. For fuzzy candidates, never treat a fuzzy candidate as the exact identity; resolve only one clearly unique harmless spelling variant or ask the administrator. ",
        parameters: {
          type: "OBJECT",
          properties: {
            name: { type: "STRING", description: "Customer's full name, 1 to 80 characters." },
            phone: { type: "STRING", description: "Optional phone number, up to 32 characters." },
          },
          required: ["name"],
        },
      },
    },
    {
      name: "get_device_catalog",
      requiredPermissionGroups: [["devices:view"]],
      declaration: {
        name: "get_device_catalog",
        description: "Read up to one hundred active or non-retired device types, including bilingual names, base price, charger-fee policy, and version. Use this to answer device catalog questions; it does not change catalog settings.",
        parameters: { type: "OBJECT", properties: {} },
      },
    },
    {
      name: "get_financial_summary",
      requiredPermissionGroups: [["finance:view", "reports:view"]],
      declaration: {
        name: "get_financial_summary",
        description: "Read the authoritative aggregate financial report (ledger record count, net ledger balance, and generation time). Does not expose individual customer balances or ledger rows.",
        parameters: { type: "OBJECT", properties: {} },
      },
    },
    {
      name: "list_pending_payments",
      requiredPermissionGroups: [["finance:approve-payment", "finance:create-payment"]],
      declaration: {
        name: "list_pending_payments",
        description: "List up to twenty pending manual, customer QR, and Jawwal Pay payment submissions with submission_id, customer name/code when available, amount, method, note, and submission time. Does not approve or modify payments.",
        parameters: { type: "OBJECT", properties: {} },
      },
    },
    {
      name: "record_and_approve_customer_payment",
      requiredPermissionGroups: [["customers:view"], ["finance:create-payment"], ["finance:approve-payment"]],
      declaration: {
        name: "record_and_approve_customer_payment",
        description: "Record and approve a manual CASH payment for one customer using the app's existing pending-submission and approval workflow. First use lookup_customers and pass its exact customer_code. amount_minor is ILS minor units (100 = ₪1). This action requires the account BIN entered through the separate secure confirmation prompt; never ask for or include BIN in chat arguments.",
        parameters: {
          type: "OBJECT",
          properties: {
            customer_code: { type: "STRING", description: "Exact four-character code returned by lookup_customers." },
            name_hint: { type: "STRING", description: "Optional customer name fragment to resolve a code collision." },
            amount_minor: { type: "INTEGER", description: "Positive amount in ILS minor units; 2000 means ₪20." },
            note: { type: "STRING", description: "Optional payment note, up to 500 characters." },
          },
          required: ["customer_code", "amount_minor"],
        },
      },
    },
    {
      name: "approve_payment_submission",
      requiredPermissionGroups: [["finance:approve-payment"], ["finance:create-payment"]],
      declaration: {
        name: "approve_payment_submission",
        description: "Approve one existing pending customer payment submission from list_pending_payments. Use its exact submission_id and approved amount. Requires the account BIN entered through the separate secure confirmation prompt; never ask for or include BIN in chat arguments.",
        parameters: {
          type: "OBJECT",
          properties: {
            submission_id: { type: "STRING", description: "Exact UUID from list_pending_payments." },
            approved_amount_minor: { type: "INTEGER", description: "Approved amount in ILS minor units, normally the exact pending amount." },
            note: { type: "STRING", description: "Optional approval note." },
          },
          required: ["submission_id", "approved_amount_minor"],
        },
      },
    },
    {
      name: "reject_payment_submission",
      requiredPermissionGroups: [["finance:approve-payment"]],
      declaration: {
        name: "reject_payment_submission",
        description: "Reject one existing pending customer payment submission from list_pending_payments. Use its exact submission_id and provide a concise rejection reason. No BIN is required for rejection.",
        parameters: {
          type: "OBJECT",
          properties: {
            submission_id: { type: "STRING", description: "Exact UUID from list_pending_payments." },
            reason: { type: "STRING", description: "Required reason for rejection." },
          },
          required: ["submission_id", "reason"],
        },
      },
    },
    {
      name: "adjust_customer_finances",
      requiredPermissionGroups: [
        ["customers:view", "customers:read"],
        ["customers:financial-view", "finance:view", "finances:read"],
        ["finance:credit-adjustment", "finance:refund"],
      ],
      declaration: {
        name: "adjust_customer_finances",
        description: "Add customer credit, consume customer credit, or refund a prior positive payment. First use lookup_customers in this same request. For REFUND, also use get_customer_financial_history and pass the exact payment entry_id. The database enforces the exact finance:credit-adjustment or finance:refund permission, prevents over-refunds, and requires secure BIN for adding credit or refunds. Never ask for BIN in chat.",
        parameters: {
          type: "OBJECT",
          properties: {
            action: { type: "STRING", enum: ["ADD_CREDIT", "USE_CREDIT", "REFUND"] },
            customer_code: { type: "STRING" },
            name_hint: { type: "STRING" },
            amount_minor: { type: "INTEGER", description: "Positive amount in ILS minor units; 100 = ₪1." },
            reference_event_id: { type: "STRING", description: "Required for REFUND: exact positive PAYMENT entry_id from get_customer_financial_history." },
            note: { type: "STRING", description: "Optional audit reference, up to 500 characters." },
          },
          required: ["action", "customer_code", "name_hint", "amount_minor"],
        },
      },
    },
    {
      name: "list_customers_above_debt_threshold",
      requiredPermissionGroups: [["customers:view"], ["customers:financial-view", "finance:view", "finances:read"]],
      declaration: {
        name: "list_customers_above_debt_threshold",
        description: "List active customers whose authoritative outstanding balance is greater than a requested threshold. Default threshold is ₪100 and maximum result count is 100. Uses server-calculated balances; returns customer name and balance only.",
        parameters: {
          type: "OBJECT",
          properties: {
            min_balance_minor: { type: "INTEGER", description: "Minimum outstanding balance in ILS minor units; defaults to 10000 (₪100)." },
            limit: { type: "INTEGER", description: "Maximum rows, 1 to 100; defaults to 100." },
          },
        },
      },
    },
    {
      name: "get_customer_financial_summary",
      requiredPermissionGroups: [
        ["customers:view"],
        ["customers:financial-view", "finance:view", "finances:read"],
      ],
      declaration: {
        name: "get_customer_financial_summary",
        description: "Read the authoritative balance for one customer. First call lookup_customers and use the exact returned four-character code; if it collides, provide a name_hint. Requires customer financial-view permission and returns only name, code, and balance in ILS minor units.",
        parameters: {
          type: "OBJECT",
          properties: {
            customer_code: { type: "STRING", description: "Exact four-character code returned by lookup_customers." },
            name_hint: { type: "STRING", description: "Optional customer name fragment to resolve a code collision." },
            business_date: { type: "STRING", description: "Optional exact target business date YYYY-MM-DD; supply it when the user explicitly names a day." },
          },
          required: ["customer_code"],
        },
      },
    },
    {
      name: "get_customer_financial_history",
      requiredPermissionGroups: [["customers:view", "customers:read"], ["customers:financial-view", "finance:view", "finances:read"]],
      declaration: {
        name: "get_customer_financial_history",
        description: "Read up to twenty recent authoritative financial-ledger entries for a customer after lookup_customers in this same request. Includes event type, amount in ILS minor units, reference IDs, and timestamp; never infer or calculate a balance from these rows.",
        parameters: {
          type: "OBJECT",
          properties: {
            customer_code: { type: "STRING" },
            name_hint: { type: "STRING" },
          },
          required: ["customer_code"],
        },
      },
    },
    {
      name: "audit_customer_payment_allocations",
      requiredPermissionGroups: [["customers:view", "customers:read"], ["customers:financial-view", "finance:view", "finances:read"], ["orders:view", "orders:read"]],
      declaration: {
        name: "audit_customer_payment_allocations",
        description: "Audit payment allocation integrity against the authoritative ledger. A global scan returns one summary row per finding plus exact unallocated_payments and due_items arrays (not all historical rows); these arrays contain real database IDs and may be marked details_truncated. A customer-scoped audit requires lookup_customers first and returns the complete payment, order-item, and allocation history. Never invent IDs or detail rows absent from the returned arrays. This tool is read-only and never repairs data.",
        parameters: {
          type: "OBJECT",
          properties: {
            customer_code: { type: "STRING", description: "Optional exact four-character customer code returned by lookup_customers. Omit to scan all active customers." },
            name_hint: { type: "STRING", description: "Optional customer name fragment to disambiguate a shared code." },
            limit: { type: "INTEGER", description: "Maximum findings to return, 1 to 200; defaults to 100." },
          },
        },
      },
    },
    {
      name: "get_customer_account_statement",
      requiredPermissionGroups: [["customers:view", "customers:read"], ["customers:financial-view", "finance:view", "finances:read"], ["orders:view", "orders:read"]],
      declaration: {
        name: "get_customer_account_statement",
        description: "Return one customer's account statement through ONE tool call after lookup_customers. Internally it runs the authoritative customer-scoped payment-allocation audit and the latest financial-ledger history read in parallel. It includes current authoritative balance, total payments, allocated/unallocated amounts, all payment/order-item/allocation details, due amounts, statuses, timestamps, plus up to the latest 20 ledger movements (including credits/refunds when present). The payment/order/allocation detail is the full customer-scoped history; the separate ledger-movement list is bounded to 20 entries, so disclose that limit and never claim it is the full ledger history. Prefer this for a single-customer request such as «اعمل كشف حساب لمحمد». Do NOT also call get_customer_financial_summary, get_customer_financial_history, or audit_customer_payment_allocations for the same customer unless this result is explicitly incomplete or truncated. Never repair or modify data; this is read-only. Requires the exact customer_code and optional matching name_hint returned by lookup_customers.",
        parameters: {
          type: "OBJECT",
          properties: {
            customer_code: { type: "STRING", description: "Required exact four-character customer code returned by lookup_customers." },
            name_hint: { type: "STRING", description: "Optional exact name fragment returned by lookup_customers to disambiguate a code collision." },
          },
          required: ["customer_code"],
        },
      },
    },
    {
      name: "repair_customer_payment_allocations",
      requiredPermissionGroups: [["customers:view", "customers:read"], ["customers:financial-view", "finance:view", "finances:read"], ["orders:view", "orders:read"], ["finance:correction"]],
      declaration: {
        name: "repair_customer_payment_allocations",
        description: "Repair payment distribution only when the database proves that existing unallocated payment money exactly reconciles with recognized unpaid order items and the authoritative ledger. Omit customer_code to process every safely repairable customer in one audited batch; for one customer, first call lookup_customers and pass its exact code and name hint. Keeps genuine leftover credit for future orders, skips ambiguous cases for manual review, never changes payment amounts or the append-only financial ledger, and requires the account BIN through the separate secure confirmation prompt. Never request or send BIN in chat.",
        parameters: {
          type: "OBJECT",
          properties: {
            customer_code: { type: "STRING", description: "Optional exact four-character customer code returned by lookup_customers. Omit to repair all safely reconcilable active customers." },
            name_hint: { type: "STRING", description: "Optional customer name fragment to disambiguate a shared code." },
          },
        },
      },
    },
    {
      name: "get_business_day_orders",
      requiredPermissionGroups: [["orders:view"]],
      declaration: {
        name: "get_business_day_orders",
        description: "Read the complete bounded order list for one business date. Returns exact order IDs, current display numbers, versions, customer names, exact customer codes, item counts, and whether the business day is open or closed. Use this before creating or editing orders on a specific date and before any day renumbering.",
        parameters: {
          type: "OBJECT",
          properties: {
            business_date: { type: "STRING", description: "Business date in YYYY-MM-DD format." },
          },
          required: ["business_date"],
        },
      },
    },
    {
      name: "renumber_day_orders",
      requiredPermissionGroups: [["orders:view"], ["orders:renumber-day"]],
      declaration: {
        name: "renumber_day_orders",
        description: "Renumber every order in one open business day using the canonical app command. First call get_business_day_orders in this same request; pass every exact order_id once in the intended final order. Never invent IDs or omit orders. Closed days and days over the 200-order safety limit cannot be renumbered.",
        parameters: {
          type: "OBJECT",
          properties: {
            business_date: { type: "STRING" },
            ordered_order_ids: { type: "ARRAY", items: { type: "STRING" }, description: "Every exact order_id returned by get_business_day_orders, arranged in the desired new sequence." },
          },
          required: ["business_date", "ordered_order_ids"],
        },
      },
    },
    {
      name: "get_customer_orders",
      requiredPermissionGroups: [["customers:view", "customers:read"], ["orders:view", "orders:read"]],
      declaration: {
        name: "get_customer_orders",
        description: "Read a customer's recent orders and item delivery/financial statuses. Returns exact order_id, business_date, order_status, item states, and business-day open/closed metadata. First call lookup_customers and use the exact returned four-character code; if it collides, provide a name_hint. Before any order-creation request, ALWAYS read this first for the exact target day: pass the explicit YYYY-MM-DD date if the user named one; otherwise pass today's Palestine business date. This date filter must be used even if older than the ten most recent orders. Compare the returned order and day status; append to an existing non-cancelled order instead of creating a duplicate. No order changes are performed.",
        parameters: {
          type: "OBJECT",
          properties: {
            customer_code: { type: "STRING", description: "Exact four-character code returned by lookup_customers." },
            name_hint: { type: "STRING", description: "Optional customer name fragment to resolve a code collision." },
            business_date: { type: "STRING", description: "Optional exact target date YYYY-MM-DD. Supply it when the user explicitly names a date." },
          },
          required: ["customer_code"],
        },
      },
    },
    {
      name: "create_order_with_items",
      requiredPermissionGroups: [["customers:view", "customers:read"], ["orders:create"], ["orders:edit", "orders:write"]],
      declaration: {
        name: "create_order_with_items",
        description: "Create one complete customer order and all its items atomically. Before creating, ALWAYS call lookup_customers, get_customer_orders, get_business_day_orders, and get_device_catalog. Determine the target date: if the user explicitly names a date, convert it to business_date (YYYY-MM-DD); for DD-MM without a year use the current Palestine year only when the weekday/date is consistent, otherwise ask for the year; otherwise omit business_date so the server uses today in Palestine time. If get_customer_orders shows a non-cancelled order for this same target date, NEVER call this create capability: add the requested device(s) to that exact existing order with add_item_to_existing_order. This rule applies even if the user forgot an earlier order exists. Do not create a second order for the same customer/day. If the target business day is closed, set requires_bin_confirmation=true; the secure UI will request BIN and only Super Admin can reopen a closed day. If no order exists for the target date, create one; if the day itself does not exist, the canonical OPEN_DAY command creates it only when the account has settings:manage. For a phone with no brand/model specified, use Xiaomi (هاتف شاومي); for non-phone devices use the exact active catalog type. Set has_charger=true only when explicitly requested, otherwise false. manual_price_minor is only for the catalog Other device type. Do not deliver or charge items.",
        parameters: {
          type: "OBJECT",
          properties: {
            customer_code: { type: "STRING", description: "Exact four-character code returned by lookup_customers." },
            name_hint: { type: "STRING", description: "Optional customer name fragment to disambiguate a code collision." },
            items: {
              type: "ARRAY",
              items: {
                type: "OBJECT",
                properties: {
                  device_name: { type: "STRING", description: "Exact active catalog type for non-phone devices. For a generic phone without a specified brand/model, use Xiaomi (هاتف شاومي); the database also defaults an omitted phone type to Xiaomi." },
                  has_charger: { type: "BOOLEAN", description: "true only when the user explicitly says the device has a charger. If omitted, default to false (without charger)." },
                  manual_price_minor: { type: "INTEGER", description: "Optional positive ILS minor units, only for the catalog's Other device type." },
                },
                required: [],
              },
            },
            notes: { type: "STRING", description: "Optional order notes, up to 500 characters." },
            business_date: { type: "STRING", description: "Optional explicit target business date YYYY-MM-DD. Omit unless the user explicitly names a date." },
            requires_bin_confirmation: { type: "BOOLEAN", description: "Set true only when the selected business day is closed; server rechecks the day and BIN." },
          },
          required: ["customer_code", "items"],
        },
      },
    },
    {
      name: "create_orders_batch",
      requiredPermissionGroups: [["customers:view", "customers:read"], ["orders:create"], ["orders:edit", "orders:write"]],
      declaration: {
        name: "create_orders_batch",
        description: "Create orders for multiple DIFFERENT customers in one database batch for TODAY only. Do not use this tool when the user explicitly names another date; use create_order_with_items separately for each customer with the exact business_date. Before batching, read each customer's orders for today and the business-day status. Include only customers who have no non-cancelled order today. If a customer already has an order today, do not include them in this batch; add their requested devices to that exact existing order with add_item_to_existing_order instead. First resolve every customer with lookup_customers and fetch the active device catalog; pass each exact customer_code and the matching name_hint when needed. Group all requested items for each customer into that customer's single order. Expand quantities into one item entry per physical device (two phones means two repeated item entries in the same order). If the user specifies a phone brand/model, resolve that exact active catalog type; if it is not available, ask instead of silently changing the brand. Only a generic phone with no specified brand/model defaults to Xiaomi (هاتف شاومي). For non-phone devices use exact active catalog names. Do not include the same customer twice, do not use this for editing existing orders, and do not use it if any customer is ambiguous or unresolved. Set has_charger=true only when explicitly requested, otherwise false. The database returns a separate confirmed result for each customer; partial failures do not imply other customers failed. Supports 2 to 10 customers per batch.",
        parameters: {
          type: "OBJECT",
          properties: {
            orders: {
              type: "ARRAY",
              description: "Two to ten distinct customer orders. One object per customer.",
              items: {
                type: "OBJECT",
                properties: {
                  customer_code: { type: "STRING", description: "Exact four-character code returned by lookup_customers." },
                  name_hint: { type: "STRING", description: "Optional customer name fragment to disambiguate a code collision." },
                  items: {
                    type: "ARRAY",
                    items: {
                      type: "OBJECT",
                      properties: {
                        device_name: { type: "STRING", description: "Exact active catalog type for non-phone devices. Generic phone defaults to Xiaomi." },
                        has_charger: { type: "BOOLEAN", description: "True only when the user explicitly says the device has a charger; otherwise false." },
                        manual_price_minor: { type: "INTEGER", description: "Optional positive ILS minor units, only for the catalog's Other device type." },
                      },
                      required: ["device_name"],
                    },
                  },
                  notes: { type: "STRING", description: "Optional order notes, up to 500 characters." },
                },
                required: ["customer_code", "items"],
              },
            },
          },
          required: ["orders"],
        },
      },
    },
    {
      name: "add_order_items_batch",
      requiredPermissionGroups: [["customers:view", "customers:read"], ["orders:view", "orders:read"], ["orders:edit", "orders:write"], ["devices:view"]],
      declaration: {
        name: "add_order_items_batch",
        description: "Add devices to multiple existing customer orders in ONE database batch only when every target order is on an open business day and is not delivered. If any target order is delivered or its day is closed, do not use this batch tool; call add_item_to_existing_order for that order with requires_bin_confirmation=true so the secure BIN flow and Super Admin-only closed-day reopening rules apply. First resolve each customer with lookup_customers, fetch each exact target order with get_customer_orders, and fetch the active device catalog. Pass only exact customer_code, matching name_hint, order_id, and device_type_id from those reads. Expand quantities into one item entry per physical device. For generic phones, use the Xiaomi catalog device ID; for a specified brand/model, use its exact catalog ID and ask if unavailable rather than substituting. has_charger=true only when explicitly requested; otherwise false. Never use this to create a new order. Supports 2 to 20 item additions; each item is independently confirmed and idempotent. Partial failures do not imply other items failed.",
        parameters: {
          type: "OBJECT",
          properties: {
            items: {
              type: "ARRAY",
              description: "Two to twenty device additions. One object per physical device.",
              items: {
                type: "OBJECT",
                properties: {
                  customer_code: { type: "STRING", description: "Exact four-character customer code returned by lookup_customers." },
                  name_hint: { type: "STRING", description: "Optional matching name fragment from lookup_customers." },
                  order_id: { type: "STRING", description: "Exact existing order ID returned by get_customer_orders for this customer." },
                  device_type_id: { type: "STRING", description: "Exact active catalog device_type_id returned by get_device_catalog." },
                  has_charger: { type: "BOOLEAN", description: "True only when the user explicitly requests a charger." },
                  manual_price_minor: { type: "INTEGER", description: "Optional positive ILS minor units, only for catalog Other." },
                },
                required: ["customer_code", "order_id", "device_type_id"],
              },
            },
          },
          required: ["items"],
        },
      },
    },
    {
      name: "add_item_to_existing_order",
      requiredPermissionGroups: [["customers:view", "customers:read"], ["orders:view", "orders:read"], ["orders:edit", "orders:write"], ["devices:view"]],
      declaration: {
        name: "add_item_to_existing_order",
        description: "Add one catalog device item to an EXISTING order for the verified customer. First call lookup_customers, get_customer_orders, and get_device_catalog. Use the exact order_id and target business_date from those reads. This is the required path whenever a non-cancelled order already exists for the same customer and target day; never create a second order. For a generic phone use Xiaomi (هاتف شاومي); for other devices use the exact active catalog type. has_charger=true only when explicitly requested, otherwise false. If the order status is delivered, or its business day is closed, set requires_bin_confirmation=true so the secure UI requests BIN. The database independently rechecks the customer/session proof, order ownership, current order/day status and permissions. A closed day may only be reopened by Super Admin with BIN; ordinary admins cannot bypass this restriction. For an open day with a non-delivered order, no BIN is needed. manual_price_minor is allowed only for the catalog Other device type.",
        parameters: {
          type: "OBJECT",
          properties: {
            customer_code: { type: "STRING", description: "Exact four-character customer code returned by lookup_customers." },
            name_hint: { type: "STRING", description: "Optional name fragment to disambiguate a customer-code collision." },
            order_id: { type: "STRING", description: "Exact existing order_id returned by get_customer_orders for this customer." },
            device_type_id: { type: "STRING", description: "Exact active device_type_id returned by get_device_catalog. May be omitted for a generic phone; the server then resolves Xiaomi automatically." },
            device_name: { type: "STRING", description: "Optional exact catalog name; for a generic phone without brand/model, use هاتف شاومي. Non-phone devices must specify their exact catalog name." },
            has_charger: { type: "BOOLEAN", description: "true only when the user explicitly says with charger; omitted means false (without charger)." },
            manual_price_minor: { type: "INTEGER", description: "Optional positive ILS minor units, accepted only for the catalog Other device type." },
            requires_bin_confirmation: { type: "BOOLEAN", description: "Set true when the order is delivered or its business day is closed; the server independently verifies this." }
          },
          required: ["customer_code", "order_id"]
        }
      }
    },
    {
      name: "deliver_order_item",
      requiredPermissionGroups: [["customers:view", "customers:read"], ["orders:view", "orders:read"], ["orders:deliver"]],
      declaration: {
        name: "deliver_order_item",
        description: "Deliver one exact order item returned by get_customer_orders for the customer identified in this same turn. This invokes the canonical delivery/financial recognition path and requires BIN through the separate secure confirmation prompt; never ask for BIN in chat arguments.",
        parameters: {
          type: "OBJECT",
          properties: {
            customer_code: { type: "STRING", description: "Exact four-character code returned by lookup_customers." },
            name_hint: { type: "STRING", description: "Optional customer name fragment to disambiguate a code collision." },
            item_id: { type: "STRING", description: "Exact item_id returned by get_customer_orders." },
          },
          required: ["customer_code", "item_id"],
        },
      },
    },
    {
      name: "cancel_order_item",
      requiredPermissionGroups: [["customers:view", "customers:read"], ["orders:view", "orders:read"], ["orders:cancel"]],
      declaration: {
        name: "cancel_order_item",
        description: "Cancel one exact order item returned by get_customer_orders for the customer identified in this same turn. The canonical command applies any required financial reversal and requires BIN through the separate secure confirmation prompt.",
        parameters: {
          type: "OBJECT",
          properties: {
            customer_code: { type: "STRING", description: "Exact four-character code returned by lookup_customers." },
            name_hint: { type: "STRING", description: "Optional customer name fragment to disambiguate a code collision." },
            item_id: { type: "STRING", description: "Exact item_id returned by get_customer_orders." },
            reason: { type: "STRING", description: "Optional cancellation reason, up to 500 characters." },
          },
          required: ["customer_code", "item_id"],
        },
      },
    },
    {
      name: "cancel_order",
      requiredPermissionGroups: [["orders:view"], ["orders:cancel"]],
      declaration: {
        name: "cancel_order",
        description: "Cancel one complete order returned by get_customer_orders for the customer identified in this same turn. The canonical command applies required item-level financial reversals and requires BIN through the separate secure confirmation prompt.",
        parameters: {
          type: "OBJECT",
          properties: {
            customer_code: { type: "STRING", description: "Exact four-character code returned by lookup_customers." },
            name_hint: { type: "STRING", description: "Optional customer name fragment to disambiguate a code collision." },
            order_id: { type: "STRING", description: "Exact order_id returned by get_customer_orders." },
            reason: { type: "STRING", description: "Optional cancellation reason, up to 500 characters." },
          },
          required: ["customer_code", "order_id"],
        },
      },
    },
    {
      name: "list_customer_history_requests",
      requiredPermissionGroups: [["customers:edit", "customers:write", "customers:manage", "customer_accounts:manage", "customer_accounts:reset", "admin:manage"]],
      declaration: {
        name: "list_customer_history_requests",
        description: "List pending requests from customers asking for temporary access to their complete order history. This is the existing admin history-access workflow; approved access lasts 24 hours.",
        parameters: { type: "OBJECT", properties: {} },
      },
    },
    {
      name: "review_customer_history_request",
      requiredPermissionGroups: [["customers:edit", "customers:write", "customers:manage", "customer_accounts:manage", "customer_accounts:reset", "admin:manage"]],
      declaration: {
        name: "review_customer_history_request",
        description: "Approve or reject one exact pending customer history-access request returned by list_customer_history_requests. Approval grants the existing 24-hour server-side access window; rejection grants no access.",
        parameters: {
          type: "OBJECT",
          properties: {
            request_id: { type: "STRING", description: "Exact request ID returned by list_customer_history_requests." },
            decision: { type: "STRING", enum: ["APPROVE", "REJECT"] },
          },
          required: ["request_id", "decision"],
        },
      },
    },
    {
      name: "get_customer_goal_proposal",
      requiredPermissionGroups: [["goals:manage"]],
      declaration: {
        name: "get_customer_goal_proposal",
        description: "Generate the official app goal proposal for one customer from the last 28 days of delivered, financially recognized, non-replacement devices. Returns server-generated target, duration, bonus, and expiry; do not invent these values.",
        parameters: {
          type: "OBJECT",
          properties: {
            customer_id: { type: "STRING", description: "Exact customer_id returned by get_goals_overview." },
          },
          required: ["customer_id"],
        },
      },
    },
    {
      name: "create_customer_goal",
      requiredPermissionGroups: [["goals:manage"]],
      declaration: {
        name: "create_customer_goal",
        description: "Create one active goal for a customer. Use customer_id from get_goals_overview. If the user did not explicitly supply all target, duration, and bonus values, omit all three and the database will use the app's official activity-based goal generator. Never invent a partial proposal.",
        parameters: {
          type: "OBJECT",
          properties: {
            customer_id: { type: "STRING", description: "Exact active customer_id from get_goals_overview." },
            target_quantity: { type: "INTEGER", description: "Optional explicit target. If supplied, duration_days and bonus_amount_minor must also be supplied." },
            duration_days: { type: "INTEGER", description: "Optional explicit duration from 3 through 15 days." },
            bonus_amount_minor: { type: "INTEGER", description: "Optional explicit bonus in ILS minor units, capped at 20 per target device." },
          },
          required: ["customer_id"],
        },
      },
    },
    {
      name: "approve_goal_request",
      requiredPermissionGroups: [["goals:approve"]],
      declaration: {
        name: "approve_goal_request",
        description: "Approve one exact pending goal request returned by get_goals_overview. If the user did not explicitly supply all target, duration, and bonus values, omit all three and the database uses the app generator, preserving a valid requested target when present.",
        parameters: {
          type: "OBJECT",
          properties: {
            request_id: { type: "STRING", description: "Exact pending request_id returned by get_goals_overview." },
            target_quantity: { type: "INTEGER" },
            duration_days: { type: "INTEGER" },
            bonus_amount_minor: { type: "INTEGER" },
          },
          required: ["request_id"],
        },
      },
    },
    {
      name: "reject_goal_request",
      requiredPermissionGroups: [["goals:approve"]],
      declaration: {
        name: "reject_goal_request",
        description: "Reject one exact pending goal request returned by get_goals_overview with a required reason.",
        parameters: {
          type: "OBJECT",
          properties: {
            request_id: { type: "STRING" },
            reason: { type: "STRING", description: "Required rejection reason, 2 to 500 characters." },
          },
          required: ["request_id", "reason"],
        },
      },
    },
    {
      name: "update_customer_goal",
      requiredPermissionGroups: [["goals:manage"]],
      declaration: {
        name: "update_customer_goal",
        description: "Update target, duration, or bonus of an active goal returned by get_goals_overview. Never change progress. Use its current version for optimistic conflict protection.",
        parameters: {
          type: "OBJECT",
          properties: {
            goal_id: { type: "STRING" },
            expected_version: { type: "INTEGER" },
            target_quantity: { type: "INTEGER" },
            duration_days: { type: "INTEGER" },
            bonus_amount_minor: { type: "INTEGER" },
          },
          required: ["goal_id", "expected_version"],
        },
      },
    },
    {
      name: "cancel_customer_goal",
      requiredPermissionGroups: [["goals:manage"]],
      declaration: {
        name: "cancel_customer_goal",
        description: "Cancel one active goal returned by get_goals_overview using the app's existing admin cancellation workflow.",
        parameters: {
          type: "OBJECT",
          properties: {
            goal_id: { type: "STRING" },
            reason: { type: "STRING", description: "Optional cancellation reason, up to 500 characters." },
          },
          required: ["goal_id"],
        },
      },
    },
    {
      name: "review_goal_cancellation",
      requiredPermissionGroups: [["goals:approve", "goals:manage"]],
      declaration: {
        name: "review_goal_cancellation",
        description: "Approve or reject a pending customer goal-cancellation request using the existing admin review workflow.",
        parameters: {
          type: "OBJECT",
          properties: {
            goal_id: { type: "STRING" },
            approve: { type: "BOOLEAN" },
            reason: { type: "STRING", description: "Optional review note, up to 500 characters." },
          },
          required: ["goal_id", "approve"],
        },
      },
    },
    {
      name: "list_subordinate_admins",
      requiredPermissionGroups: [["admin:manage"]],
      declaration: {
        name: "list_subordinate_admins",
        description: "List subordinate admin accounts using the original admin-management RPC. Returns only account IDs, names, usernames, email, role, active state, version and creation time; never credentials or BINs.",
        parameters: { type: "OBJECT", properties: {} },
      },
    },
    {
      name: "get_admin_custom_permissions",
      requiredPermissionGroups: [["admin:manage"]],
      superAdminOnly: true,
      declaration: {
        name: "get_admin_custom_permissions",
        description: "Read the existing custom permission overrides for one exact subordinate admin ID returned by list_subordinate_admins.",
        parameters: {
          type: "OBJECT",
          properties: { target_admin_id: { type: "STRING" } },
          required: ["target_admin_id"],
        },
      },
    },
    {
      name: "get_admin_audit_logs",
      requiredPermissionGroups: [["admin:manage"]],
      declaration: {
        name: "get_admin_audit_logs",
        description: "Read up to one hundred recent admin audit events, optionally limited to one exact subordinate admin ID.",
        parameters: {
          type: "OBJECT",
          properties: { target_admin_id: { type: "STRING" } },
        },
      },
    },
    {
      name: "set_admin_permission",
      requiredPermissionGroups: [["admin:manage"]],
      superAdminOnly: true,
      declaration: {
        name: "set_admin_permission",
        description: "Grant or explicitly revoke one permission for a subordinate admin through the original super-admin-only RPC. First list admins and current custom permissions; use the exact target ID and change only the permission explicitly requested. The database requires the secure super-admin BIN prompt.",
        parameters: {
          type: "OBJECT",
          properties: {
            target_admin_id: { type: "STRING" },
            permission: { type: "STRING", enum: ["orders:view","orders:create","orders:override-debt-limit","orders:edit","orders:deliver","orders:cancel","orders:correct","orders:renumber-day","customers:view","customers:create","customers:edit","customers:deactivate","customers:debt-limit","customers:charger-exemption","customers:financial-view","finance:view","finance:create-payment","finance:approve-payment","finance:refund","finance:correction","finance:credit-adjustment","devices:view","devices:manage","devices:pricing","devices:charger-policy","settings:manage","ai:use","ai:manage","admin:manage","sync:manage","goals:view","goals:requests:view","goals:approve","goals:manage"] },
            is_grant: { type: "BOOLEAN" },
          },
          required: ["target_admin_id","permission","is_grant"],
        },
      },
    },
    {
      name: "suspend_admin",
      requiredPermissionGroups: [["admin:manage"]],
      superAdminOnly: true,
      declaration: {
        name: "suspend_admin",
        description: "Suspend one exact subordinate admin returned by list_subordinate_admins. The original RPC blocks self-suspension and requires the secure super-admin BIN prompt.",
        parameters: {
          type: "OBJECT",
          properties: { target_admin_id: { type: "STRING" } },
          required: ["target_admin_id"],
        },
      },
    },
    {
      name: "activate_admin",
      requiredPermissionGroups: [["admin:manage"]],
      superAdminOnly: true,
      declaration: {
        name: "activate_admin",
        description: "Reactivate one exact subordinate admin returned by list_subordinate_admins through the original super-admin-only RPC; secure super-admin BIN prompt required.",
        parameters: {
          type: "OBJECT",
          properties: { target_admin_id: { type: "STRING" } },
          required: ["target_admin_id"],
        },
      },
    },
    {
      name: "get_business_hours_settings",
      requiredPermissionGroups: [["settings:manage"]],
      declaration: {
        name: "get_business_hours_settings",
        description: "Read the current shared public business-hours configuration using the app's existing business-hours endpoint.",
        parameters: { type: "OBJECT", properties: {} },
      },
    },
    {
      name: "update_business_hours_settings",
      requiredPermissionGroups: [["settings:manage"]],
      declaration: {
        name: "update_business_hours_settings",
        description: "Update only the explicitly requested business-hours fields. First call get_business_hours_settings in this same request and preserve every field the user did not ask to change. Times must be 24-hour HH:MM. The original endpoint re-checks the active admin session and settings:manage permission before saving.",
        parameters: {
          type: "OBJECT",
          properties: {
            is_active: { type: "BOOLEAN" },
            today_open_time: { type: "STRING" },
            today_close_time: { type: "STRING" },
            tomorrow_open_time: { type: "STRING" },
            tomorrow_close_time: { type: "STRING" },
            tomorrow_description: { type: "STRING", description: "Optional note for tomorrow, up to 300 characters." },
          },
        },
      },
    },
    {
      name: "get_jawwal_pay_recipient",
      requiredPermissionGroups: [["settings:manage"]],
      declaration: {
        name: "get_jawwal_pay_recipient",
        description: "Read the centrally configured public Jawwal Pay recipient number using the same authenticated RPC used by the app. This number is also visible to customers.",
        parameters: { type: "OBJECT", properties: {} },
      },
    },
    {
      name: "update_jawwal_pay_recipient",
      requiredPermissionGroups: [["settings:manage"]],
      declaration: {
        name: "update_jawwal_pay_recipient",
        description: "Change the shared Jawwal Pay recipient number used by all customers. Requires an exact Palestinian mobile number in 05xxxxxxxx format; the original database RPC rechecks the active admin session and settings:manage permission.",
        parameters: {
          type: "OBJECT",
          properties: { recipient_phone: { type: "STRING", description: "Palestinian mobile number in 05xxxxxxxx format." } },
          required: ["recipient_phone"],
        },
      },
    },
    {
      name: "get_local_sync_status",
      requiredPermissionGroups: [["sync:manage"]],
      declaration: {
        name: "get_local_sync_status",
        description: "Read a sanitized, device-local Sync Center snapshot supplied by the app: pending, blocked, failed and BIN-required counts, last pull time, online state, and recent error classes. It never returns command payloads, customer data, or IDs.",
        parameters: { type: "OBJECT", properties: {} },
      },
    },
    {
      name: "request_manual_sync",
      requiredPermissionGroups: [["sync:manage"]],
      declaration: {
        name: "request_manual_sync",
        description: "Run the app's existing manual sync cycle on this device only when the user explicitly asks to sync now or refresh data. This is a client-local action; the server verifies the active session and sync:manage permission before asking the app to execute it.",
        parameters: { type: "OBJECT", properties: {} },
      },
    },
    {
      name: "get_sarah_ai_provider_settings",
      requiredPermissionGroups: [["ai:manage"]],
      declaration: {
        name: "get_sarah_ai_provider_settings",
        description: "Read Sarah's current provider configuration without exposing the API key. Returns only provider/model, generation settings, enabled state, and whether a key exists.",
        parameters: { type: "OBJECT", properties: {} },
      },
    },
    {
      name: "update_sarah_ai_provider_settings",
      requiredPermissionGroups: [["ai:manage"]],
      declaration: {
        name: "update_sarah_ai_provider_settings",
        description: "Update Sarah's Gemini model and supported generation settings while preserving the existing secret API key. Never ask for, accept, or send an API key through chat. If no key is configured, tell the admin to enter it through the secure AI settings screen.",
        parameters: {
          type: "OBJECT",
          properties: {
            model_id: { type: "STRING", description: "Gemini model identifier, for example gemini-3.8-flash or gemini-4-hydrogen." },
            temperature: { type: "NUMBER", description: "Optional value from 0 to 2." },
            max_output_tokens: { type: "INTEGER", description: "Optional integer from 1 to 4096." },
            timeout_ms: { type: "INTEGER", description: "Optional integer from 5000 to 120000." },
          },
          required: ["model_id"],
        },
      },
    },
    {
      name: "test_sarah_ai_provider_connection",
      requiredPermissionGroups: [["ai:manage"]],
      declaration: {
        name: "test_sarah_ai_provider_connection",
        description: "Test the currently configured Sarah provider connection without returning or revealing its API key.",
        parameters: { type: "OBJECT", properties: {} },
      },
    },
    {
      name: "clear_sarah_ai_provider_settings",
      requiredPermissionGroups: [["ai:manage"]],
      declaration: {
        name: "clear_sarah_ai_provider_settings",
        description: "Disable and clear Sarah's provider configuration only when the user explicitly asks to remove or disable it. Never use this as a routine troubleshooting action.",
        parameters: { type: "OBJECT", properties: {} },
      },
    },
    {
      name: "get_goals_overview",
      requiredPermissionGroups: [["goals:view", "goals:manage", "goals:requests:view", "goals:approve"]],
      declaration: {
        name: "get_goals_overview",
        description: "Read goals and customer goal requests allowed by the current admin permissions. Optionally filter by a customer name fragment. Returns at most fifteen matching goal/request records and no mutation controls.",
        parameters: {
          type: "OBJECT",
          properties: {
            customer_name: { type: "STRING", description: "Optional customer name fragment, 2 to 64 characters." },
          },
        },
      },
    },
  ] as const;

export const readOnlyCapabilityNames = new Set<string>([
    "lookup_customers", "get_customer_profile", "lookup_customer_accounts", "list_customers_with_phone",
    "list_customers_above_debt_threshold",
    "get_device_catalog", "get_financial_summary", "list_pending_payments",
    "get_customer_financial_summary", "get_customer_financial_history",
    "audit_customer_payment_allocations", "get_customer_account_statement", "get_business_day_orders", "get_customer_orders", "list_customer_history_requests",
    "get_customer_goal_proposal", "get_goals_overview", "list_subordinate_admins",
    "get_admin_custom_permissions", "get_admin_audit_logs", "get_business_hours_settings",
    "get_jawwal_pay_recipient", "get_local_sync_status", "get_sarah_ai_provider_settings",
    "test_sarah_ai_provider_connection",
  ]);
  export const readPrerequisites: Record<string, string[]> = {
    get_customer_profile: ["lookup_customers"],
    get_customer_financial_summary: ["lookup_customers"],
    get_customer_financial_history: ["lookup_customers"],
    get_customer_orders: ["lookup_customers"],
    audit_customer_payment_allocations: [],
    get_customer_account_statement: ["lookup_customers"],
  };
  export const deferredMutationPrerequisites: Record<string, string[]> = {
    create_order_with_items: ["lookup_customers", "get_customer_orders", "get_business_day_orders", "get_device_catalog"],
    create_orders_batch: ["lookup_customers", "get_customer_orders", "get_business_day_orders", "get_device_catalog"],
    add_order_items_batch: ["lookup_customers", "get_customer_orders", "get_device_catalog"],
    add_item_to_existing_order: ["lookup_customers", "get_customer_orders", "get_device_catalog"],
    record_and_approve_customer_payment: ["lookup_customers"],
    approve_payment_submission: ["list_pending_payments"],
    reject_payment_submission: ["list_pending_payments"],
    create_customer: ["lookup_customers"],
    update_customer_profile: ["lookup_customers"],
    adjust_customer_finances: ["lookup_customers"],
    repair_customer_payment_allocations: ["audit_customer_payment_allocations"],
    update_customer_protected_settings: ["lookup_customers"],
    deliver_order_item: ["lookup_customers", "get_customer_orders"],
    cancel_order_item: ["lookup_customers", "get_customer_orders"],
    cancel_order: ["lookup_customers", "get_customer_orders"],
    set_customer_active_status: ["lookup_customer_accounts"],
    create_device_type: ["get_device_catalog"],
    update_device_type: ["get_device_catalog"],
    retire_device_type: ["get_device_catalog"],
    renumber_day_orders: ["get_business_day_orders"],
    review_customer_history_request: ["list_customer_history_requests"],
    create_customer_goal: ["get_goals_overview"],
    approve_goal_request: ["get_goals_overview"],
    reject_goal_request: ["get_goals_overview"],
    update_customer_goal: ["get_goals_overview"],
    cancel_customer_goal: ["get_goals_overview"],
    review_goal_cancellation: ["get_goals_overview"],
    set_admin_permission: ["list_subordinate_admins", "get_admin_custom_permissions"],
    suspend_admin: ["list_subordinate_admins"],
    activate_admin: ["list_subordinate_admins"],
    update_business_hours_settings: ["get_business_hours_settings"],
    update_jawwal_pay_recipient: ["get_jawwal_pay_recipient"],
    update_sarah_ai_provider_settings: ["get_sarah_ai_provider_settings"],
    clear_sarah_ai_provider_settings: ["get_sarah_ai_provider_settings"],
    send_sms: [],
    request_manual_sync: [],
  };
  export const binProtectedCapabilityNames = new Set<string>([
    "record_and_approve_customer_payment","approve_payment_submission","adjust_customer_finances",
    "update_customer_protected_settings","deliver_order_item","cancel_order_item","cancel_order",
    "set_customer_active_status","set_admin_permission","suspend_admin","activate_admin",
    "repair_customer_payment_allocations","create_order_with_items","add_item_to_existing_order",
  ]);

/** Payment wrappers verify BIN inside their own transaction AFTER idempotency lookup. Skipping the separate preflight lets a completed request replay its saved result without asking for BIN again; invalid attempts are still committed by the wrapper. */
export function shouldPreflightBin(toolName: string, args: Record<string, unknown>): boolean {
  if (toolName === "create_order_with_items" || toolName === "add_item_to_existing_order") {
    return args.requires_bin_confirmation === true;
  }
  if (!binProtectedCapabilityNames.has(toolName)) return false;
  if (toolName === "record_and_approve_customer_payment" || toolName === "approve_payment_submission") return false;
  if (toolName === "adjust_customer_finances") {
    const action = typeof args.action === "string" ? args.action.trim().toUpperCase() : "";
    return action === "ADD_CREDIT" || action === "REFUND";
  }
  return true;
}

export const capabilitySuccessModes: Record<string, "exists_true"> = {
  // business-hours returns { config, exists: true } rather than { ok: true }.
  update_business_hours_settings: "exists_true",
};

/**
 * Permission requirements that depend on the requested operation/fields.
 * Static capability exposure is intentionally broad enough for any permitted
 * sub-operation; this preflight narrows the exact action before an RPC is sent.
 */
export function requiredArgumentPermissions(
  capabilityName: string,
  args: Record<string, unknown>,
): string[] {
  if (capabilityName === "adjust_customer_finances") {
    const action = typeof args.action === "string" ? args.action.trim().toUpperCase() : "";
    if (action === "REFUND") return ["finance:refund"];
    if (action === "ADD_CREDIT" || action === "USE_CREDIT") return ["finance:credit-adjustment"];
  }
  if (capabilityName === "update_customer_protected_settings") {
    const required: string[] = [];
    if (args.debt_limit_minor !== undefined && args.debt_limit_minor !== null) {
      required.push("customers:debt-limit");
    }
    if (args.charger_fee_exempt !== undefined && args.charger_fee_exempt !== null) {
      required.push("customers:charger-exemption");
    }
    return required;
  }
  return [];
}
