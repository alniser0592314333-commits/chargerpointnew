import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

describe("Sarah phone defaults and secure payment confirmation", () => {
  const edge = readFileSync("supabase/functions/sarah-ai-chat/index.ts", "utf8");
  const capabilityRegistry = readFileSync("supabase/functions/sarah-ai-chat/capabilityRegistry.ts", "utf8");
  const migration = readFileSync(
    "supabase/migrations/20261128131216_sarah_phone_defaults_and_super_admin_payment_review.sql",
    "utf8",
  );
  const existingOrderMigration = readFileSync(
    "supabase/migrations/20261128131341_sarah_add_item_database_defaults.sql",
    "utf8",
  );
  const chatService = readFileSync("src/services/ai/sarahChatService.ts", "utf8");
  const chatPage = readFileSync("src/components/pages/SarahChatPage.tsx", "utf8");

  const binOrderMigration = readFileSync(
    "supabase/migrations/20261127270000_sarah_ai_freeze_bin_payment_intent.sql",
    "utf8",
  );
  const goalMigration = readFileSync(
    "supabase/migrations/20261127130000_sarah_ai_goal_management_capabilities.sql",
    "utf8",
  );
  const addOrderItemMigration = readFileSync(
    "supabase/migrations/20261127260000_sarah_ai_add_item_to_existing_order.sql",
    "utf8",
  );
  const protectedSettingsMigration = readFileSync(
    "supabase/migrations/20261127210000_sarah_ai_customer_protected_settings.sql",
    "utf8",
  );
  const customerStatusBinMigration = readFileSync(
    "supabase/migrations/20261129104907_sarah_ai_customer_status_bin_confirmation.sql",
    "utf8",
  );
  const financeAdjustmentMigration = readFileSync(
    "supabase/migrations/20261127230000_sarah_ai_customer_financial_adjustments.sql",
    "utf8",
  );
  const canonicalSyncMigration = readFileSync(
    "supabase/migrations/00116_restore_canonical_sync_command_contract.sql",
    "utf8",
  );


  it("defaults a generic or unspecified phone to Xiaomi without asking", () => {
    expect(edge).toContain('const genericPhoneNames = new Set(["جوال", "هاتف", "موبايل"');
    expect(edge).toContain('? "هاتف شاومي"');
    expect(capabilityRegistry).toContain("the server resolves Xiaomi");
    expect(migration).toContain("'هاتف شاومي'");
    expect(migration).toContain("'cellphone'");
  });

  it("defaults an omitted charger flag to false but rejects malformed values", () => {
    expect(edge).toContain("const hasCharger = chargerInput === true");
    expect(edge).toContain("chargerInput !== undefined && chargerInput !== null && typeof chargerInput !== \"boolean\"");
    expect(migration).toContain("ITEM_CHARGER_SELECTION_INVALID");
    expect(migration).toContain("Missing or JSON null means no charger");
    expect(existingOrderMigration).toContain("v_resolved_device_type_id := p_device_type_id");
    expect(existingOrderMigration).toContain("Default Xiaomi phone type is unavailable");
    expect(existingOrderMigration).toContain("COALESCE(p_has_charger,false)");
  });

  it("keeps BIN in the separate secure transport and never in chat history", () => {
    expect(edge).toContain("const actionBin = confirmationMode && typeof body.bin === \"string\"");
    expect(edge).toContain("p_bin: actionBin");
    expect(chatService).toContain("if (bin) requestBody.bin = bin");
    expect(chatService).toContain("requestBody.confirmationAction = { token: confirmationAction.token }");
    expect(chatPage).toContain("لن يُضاف إلى المحادثة أو سجل الرسائل أو يُرسل إلى Gemini");
    expect(chatPage).toContain("sendWithLocalActions(");
  });

  it("allows Super Admin payment review by role while ordinary admins remain permission-gated", () => {
    expect(migration).toContain("public.review_qr_payment_submission");
    expect(migration).toContain("a.role IN ('SUPER_ADMIN', 'Super Admin')");
    expect(migration).toContain("finance:approve-payment");
    expect(migration).toContain("AND NOT EXISTS (");
    expect(edge).toContain("/Missing payment (review|creation) permission/i.test(toolErrorMessage)");
    expect(edge).toContain("AI_CAPABILITY_PERMISSION_REQUIRED");
  });

  it("enforces BIN at the database boundary for order delivery and cancellation", () => {
    expect(binOrderMigration).toContain("IF p_bin IS NULL OR p_bin !~");
    expect(binOrderMigration).toContain("'bin',p_bin");
    expect(binOrderMigration).toContain("public.execute_sync_command(");
    expect(binOrderMigration).toContain("orders:deliver");
    expect(binOrderMigration).toContain("orders:cancel");
  });

  it("keeps existing-order item additions permission-gated without incorrectly requiring BIN", () => {
    expect(addOrderItemMigration).toContain("_cp_assert_active_admin_permission('orders:edit')");
    expect(addOrderItemMigration).toContain("_cp_assert_active_admin_permission('orders:view')");
    expect(addOrderItemMigration).toContain("sarah_ai_customer_lookup_proofs");
    expect(addOrderItemMigration).toContain("Order does not belong to the verified customer");
    expect(addOrderItemMigration).toContain("execute_sync_command(");
    expect(addOrderItemMigration).not.toContain("verify_admin_bin");
    expect(addOrderItemMigration).not.toContain("p_bin");
  });

  it("keeps goal mutations protected by live goal permissions, session checks, and idempotency", () => {
    expect(goalMigration).toContain("assert_my_account_session_active");
    expect(goalMigration).toContain("_cp_assert_active_admin_permission('goals:manage')");
    expect(goalMigration).toContain("_cp_assert_active_admin_permission('goals:approve')");
    expect(goalMigration).toContain("sarah_ai_action_idempotency");
    expect(goalMigration).toContain("Completed goal action request cannot be reused with different input");
    expect(goalMigration).not.toContain("p_bin");
    expect(goalMigration).not.toContain("verify_admin_bin");
  });

  it("keeps protected customer settings BIN out of idempotency records and forwards it only to the canonical command", () => {
    expect(protectedSettingsMigration).toContain("p_bin text DEFAULT NULL");
    expect(protectedSettingsMigration).toContain("'bin',p_bin");
    expect(protectedSettingsMigration).toContain("Never persist the raw BIN in Sarah idempotency data");
    expect(protectedSettingsMigration).toContain("customers:debt-limit");
    expect(protectedSettingsMigration).toContain("customers:charger-exemption");
    expect(protectedSettingsMigration).toContain("USING ERRCODE='P0409'");
  });

  it("verifies customer activation BIN in the database before applying a state change", () => {
    expect(customerStatusBinMigration).toContain("IF p_bin IS NULL THEN");
    expect(customerStatusBinMigration).toContain("public.verify_admin_bin(p_bin) IS NOT TRUE");
    expect(customerStatusBinMigration.indexOf("public.verify_admin_bin(p_bin)"))
      .toBeLessThan(customerStatusBinMigration.indexOf("sarah_ai_execute_sync_command("));
    expect(customerStatusBinMigration).not.toContain("'is_active',p_is_active,'bin',p_bin");
  });

  it("routes only credit addition and refunds through the financial BIN gate", () => {
    expect(financeAdjustmentMigration).toContain("'bin',CASE WHEN v_action IN ('ADD_CREDIT','REFUND') THEN p_bin ELSE NULL END");
    expect(financeAdjustmentMigration).toContain("finance:credit-adjustment");
    expect(financeAdjustmentMigration).toContain("finance:refund");
    expect(financeAdjustmentMigration).toContain("sarah_ai_action_idempotency");
  });


  it("proves protected customer fields are BIN-gated by the canonical database command, not only the Sarah UI", () => {
    expect(canonicalSyncMigration).toContain("v_required_perm := 'customers:debt-limit'");
    expect(canonicalSyncMigration).toContain("v_required_perm := 'customers:charger-exemption'");
    expect(canonicalSyncMigration).toContain("p_payload ? 'debtLimitMinor'");
    expect(canonicalSyncMigration).toContain("p_payload ? 'chargerFeeExempt'");
    expect(canonicalSyncMigration).toContain("Authorization required: BIN is required for %");
    expect(canonicalSyncMigration).toContain("public.verify_admin_bin(v_bin) IS NOT TRUE");
    expect(canonicalSyncMigration.indexOf("public.verify_admin_bin(v_bin)"))
      .toBeLessThan(canonicalSyncMigration.indexOf("-- 5. ROUTE BY CANONICAL COMMAND TYPE"));
  });

  it("keeps the canonical database permission and BIN matrix aligned for goals, item edits, delivery, and cancellation", () => {
    expect(canonicalSyncMigration).toContain("WHEN 'ADD_ORDER_ITEM' THEN");
    expect(canonicalSyncMigration).toContain("v_required_perm := 'orders:edit'");
    expect(canonicalSyncMigration).toContain("WHEN 'CREATE_GOAL', 'UPDATE_GOAL_CONFIG', 'UPDATE_GOAL_PROGRESS' THEN");
    expect(canonicalSyncMigration).toContain("v_required_perm := 'goals:manage'");
    expect(canonicalSyncMigration).toContain("WHEN 'APPROVE_GOAL_REQUEST', 'REJECT_GOAL_REQUEST' THEN");
    expect(canonicalSyncMigration).toContain("v_required_perm := 'goals:approve'");
    expect(canonicalSyncMigration).toContain("p_command_type IN ('DELIVER_ORDER_ITEM','CANCEL_ORDER','CANCEL_ORDER_ITEM','CREATE_CUSTOMER_CREDIT','CREATE_REFUND')");
    expect(canonicalSyncMigration).not.toContain("p_command_type IN ('CREATE_GOAL','UPDATE_GOAL_CONFIG','APPROVE_GOAL_REQUEST')");
  });

});
