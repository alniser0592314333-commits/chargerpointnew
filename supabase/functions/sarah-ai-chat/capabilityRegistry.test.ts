import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  capabilityRegistry,
  readOnlyCapabilityNames,
  deferredMutationPrerequisites,
  capabilitySuccessModes,
  requiredArgumentPermissions,
  shouldPreflightBin,
} from "./capabilityRegistry";

describe("Sarah capability registry contracts", () => {
  it("keeps capability names unique and registry policies explicit", () => {
    const names = capabilityRegistry.map((entry) => entry.name);
    expect(new Set(names).size).toBe(names.length);
    expect(capabilityRegistry.every((entry) => Array.isArray(entry.requiredPermissionGroups))).toBe(true);
  });

  it("keeps the documented capability inventory in exact parity with the live registry", () => {
    const documentation = readFileSync("docs/sarah-ai/PHASE_6_DYNAMIC_CAPABILITY_REGISTRY.md", "utf8");
    const documentedNames = [...documentation.matchAll(/^\|\s*([a-z][a-z0-9_]*)\s*\|/gm)].map((match) => match[1]);
    const registeredNames = capabilityRegistry.map((entry) => entry.name);
    expect(new Set(documentedNames).size).toBe(documentedNames.length);
    expect([...documentedNames].sort()).toEqual([...registeredNames].sort());
  });

  it("keeps Sarah's Super Admin permission editor aligned with the admin UI permission catalog", () => {
    const registrySource = readFileSync("supabase/functions/sarah-ai-chat/capabilityRegistry.ts", "utf8");
    const adminUi = readFileSync("src/components/pages/AdminManagementPage.tsx", "utf8");
    const gateway = readFileSync("supabase/functions/sarah-ai-chat/index.ts", "utf8");
    const databaseMigration = readFileSync("supabase/migrations/20261203093100_sarah_ai_single_admin_permission_update.sql", "utf8");
    const managedPermissionEnum = registrySource.match(/permission:\s*\{\s*type:\s*"STRING",\s*enum:\s*\[([^\]]+)\]/);
    const executorAllowlist = gateway.match(/const allowedPermissions = new Set\(\[([\s\S]*?)\]\);/);
    const databaseAllowlist = databaseMigration.match(/IF p_permission <> ALL \(ARRAY\[([\s\S]*?)\]::text\[\]\)/);
    expect(managedPermissionEnum).not.toBeNull();
    expect(executorAllowlist).not.toBeNull();
    expect(databaseAllowlist).not.toBeNull();
    const managedPermissions = [...(managedPermissionEnum?.[1] || "").matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    const selectablePermissions = [...adminUi.matchAll(/key:\s*"([^"]+)"/g)].map((match) => match[1]);
    const executablePermissions = [...(executorAllowlist?.[1] || "").matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    const databasePermissions = [...(databaseAllowlist?.[1] || "").matchAll(/'([^']+)'/g)].map((match) => match[1]);
    expect(managedPermissions).toEqual(selectablePermissions);
    expect(managedPermissions).toEqual(executablePermissions);
    expect(managedPermissions).toEqual(databasePermissions);
    expect(gateway).toContain('caller.rpc("sarah_ai_set_admin_permission"');
    expect(databaseMigration).toContain("get_effective_permissions__session_guarded_impl(p_target_admin_id)");
    expect(databaseMigration).toContain("authorize_super_admin_admin_management(p_bin)");
    expect(databaseMigration).toContain("ADMIN_PERMISSION_REVOKED");
  });

  it("keeps legacy base permissions visible and supports an explicit empty custom permission set", () => {
    const adminUi = readFileSync("src/components/pages/AdminManagementPage.tsx", "utf8");
    const migration = readFileSync("supabase/migrations/20261203093100_sarah_ai_single_admin_permission_update.sql", "utf8");
    expect(adminUi).toContain("Array.isArray(admin.permissions)");
    expect(adminUi).toContain("preservedUnknownPermissions");
    expect(migration).toContain("get_effective_permissions__session_guarded_impl(a.id)");
    expect(migration).toContain("rpc_set_admin_custom_permissions__session_guarded_impl");
    expect(migration).toContain("v_base_permissions");
    expect(migration).toContain("SELECT p_target_admin_id, base.permission, FALSE");
  });

  it("has an explicit prerequisite policy for every registered mutation capability", () => {
    const missing = capabilityRegistry
      .map((entry) => entry.name)
      .filter((name) => !readOnlyCapabilityNames.has(name) && !deferredMutationPrerequisites[name]);
    expect(missing).toEqual([]);
  });

  it("registers a dedicated bounded phone-directory read with customer-view permission", () => {
    const phones = capabilityRegistry.find((entry) => entry.name === "list_customers_with_phone");
    expect(phones?.requiredPermissionGroups).toEqual([["customers:view", "customers:read"]]);
    expect(readOnlyCapabilityNames.has("list_customers_with_phone")).toBe(true);
    expect(phones?.declaration.description).toContain("up to 200 rows");
  });

  it("filters credit adjustments by the requested financial operation", () => {
    expect(requiredArgumentPermissions("adjust_customer_finances", { action: "ADD_CREDIT" }))
      .toEqual(["finance:credit-adjustment"]);
    expect(requiredArgumentPermissions("adjust_customer_finances", { action: "USE_CREDIT" }))
      .toEqual(["finance:credit-adjustment"]);
    expect(requiredArgumentPermissions("adjust_customer_finances", { action: "REFUND" }))
      .toEqual(["finance:refund"]);
  });

  it("keeps basic profile editing separate from protected-field permissions", () => {
    const profile = capabilityRegistry.find((entry) => entry.name === "update_customer_profile");
    const protectedSettings = capabilityRegistry.find((entry) => entry.name === "update_customer_protected_settings");

    expect(profile?.requiredPermissionGroups).toEqual([
      ["customers:view", "customers:read"],
      ["customers:edit", "customers:write"],
    ]);
    expect(protectedSettings?.requiredPermissionGroups).toContainEqual([
      "customers:debt-limit",
      "customers:charger-exemption",
    ]);
  });

  it("filters protected customer fields by the exact field being changed", () => {
    expect(requiredArgumentPermissions("update_customer_protected_settings", { debt_limit_minor: -2000 }))
      .toEqual(["customers:debt-limit"]);
    expect(requiredArgumentPermissions("update_customer_protected_settings", { charger_fee_exempt: true }))
      .toEqual(["customers:charger-exemption"]);
    expect(requiredArgumentPermissions("update_customer_protected_settings", {
      debt_limit_minor: -2000,
      charger_fee_exempt: true,
    })).toEqual(["customers:debt-limit", "customers:charger-exemption"]);
  });

  it("does not invent argument-specific permissions for unrelated capabilities", () => {
    expect(requiredArgumentPermissions("lookup_customers", { query: "test" })).toEqual([]);
  });

  it("declares legacy success result shapes explicitly", () => {
    expect(capabilitySuccessModes.update_business_hours_settings).toBe("exists_true");
  });
  it("lets payment RPCs reconcile idempotent results before requesting BIN again", () => {
    expect(shouldPreflightBin("record_and_approve_customer_payment", {})).toBe(false);
    expect(shouldPreflightBin("approve_payment_submission", {})).toBe(false);
    expect(shouldPreflightBin("deliver_order_item", {})).toBe(true);
    expect(shouldPreflightBin("adjust_customer_finances", { action: "ADD_CREDIT" })).toBe(true);
    expect(shouldPreflightBin("adjust_customer_finances", { action: "USE_CREDIT" })).toBe(false);
  });

});