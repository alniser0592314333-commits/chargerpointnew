import { describe, expect, it } from "vitest";
import {
  capabilityRegistry,
  readOnlyCapabilityNames,
  deferredMutationPrerequisites,
  capabilitySuccessModes,
  requiredArgumentPermissions,
  shouldPreflightBin,
  binProtectedCapabilityNames,
} from "./capabilityRegistry";

describe("Sarah capability registry contracts", () => {
  it("keeps capability names unique and registry policies explicit", () => {
    const names = capabilityRegistry.map((entry) => entry.name);
    expect(new Set(names).size).toBe(names.length);
    expect(capabilityRegistry.every((entry) => Array.isArray(entry.requiredPermissionGroups))).toBe(true);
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


  it("keeps the BIN policy limited to actions whose canonical workflows require secure authorization", () => {
    expect([...binProtectedCapabilityNames].sort()).toEqual([
      "activate_admin",
      "adjust_customer_finances",
      "approve_payment_submission",
      "cancel_order",
      "cancel_order_item",
      "deliver_order_item",
      "record_and_approve_customer_payment",
      "repair_customer_payment_allocations",
      "set_admin_permission",
      "set_customer_active_status",
      "suspend_admin",
      "update_customer_protected_settings",
    ]);
  });

  it("does not ask for BIN for ordinary order edits or goal management, while retaining live permission checks", () => {
    for (const name of [
      "add_item_to_existing_order",
      "add_order_items_batch",
      "create_customer_goal",
      "approve_goal_request",
      "reject_goal_request",
      "update_customer_goal",
      "cancel_customer_goal",
      "review_goal_cancellation",
    ]) {
      expect(binProtectedCapabilityNames.has(name), name).toBe(false);
      expect(shouldPreflightBin(name, {}), name).toBe(false);
    }

    expect(capabilityRegistry.find((entry) => entry.name === "add_item_to_existing_order")?.requiredPermissionGroups)
      .toContainEqual(["orders:edit", "orders:write"]);
    expect(capabilityRegistry.find((entry) => entry.name === "create_customer_goal")?.requiredPermissionGroups)
      .toContainEqual(["goals:manage"]);
    expect(capabilityRegistry.find((entry) => entry.name === "approve_goal_request")?.requiredPermissionGroups)
      .toContainEqual(["goals:approve"]);
  });

  it("requires secure BIN for protected changes but allows payment RPCs to replay saved results first", () => {
    for (const name of [
      "deliver_order_item",
      "cancel_order_item",
      "cancel_order",
      "set_customer_active_status",
      "set_admin_permission",
      "suspend_admin",
      "activate_admin",
      "update_customer_protected_settings",
      "repair_customer_payment_allocations",
    ]) {
      expect(shouldPreflightBin(name, {}), name).toBe(true);
    }
    expect(shouldPreflightBin("record_and_approve_customer_payment", {})).toBe(false);
    expect(shouldPreflightBin("approve_payment_submission", {})).toBe(false);
    expect(shouldPreflightBin("adjust_customer_finances", { action: "ADD_CREDIT" })).toBe(true);
    expect(shouldPreflightBin("adjust_customer_finances", { action: "REFUND" })).toBe(true);
    expect(shouldPreflightBin("adjust_customer_finances", { action: "USE_CREDIT" })).toBe(false);
  });

});