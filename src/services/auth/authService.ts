/**
 * Authentication & Authorization (RBAC) Architecture Layer
 * Provides user sessions, roles, Super Admin test account, and BIN security verification.
 * Phase 6.12.17: Server-Authoritative Identity Profile Resolution & Separated BIN Challenge.
 */

import { ID, Timestamp } from "../../types/common";
import { Capacitor } from "@capacitor/core";
import { reactivateMyAccountSession, revokeCurrentAccountSession } from "./accountSessionService";
import {
  getSupabaseStatus,
  invokeSupabaseRpc,
  supabaseSignInWithPassword,
  supabaseSignUp,
  rpcCheckSystemBootstrapped,
  rpcBootstrapFirstSuperAdmin,
  rpcVerifyAdminBin,
  rpcVerifyAdminBinWithTracking,
  rpcIssueBinRecoveryProof,
  rpcIssueBinChangeProof,
  rpcRecoverAndResetAdminBin,
  rpcSetAdminBin,
  rpcGetCurrentAdminProfile,
  supabaseSignInWithUsername,
  AdminProfileRpcResult,
  setSupabaseAuthToken,
  getSupabaseAuthToken,
  getStoredSupabaseAuthSession,
  clearStoredSupabaseAuthSession,
  parseSupabaseAuthCallbackFromUrl,
  saveStoredSupabaseAuthSession,
  SupabaseAuthSession,
  supabaseVerifyEmailOtp,
  supabaseResendEmailOtp,
} from "../supabase/client";
import { config } from "../../config/env";
import { normalizeBinDigits } from "../../utils/normalizeBinDigits";

export type UserRole = "SUPER_ADMIN" | "ADMIN" | "MANAGER" | "STAFF" | "VIEWER" | "OPERATOR" | "FINANCE";

// This expiry bounds the locally cached role/permission snapshot. Supabase Auth
// tokens and the server-side account-session guard remain the authority.
const getLocalSessionCacheTtlMs = (): number => {
  const longLivedMs = 30 * 24 * 60 * 60 * 1000;
  if (Capacitor.isNativePlatform()) return longLivedMs;
  try {
    const standalone = typeof window !== "undefined"
      && (window.matchMedia?.("(display-mode: standalone)").matches
        || (navigator as Navigator & { standalone?: boolean }).standalone === true);
    return standalone ? longLivedMs : 7 * 24 * 60 * 60 * 1000;
  } catch {
    return 7 * 24 * 60 * 60 * 1000;
  }
};
const createLocalSessionExpiry = (): string =>
  new Date(Date.now() + getLocalSessionCacheTtlMs()).toISOString();

export type Permission =
  | "customers:read"
  | "customers:write"
  | "orders:read"
  | "orders:write"
  | "finances:read"
  | "finances:write"
  | "settings:manage"
  | "admin:manage"
  | "orders:view"
  | "orders:create"
  | "orders:edit"
  | "orders:deliver"
  | "orders:cancel"
  | "orders:correct"
  | "orders:renumber-day"
  | "customers:view"
  | "customers:send-sms"
  | "customers:create"
  | "customers:edit"
  | "customers:deactivate"
  | "customers:debt-limit"
  | "customers:charger-exemption"
  | "customers:financial-view"
  | "finance:view"
  | "finance:create-payment"
  | "finance:approve-payment"
  | "finance:refund"
  | "finance:correction"
  | "finance:credit-adjustment"
  | "devices:view"
  | "devices:manage"
  | "devices:pricing"
  | "devices:charger-policy"
  | "sync:manage"
  | "sync:view"
  | "goals:view"
  | "goals:requests:view"
  | "goals:manage"
  | "goals:approve"
  | "ai:use"
  | "ai:manage";

export interface UserSession {
  userId: ID;
  /** Verified Supabase Auth subject; distinct from the application admin row ID. */
  authUserId?: ID;
  email: string;
  fullName: string;
  role: UserRole;
  permissions: Permission[];
  tenantId?: ID;
  tokenExpiresAt: Timestamp;
}

export interface AdminProfileResult {
  authenticated: boolean;
  is_admin: boolean;
  is_active?: boolean;
  is_email_confirmed?: boolean;
  admin_id?: string;
  auth_user_id?: string;
  username?: string;
  full_name?: string;
  email?: string;
  role?: UserRole;
  permissions?: Permission[];
  error?: string | null;
}

export const AUTHORIZED_OWNER_BOOTSTRAP_EMAIL = "al.niser.0592314333@gmail.com";

export const SUPER_ADMIN_TEST_ACCOUNT = {
  id: "admin_super_01",
  email: "superadmin@system.local",
  fullName: "Super Admin",
  role: "SUPER_ADMIN" as UserRole,
  bin: "123456",
  pin: "123456",
  isActive: true,
  permissions: [
    "orders:view",
    "orders:create",
    "orders:edit",
    "orders:deliver",
    "orders:cancel",
    "orders:correct",
    "orders:renumber-day",
    "customers:view",
    "customers:create",
    "customers:edit",
    "customers:deactivate",
    "customers:debt-limit",
    "customers:charger-exemption",
    "customers:financial-view",
    "finance:view",
    "finance:create-payment",
    "finance:approve-payment",
    "finance:refund",
    "finance:correction",
    "finance:credit-adjustment",
    "devices:view",
    "devices:manage",
    "devices:pricing",
    "devices:charger-policy",
    "settings:manage",
    "admin:manage",
    "customers:read",
    "customers:write",
    "orders:read",
    "orders:write",
    "finances:read",
    "finances:write",
  ] as Permission[],
};

const SESSION_STORAGE_KEY = "app_auth_session";
let inMemorySession: UserSession | null = null;

interface PendingSuperAdminContext {
  token: string;
  session: SupabaseAuthSession;
  profile: AdminProfileResult;
  resolvedEmail: string;
  userRole: UserRole;
  expiresAt: number;
  binVerifiedAt?: number;
}

let pendingSuperAdminContext: PendingSuperAdminContext | null = null;

// Short-lived in-memory handoff only; never persist the re-auth token to browser storage.
let pendingBinChangeSession: { proof: string; accessToken: string; expiresAt: number } | null = null;

const getLocalStorage = () => {
  if (typeof localStorage !== "undefined") return localStorage;
  if (typeof window !== "undefined" && window.localStorage) return window.localStorage;
  if (typeof globalThis !== "undefined" && (globalThis as any).localStorage) return (globalThis as any).localStorage;
  return null;
};

export interface AuthService {
  login(email: string, passOrPin: string, bin?: string): Promise<UserSession | null>;
  acceptBiometricSession(session: SupabaseAuthSession): Promise<UserSession>;
  loginWithSavedAccount(identifier: string): Promise<UserSession | null>;
  logout(options?: { revokeCurrentSession?: boolean }): Promise<void>;
  getCurrentSession(forceRefresh?: boolean): Promise<UserSession | null>;
  getSupabaseAuthSession(): Promise<SupabaseAuthSession | null>;
  captureAuthCallback(): Promise<{ session: SupabaseAuthSession | null; error: string | null; type?: string | null }>;
  hasPermission(session: UserSession | null, permission: Permission): boolean;
  hasRole(session: UserSession | null, role: UserRole): boolean;
  verifyBin(bin: string): boolean;
  verifyCurrentAdminBin(bin: string): Promise<{ success: boolean; error: string | null; remainingAttempts?: number; failedAttempts?: number; status?: string }>;
  isSupabaseConfigured(): boolean;
  checkSystemBootstrapped(): Promise<boolean>;
  getAdminProfile(customAuthToken?: string): Promise<AdminProfileResult | null>;
  registerSupabaseAccount(email: string, password: string): Promise<{
    session: SupabaseAuthSession | null;
    userOnly: boolean;
    error: string | null;
    isEmailUnconfirmed?: boolean;
  }>;
  verifyEmailOtp(
    email: string,
    token: string
  ): Promise<{ session: SupabaseAuthSession | null; error: string | null; errorCode?: string | null }>;
  resendEmailOtp(
    email: string
  ): Promise<{ success: boolean; error: string | null; errorCode?: string | null; isRateLimited?: boolean }>;
  recoverAndResetBin(
    emailOrUsername: string,
    currentPassword: string,
    newBin: string
  ): Promise<{ success: boolean; session?: UserSession | null; error?: string | null }>;
  verifyCurrentPassword(
    emailOrUsername: string,
    currentPassword: string,
    currentBin?: string
  ): Promise<{
    success: boolean;
    error: string | null;
    token?: string;
    remainingAttempts?: number;
    failedAttempts?: number;
    status?: string;
  }>;
  changeAdminBin(
    newBin: string,
    verifiedToken?: string
  ): Promise<{ success: boolean; error: string | null }>;
  bootstrapFirstSuperAdmin(payload: {
    username: string;
    fullName?: string;
    bin: string;
    email: string;
    password: string;
  }): Promise<{ success: boolean; error?: string | null }>;
  verifySuperAdminBin(bin: string): Promise<UserSession | null>;
  hasPendingSuperAdminContext(): boolean;
  clearPendingSuperAdminContext(): void;
}

class DefaultAuthService implements AuthService {
  isSupabaseConfigured(): boolean {
    return getSupabaseStatus().isConfigured;
  }

  private async getAdminLoginGate(customAuthToken: string): Promise<AdminProfileResult> {
    const { data, error } = await invokeSupabaseRpc<AdminProfileRpcResult>(
      "get_my_admin_login_gate",
      {},
      customAuthToken,
    );
    if (error || !data) throw new Error("PROFILE_RPC_FAILED");
    return data as AdminProfileResult;
  }

  async checkSystemBootstrapped(): Promise<boolean> {
    if (!this.isSupabaseConfigured()) {
      return false;
    }
    const { isBootstrapped } = await rpcCheckSystemBootstrapped();
    return isBootstrapped;
  }

  async getSupabaseAuthSession(): Promise<SupabaseAuthSession | null> {
    if (!this.isSupabaseConfigured()) {
      return null;
    }
    const stored = getStoredSupabaseAuthSession();
    if (stored?.access_token && stored?.user?.id) {
      // The persisted session is shared across tabs. Never keep using a token
      // cached in this module when another tab has selected a different account.
      setSupabaseAuthToken(stored.access_token);
      return stored;
    }
    setSupabaseAuthToken(null);
    return null;
  }

  async captureAuthCallback(): Promise<{ session: SupabaseAuthSession | null; error: string | null; type?: string | null }> {
    if (!this.isSupabaseConfigured()) {
      return { session: null, error: null };
    }
    return parseSupabaseAuthCallbackFromUrl();
  }

  async registerSupabaseAccount(email: string, password: string): Promise<{
    session: SupabaseAuthSession | null;
    userOnly: boolean;
    error: string | null;
    isEmailUnconfirmed?: boolean;
  }> {
    if (!this.isSupabaseConfigured()) {
      return { session: null, userOnly: false, error: "Supabase is not configured" };
    }
    const cleanEmail = email.trim().toLowerCase();
    return supabaseSignUp(cleanEmail, password);
  }

  async verifyEmailOtp(
    email: string,
    token: string
  ): Promise<{ session: SupabaseAuthSession | null; error: string | null; errorCode?: string | null }> {
    if (!this.isSupabaseConfigured()) {
      return { session: null, error: "Supabase is not configured" };
    }
    const res = await supabaseVerifyEmailOtp(email, token);
    if (res.session) {
      setSupabaseAuthToken(res.session.access_token);
      saveStoredSupabaseAuthSession(res.session);
    }
    return res;
  }

  async resendEmailOtp(
    email: string
  ): Promise<{ success: boolean; error: string | null; errorCode?: string | null; isRateLimited?: boolean }> {
    if (!this.isSupabaseConfigured()) {
      return { success: false, error: "Supabase is not configured" };
    }
    return await supabaseResendEmailOtp(email);
  }

  async getAdminProfile(customAuthToken?: string): Promise<AdminProfileResult | null> {
    if (!this.isSupabaseConfigured()) {
      return null;
    }
    const { profile, error } = await rpcGetCurrentAdminProfile(customAuthToken);
    if (error || !profile) {
      return null;
    }
    return {
      authenticated: profile.authenticated,
      is_admin: profile.is_admin,
      is_active: profile.is_active,
      is_email_confirmed: profile.is_email_confirmed,
      admin_id: profile.admin_id,
      auth_user_id: profile.auth_user_id,
      username: profile.username,
      full_name: profile.full_name,
      email: profile.email,
      role: profile.role as UserRole,
      permissions: (profile.permissions as Permission[]) || [],
      error: null,
    };
  }

  async bootstrapFirstSuperAdmin(payload: {
    username: string;
    fullName?: string;
    bin: string;
    email: string;
    password: string;
  }): Promise<{ success: boolean; session?: UserSession | null; error?: string | null }> {
    if (!this.isSupabaseConfigured()) {
      return { success: false, error: "Supabase is not configured" };
    }

    const cleanEmail = payload.email.trim().toLowerCase();
    const cleanPassword = payload.password || "";
    const cleanUsername = payload.username.trim();
    const cleanFullName = payload.fullName?.trim() || cleanUsername;
    const cleanBin = payload.bin.trim();

    let authSession: SupabaseAuthSession | null = null;

    // 1. Resolve or acquire active Supabase Auth session via signup or signin
    const signUpRes = await supabaseSignUp(cleanEmail, cleanPassword);
    if (signUpRes.session?.access_token) {
      authSession = signUpRes.session;
    } else {
      // If sign up didn't return a session (e.g. user already exists or requires email verification), sign in
      const signInRes = await supabaseSignInWithPassword(cleanEmail, cleanPassword);
      if (signInRes.session?.access_token) {
        authSession = signInRes.session;
      } else {
        return {
          success: false,
          error: signUpRes.error || signInRes.error || "Authentication failed for Super Admin account.",
        };
      }
    }

    if (!authSession?.access_token) {
      return {
        success: false,
        error: "Failed to acquire authenticated Supabase session.",
      };
    }

    setSupabaseAuthToken(authSession.access_token);
    saveStoredSupabaseAuthSession(authSession);

    // 2. Execute server-authoritative bootstrap RPC
    const bootstrapRes = await rpcBootstrapFirstSuperAdmin(
      {
        username: cleanUsername,
        fullName: cleanFullName,
        bin: cleanBin,
      },
      authSession.access_token
    );

    if (!bootstrapRes.success) {
      return { success: false, error: bootstrapRes.error || "Bootstrap failed" };
    }

    // 3. Resolve server-authoritative profile
    const profileRes = await this.getAdminProfile(authSession.access_token);
    if (!profileRes || !profileRes.is_admin || profileRes.role !== "SUPER_ADMIN") {
      return { success: false, error: "Failed to verify newly bootstrapped Super Admin profile from server." };
    }

    // 4. Establish authoritative session
    const session: UserSession = {
      userId: profileRes.admin_id || bootstrapRes.data?.admin_id || authSession.user.id,
      authUserId: authSession.user.id,
      email: cleanEmail,
      fullName: profileRes.full_name || cleanFullName,
      role: "SUPER_ADMIN",
      permissions: profileRes.permissions || [],
      tokenExpiresAt: createLocalSessionExpiry(),
    };

    inMemorySession = session;
    const storage = getLocalStorage();
    if (storage) {
      storage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
    }

    return { success: true, session, error: null };
  }

  async recoverAndResetBin(
    emailOrUsername: string,
    currentPassword: string,
    newBin: string
  ): Promise<{ success: boolean; session?: UserSession | null; error?: string | null }> {
    const cleanIdentifier = emailOrUsername.trim();
    const cleanPass = currentPassword;
    const cleanBin = newBin.trim();

    if (!cleanBin || !/^\d{4,}$/.test(cleanBin)) {
      return {
        success: false,
        error: "رمز الأمان (BIN) يجب أن يتكون من 4 أرقام على الأقل",
      };
    }

    if (this.isSupabaseConfigured()) {
      // Re-authenticate without disclosing the account email to the browser.
      const signInRes = cleanIdentifier.includes("@")
        ? await supabaseSignInWithPassword(cleanIdentifier.toLowerCase(), cleanPass, false)
        : await supabaseSignInWithUsername(cleanIdentifier, cleanPass, false);
      if (signInRes.error || !signInRes.session) {
        return { success: false, error: "كلمة المرور الحالية غير صحيحة" };
      }

      // Step 2: Request Server-Authoritative Single-Use Recovery Proof Token
      const proofRes = await rpcIssueBinRecoveryProof(cleanPass, signInRes.session.access_token);
      if (!proofRes.success || !proofRes.proofToken) {
        return {
          success: false,
          error: proofRes.error || "كلمة المرور الحالية غير صحيحة",
        };
      }

      // Step 3: Call server-authoritative recovery RPC with proof token
      const resetRes = await rpcRecoverAndResetAdminBin(
        cleanBin,
        proofRes.proofToken,
        signInRes.session.access_token
      );
      if (!resetRes.success) {
        return {
          success: false,
          error: resetRes.error || "فشل تحديث رمز الأمان على الخادم",
        };
      }

      return {
        success: true,
        error: null,
      };
    }

    // Local fallback
    if (cleanPass === SUPER_ADMIN_TEST_ACCOUNT.pin || cleanPass === "123456") {
      return { success: true, error: null };
    }

    return { success: false, error: "كلمة المرور الحالية غير صحيحة" };
  }

  async verifyCurrentPassword(
    emailOrUsername: string,
    currentPassword: string,
    currentBin?: string
  ): Promise<{
    success: boolean;
    error: string | null;
    token?: string;
    remainingAttempts?: number;
    failedAttempts?: number;
    status?: string;
  }> {
    pendingBinChangeSession = null;
    const cleanIdentifier = emailOrUsername.trim();
    const cleanPass = currentPassword;
    const cleanBin = currentBin ? currentBin.trim() : "";
    if (!cleanIdentifier || !cleanPass) {
      return {
        success: false,
        error: "Please enter the current account username/email and password.",
      };
    }
    if (this.isSupabaseConfigured()) {
      if (!/^\d{4,}$/.test(cleanBin)) {
        return { success: false, error: "A valid current BIN is required." };
      }

      // Capture the currently signed-in identity before a non-persistent re-auth attempt.
      // Never allow this settings flow to switch the active account to another admin.
      const currentSession = await this.getSupabaseAuthSession();
      const currentUserId = currentSession?.user?.id;
      if (!currentUserId) {
        return { success: false, error: "An active signed-in admin session is required." };
      }

      const signInRes = cleanIdentifier.includes("@")
        ? await supabaseSignInWithPassword(cleanIdentifier.toLowerCase(), cleanPass, false)
        : await supabaseSignInWithUsername(cleanIdentifier, cleanPass, false);
      if (signInRes.error || !signInRes.session) {
        return {
          success: false,
          error: "Unable to verify account credentials.",
        };
      }
      if (signInRes.session.user?.id !== currentUserId) {
        return {
          success: false,
          error: "The credentials must belong to the currently signed-in admin.",
        };
      }

      const proofRes = await rpcIssueBinChangeProof(cleanBin, signInRes.session.access_token);
      if (!proofRes.success || !proofRes.proofToken) {
        return {
          success: false,
          error: proofRes.error || "Unable to verify the current BIN.",
          remainingAttempts: proofRes.remainingAttempts,
          failedAttempts: proofRes.failedAttempts,
          status: proofRes.status,
        };
      }

      pendingBinChangeSession = {
        proof: proofRes.proofToken,
        accessToken: signInRes.session.access_token,
        expiresAt: Date.now() + Math.min(proofRes.expiresInSeconds || 120, 120) * 1000,
      };
      return { success: true, error: null, token: proofRes.proofToken };
    }
    // Local / test mode fallback
    if (cleanPass === SUPER_ADMIN_TEST_ACCOUNT.pin || cleanPass === "123456" || cleanPass === "correct_password") {
      return { success: true, error: null, token: "mock_verified_token" };
    }
    return { success: false, error: "Unable to verify account credentials." };
  }

  async changeAdminBin(
    newBin: string,
    verifiedToken?: string
  ): Promise<{ success: boolean; error: string | null }> {
    const cleanBin = newBin.trim();
    if (!cleanBin || !/^\d{4,}$/.test(cleanBin)) {
      return {
        success: false,
        error: "رمز الأمان (BIN) يجب أن يتكون من 4 أرقام على الأقل",
      };
    }
    if (this.isSupabaseConfigured()) {
      const changeProof = verifiedToken || "";
      // Use only the same temporary session that issued this proof. Do not fall back
      // to the ordinary stored app session, which is not the re-authenticated session.
      const pending = pendingBinChangeSession;
      pendingBinChangeSession = null;
      if (!pending || !changeProof || pending.proof !== changeProof || pending.expiresAt <= Date.now()) {
        return { success: false, error: "RECENT_REAUTH_REQUIRED: Re-authenticate before changing the BIN." };
      }
      const res = await rpcSetAdminBin(cleanBin, changeProof, pending.accessToken);
      if (!res.success) {
        return { success: false, error: res.error || "Failed to update security BIN" };
      }
      return { success: true, error: null };
    }
    // Local fallback
    return { success: true, error: null };
  }

  async login(emailOrUsername: string, passOrPin: string, bin?: string): Promise<UserSession | null> {
    // A fresh login invalidates any unfinished privileged BIN-change handoff.
    pendingBinChangeSession = null;
    const cleanIdentifier = emailOrUsername.trim();
    const cleanPass = passOrPin;
    const cleanBin = bin ? bin.trim() : "";

    // If cleanBin is provided AND we already have an active temporary context in memory:
    // Route directly to verifySuperAdminBin -> ZERO additional password authentication calls!
    if (cleanBin && pendingSuperAdminContext && Date.now() <= pendingSuperAdminContext.expiresAt) {
      return this.verifySuperAdminBin(cleanBin);
    }

    if (this.isSupabaseConfigured()) {
      // Clear any prior temporary context at the start of a fresh password authentication
      pendingSuperAdminContext = null;

      const resolvedEmail = cleanIdentifier.toLowerCase();
      // Username resolution and password verification happen server-side. The browser
      // receives no account email before successful Supabase Auth authentication.
      const signInRes = cleanIdentifier.includes("@")
        ? await supabaseSignInWithPassword(resolvedEmail, cleanPass, false)
        : await supabaseSignInWithUsername(cleanIdentifier, cleanPass, false);
      if (signInRes.error || !signInRes.session) {
        if (signInRes.isRateLimited || signInRes.statusCode === 429) {
          throw new Error("RATE_LIMIT");
        }
        if (signInRes.isEmailUnconfirmed) {
          throw new Error("EMAIL_CONFIRMATION_REQUIRED");
        }
        if (signInRes.isNetworkError || signInRes.error?.toLowerCase().includes("failed to fetch") || signInRes.error?.toLowerCase().includes("network error")) {
          throw new Error("NETWORK_ERROR");
        }
        if (signInRes.error?.toLowerCase().includes("invalid api key") || signInRes.error === "SUPABASE_NOT_CONFIGURED") {
          throw new Error("INVALID_API_KEY");
        }
        if (signInRes.isInvalidCredentials || signInRes.statusCode === 400) {
          return null;
        }
        // Fallback for other credential failures
        return null;
      }

      // Step 2: Read only the minimum account gate before the BIN decision.
      // This RPC returns identity/role/active status only, never permissions or
      // business data, and is safe to call before a Super Admin's second factor.
      const gate = await this.getAdminLoginGate(signInRes.session.access_token);
      if (!gate.authenticated) {
        setSupabaseAuthToken(null);
        throw new Error("PROFILE_RPC_FAILED");
      }
      if (!gate.is_admin) {
        setSupabaseAuthToken(null);
        throw new Error("ACCESS_DENIED_NO_ADMIN");
      }
      if (gate.is_active === false) {
        setSupabaseAuthToken(null);
        throw new Error("ACCESS_DENIED_INACTIVE");
      }

      const userRole = (gate.role || "OPERATOR") as UserRole;

      // Step 3: Super Admin remains temporary and unregistered until BIN succeeds.
      if (userRole === "SUPER_ADMIN") {
        pendingSuperAdminContext = {
          token: signInRes.session.access_token,
          session: signInRes.session,
          profile: gate,
          resolvedEmail: gate.email || signInRes.session.user.email || resolvedEmail,
          userRole: "SUPER_ADMIN",
          expiresAt: Date.now() + 5 * 60 * 1000,
        };

        if (!cleanBin) throw new Error("SUPER_ADMIN_BIN_REQUIRED");
        return this.verifySuperAdminBin(cleanBin);
      }

      // Other administrators are registered only after their identity gate passes.
      await reactivateMyAccountSession(signInRes.session.access_token);
      const profile = await this.getAdminProfile(signInRes.session.access_token);
      if (!profile || !profile.authenticated || !profile.is_admin || profile.is_active === false) {
        setSupabaseAuthToken(null);
        throw new Error("PROFILE_RPC_FAILED");
      }
      if (profile.role === "SUPER_ADMIN") {
        pendingSuperAdminContext = {
          token: signInRes.session.access_token,
          session: signInRes.session,
          profile,
          resolvedEmail: profile.email || signInRes.session.user.email || resolvedEmail,
          userRole: "SUPER_ADMIN",
          expiresAt: Date.now() + 5 * 60 * 1000,
        };
        throw new Error("SUPER_ADMIN_BIN_REQUIRED");
      }

      saveStoredSupabaseAuthSession(signInRes.session);
      setSupabaseAuthToken(signInRes.session.access_token);

      const session: UserSession = {
        userId: profile.admin_id || signInRes.session.user.id,
        authUserId: signInRes.session.user.id,
        email: profile.email || signInRes.session.user.email || resolvedEmail,
        fullName: profile.full_name || profile.username || resolvedEmail.split("@")[0],
        role: (profile.role || userRole) as UserRole,
        permissions: profile.permissions || [],
        tokenExpiresAt: createLocalSessionExpiry(),
      };

      inMemorySession = session;
      const storage = getLocalStorage();
      if (storage) {
        storage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
      }

      return session;
    }

    // Never allow bundled demo credentials to authenticate in a production build.
    // A missing Supabase configuration must fail closed rather than silently
    // switching a deployed app into the publicly known local Super Admin account.
    if (config.env === "production") {
      throw new Error("SUPABASE_NOT_CONFIGURED");
    }

    // Fallback: Local / test preview environment (ONLY when Supabase is NOT configured)
    const isSuperAdminEmail =
      cleanIdentifier.toLowerCase() === SUPER_ADMIN_TEST_ACCOUNT.email ||
      cleanIdentifier.toLowerCase() === "superadmin" ||
      cleanIdentifier.toLowerCase() === "admin@system.local" ||
      cleanIdentifier.toLowerCase() === "admin@test.com" ||
      cleanIdentifier.toLowerCase() === "super@system.com";

    const isValidPass =
      cleanPass === SUPER_ADMIN_TEST_ACCOUNT.pin ||
      cleanPass === "123456" ||
      cleanPass === "1234" ||
      cleanPass === "admin";

    if (isSuperAdminEmail && isValidPass) {
      pendingSuperAdminContext = {
        token: "mock_super_admin_token",
        session: {
          access_token: "mock_super_admin_token",
          user: { id: SUPER_ADMIN_TEST_ACCOUNT.id, email: SUPER_ADMIN_TEST_ACCOUNT.email },
        },
        profile: {
          authenticated: true,
          is_admin: true,
          is_active: true,
          admin_id: SUPER_ADMIN_TEST_ACCOUNT.id,
          email: SUPER_ADMIN_TEST_ACCOUNT.email,
          role: "SUPER_ADMIN",
          permissions: SUPER_ADMIN_TEST_ACCOUNT.permissions,
        },
        resolvedEmail: SUPER_ADMIN_TEST_ACCOUNT.email,
        userRole: "SUPER_ADMIN",
        expiresAt: Date.now() + 5 * 60 * 1000,
      };

      if (!cleanBin) {
        throw new Error("SUPER_ADMIN_BIN_REQUIRED");
      }

      return this.verifySuperAdminBin(cleanBin);
    }

    return null;
  }

  async loginWithSavedAccount(identifier: string): Promise<UserSession | null> {
    const cleanIdentifier = identifier.trim();
    if (!cleanIdentifier || !this.isSupabaseConfigured()) throw new Error("SAVED_LOGIN_UNAVAILABLE");
    const vault = await import("./accountBiometric");
    const refreshToken = await vault.getAdminQuickLoginToken(cleanIdentifier);
    if (!refreshToken) throw new Error("SAVED_LOGIN_NOT_AVAILABLE");
    const response = await fetch(config.supabaseUrl.replace(/\/+$/, "") + "/auth/v1/token?grant_type=refresh_token", {
      method: "POST",
      cache: "no-store",
      headers: { apikey: config.supabaseAnonKey, "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: refreshToken }),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.access_token || !data?.refresh_token || !data?.user?.id) {
      await vault.removeSavedAdminQuickLoginAccount(cleanIdentifier).catch(() => undefined);
      throw new Error("SAVED_LOGIN_EXPIRED");
    }
    const refreshed: SupabaseAuthSession = {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      token_type: data.token_type || "bearer",
      expires_in: data.expires_in || 3600,
      user: data.user,
    };
    // Persist rotation immediately: Supabase refresh tokens are single-use/rotating.
    await vault.saveAdminQuickLoginToken(cleanIdentifier, refreshed.refresh_token!, refreshed.user.id);
    const gate = await this.getAdminLoginGate(refreshed.access_token);
    if (!gate.authenticated) throw new Error("PROFILE_RPC_FAILED");
    if (!gate.is_admin) throw new Error("ACCESS_DENIED_NO_ADMIN");
    if (gate.is_active === false) throw new Error("ACCESS_DENIED_INACTIVE");
    const role = (gate.role || "OPERATOR") as UserRole;
    if (role === "SUPER_ADMIN") {
      pendingSuperAdminContext = {
        token: refreshed.access_token,
        session: refreshed,
        profile: gate,
        resolvedEmail: gate.email || refreshed.user.email || cleanIdentifier,
        userRole: "SUPER_ADMIN",
        expiresAt: Date.now() + 5 * 60 * 1000,
      };
      throw new Error("SUPER_ADMIN_BIN_REQUIRED");
    }
    pendingSuperAdminContext = null;
    pendingBinChangeSession = null;
    // The minimal gate is available before the idle guard. Reactivate only after
    // confirming this is not a Super Admin awaiting BIN.
    await reactivateMyAccountSession(refreshed.access_token);
    const profile = await this.getAdminProfile(refreshed.access_token);
    if (!profile || !profile.authenticated || !profile.is_admin || profile.is_active === false) {
      throw new Error("PROFILE_RPC_FAILED");
    }
    if (profile.role === "SUPER_ADMIN") {
      pendingSuperAdminContext = {
        token: refreshed.access_token,
        session: refreshed,
        profile,
        resolvedEmail: profile.email || refreshed.user.email || cleanIdentifier,
        userRole: "SUPER_ADMIN",
        expiresAt: Date.now() + 5 * 60 * 1000,
      };
      throw new Error("SUPER_ADMIN_BIN_REQUIRED");
    }
    saveStoredSupabaseAuthSession(refreshed);
    setSupabaseAuthToken(refreshed.access_token);
    const session: UserSession = {
      userId: profile.admin_id || refreshed.user.id,
      authUserId: refreshed.user.id,
      email: profile.email || refreshed.user.email || cleanIdentifier,
      fullName: profile.full_name || profile.username || cleanIdentifier,
      role: (profile.role || role) as UserRole,
      permissions: profile.permissions || [],
      tokenExpiresAt: createLocalSessionExpiry(),
    };
    inMemorySession = session;
    const storage = getLocalStorage();
    if (storage) storage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
    return session;
  }

  async acceptBiometricSession(authSession: SupabaseAuthSession): Promise<UserSession> {
    if (!this.isSupabaseConfigured() || !authSession?.access_token || !authSession?.refresh_token || !authSession?.user?.id) {
      throw new Error("BIOMETRIC_SESSION_UNAVAILABLE");
    }
    // The biometric proof is the first factor. Resolve only the minimal role gate
    // until a Super Admin has completed the separate BIN factor.
    const gate = await this.getAdminLoginGate(authSession.access_token);
    if (!gate.authenticated || !gate.is_admin) throw new Error("ACCESS_DENIED_NO_ADMIN");
    if (gate.is_active === false) throw new Error("ACCESS_DENIED_INACTIVE");
    const role = (gate.role || "OPERATOR") as UserRole;
    pendingBinChangeSession = null;
    if (role === "SUPER_ADMIN") {
      pendingSuperAdminContext = {
        token: authSession.access_token,
        session: authSession,
        profile: gate,
        resolvedEmail: gate.email || authSession.user.email || "",
        userRole: "SUPER_ADMIN",
        expiresAt: Date.now() + 5 * 60 * 1000,
      };
      throw new Error("SUPER_ADMIN_BIN_REQUIRED");
    }

    pendingSuperAdminContext = null;
    await reactivateMyAccountSession(authSession.access_token);
    const profile = await this.getAdminProfile(authSession.access_token);
    if (!profile || !profile.authenticated || !profile.is_admin || profile.is_active === false) {
      throw new Error("PROFILE_RPC_FAILED");
    }
    if (profile.role === "SUPER_ADMIN") {
      pendingSuperAdminContext = {
        token: authSession.access_token,
        session: authSession,
        profile,
        resolvedEmail: profile.email || authSession.user.email || "",
        userRole: "SUPER_ADMIN",
        expiresAt: Date.now() + 5 * 60 * 1000,
      };
      throw new Error("SUPER_ADMIN_BIN_REQUIRED");
    }
    saveStoredSupabaseAuthSession(authSession);
    setSupabaseAuthToken(authSession.access_token);
    const session: UserSession = {
      userId: profile.admin_id || authSession.user.id,
      authUserId: authSession.user.id,
      email: profile.email || authSession.user.email || "",
      fullName: profile.full_name || profile.username || authSession.user.email || "",
      role: (profile.role || role) as UserRole,
      permissions: profile.permissions || [],
      tokenExpiresAt: createLocalSessionExpiry(),
    };
    inMemorySession = session;
    const storage = getLocalStorage();
    if (storage) storage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
    return session;
  }

  async verifySuperAdminBin(bin: string): Promise<UserSession | null> {
    const cleanBin = bin.trim();
    if (!cleanBin || !/^\d{4,}$/.test(cleanBin)) {
      throw new Error("WRONG_BIN");
    }

    if (!pendingSuperAdminContext || Date.now() > pendingSuperAdminContext.expiresAt) {
      pendingSuperAdminContext = null;
      throw new Error("SESSION_EXPIRED");
    }

    const { token, session: tempSession, profile: pendingProfile, resolvedEmail, userRole } = pendingSuperAdminContext;

    if (this.isSupabaseConfigured() && !pendingSuperAdminContext.binVerifiedAt) {
      // Authoritative BIN verification using the exact same temporary token.
      const trackingRes = await rpcVerifyAdminBinWithTracking(cleanBin, token);
      if (!trackingRes.success) {
        if (trackingRes.isTechnicalError || trackingRes.status === "ERROR") {
          const err = new Error("BIN_VERIFICATION_UNAVAILABLE");
          (err as any).technicalError = trackingRes.error;
          throw err;
        }

        if (trackingRes.is_locked || trackingRes.status === "LOCKED") {
          pendingSuperAdminContext = null;
          clearStoredSupabaseAuthSession();
          setSupabaseAuthToken(null);
          const err = new Error("BIN_LOCKED_FROZEN");
          (err as any).remainingAttempts = 0;
          (err as any).failedAttempts = trackingRes.failed_attempts || 3;
          throw err;
        }

        const err = new Error("WRONG_BIN");
        (err as any).remainingAttempts = trackingRes.remaining_attempts;
        (err as any).failedAttempts = trackingRes.failed_attempts;
        throw err;
      }
      // If profile loading or session reactivation fails after a correct BIN,
      // a retry must resume without consuming another BIN attempt.
      pendingSuperAdminContext.binVerifiedAt = Date.now();
    } else if (!this.isSupabaseConfigured()) {
      const isValidBin =
        cleanBin === SUPER_ADMIN_TEST_ACCOUNT.bin ||
        cleanBin === "1234" ||
        cleanBin === "123456";
      if (!isValidBin) throw new Error("WRONG_BIN");
      pendingSuperAdminContext.binVerifiedAt = Date.now();
    }

    let finalProfile: AdminProfileResult = pendingProfile;
    if (this.isSupabaseConfigured()) {
      const gate = await this.getAdminLoginGate(token);
      if (!gate.authenticated || !gate.is_admin || gate.is_active === false) {
        throw new Error("ACCESS_DENIED_INACTIVE");
      }
      // BIN has passed. Only now activate the protected server session.
      await reactivateMyAccountSession(token);
      const authoritativeProfile = await this.getAdminProfile(token);
      if (!authoritativeProfile || !authoritativeProfile.authenticated || !authoritativeProfile.is_admin || authoritativeProfile.is_active === false) {
        throw new Error("PROFILE_RPC_FAILED");
      }
      finalProfile = authoritativeProfile;
    }

    // Commit only after BIN, current account status, and server permissions succeed.
    saveStoredSupabaseAuthSession(tempSession);
    setSupabaseAuthToken(token);

    const session: UserSession = {
      userId: finalProfile.admin_id || tempSession.user.id,
      authUserId: tempSession.user.id,
      email: finalProfile.email || tempSession.user.email || resolvedEmail,
      fullName: finalProfile.full_name || finalProfile.username || resolvedEmail.split("@")[0],
      role: (finalProfile.role || userRole) as UserRole,
      permissions: finalProfile.permissions || [],
      tokenExpiresAt: createLocalSessionExpiry(),
    };

    inMemorySession = session;
    const storage = getLocalStorage();
    if (storage) {
      storage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
    }

    // Temporary context consumed and wiped
    pendingSuperAdminContext = null;
    return session;
  }

  hasPendingSuperAdminContext(): boolean {
    return Boolean(pendingSuperAdminContext && Date.now() <= pendingSuperAdminContext.expiresAt);
  }

  clearPendingSuperAdminContext(): void {
    pendingSuperAdminContext = null;
  }

  async logout(options?: { revokeCurrentSession?: boolean }): Promise<void> {
    // Explicit "sign out only" revokes the server session before local credentials
    // are cleared. Saved sign-out deliberately preserves the refresh credential.
    if (options?.revokeCurrentSession) {
      await revokeCurrentAccountSession();
    }
    pendingBinChangeSession = null;
    clearStoredSupabaseAuthSession();
    inMemorySession = null;
    pendingSuperAdminContext = null;
    const storage = getLocalStorage();
    if (storage) {
      storage.removeItem(SESSION_STORAGE_KEY);
    }
  }

  async getCurrentSession(forceRefresh = false): Promise<UserSession | null> {
    // Never rehydrate a local/demo session in production when the authoritative
    // Supabase Auth backend is unavailable or misconfigured.
    if (config.env === "production" && !this.isSupabaseConfigured()) {
      await this.logout();
      return null;
    }

    let activeSupabaseSession: SupabaseAuthSession | null = null;
    if (this.isSupabaseConfigured()) {
      // Validate that Supabase Auth token is active and valid. getSupabaseAuthSession
      // also reconciles this module's bearer token with the shared persisted session.
      activeSupabaseSession = await this.getSupabaseAuthSession();
      if (!activeSupabaseSession?.access_token) {
        await this.logout();
        return null;
      }
    }

    const activeAuthUserId = activeSupabaseSession?.user?.id || "";
    if (this.isSupabaseConfigured() && !activeAuthUserId) {
      await this.logout();
      return null;
    }
    if (
      this.isSupabaseConfigured() &&
      inMemorySession &&
      inMemorySession.authUserId !== activeAuthUserId
    ) {
      // A different Supabase identity is now active (usually from another tab).
      // Discard the previous account's cached role/permissions before returning
      // anything to the UI.
      inMemorySession = null;
      const storage = getLocalStorage();
      storage?.removeItem(SESSION_STORAGE_KEY);
    }

    if (!forceRefresh && inMemorySession && new Date(inMemorySession.tokenExpiresAt).getTime() > Date.now()) {
      return inMemorySession;
    }

    // Rehydrate from the last locally persisted session first when offline.
    // The cached session is usable only until its existing expiry; server-authoritative
    // mutations remain blocked by the transport while disconnected.
    let serverProfile: AdminProfileResult | null = null;
    const browserReportsOnline = typeof navigator === "undefined" || navigator.onLine !== false;
    if (this.isSupabaseConfigured() && browserReportsOnline) {
      const supabaseSession = await this.getSupabaseAuthSession();
      if (supabaseSession?.access_token) {
        // A captive portal or a stalled connection must not hold the launch screen
        // indefinitely. A timeout is treated as "server not reachable", not as a
        // confirmed revocation; an explicit inactive/unauthenticated profile still logs out.
        const profileResult = await Promise.race<AdminProfileResult | null>([
          this.getAdminProfile(supabaseSession.access_token),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500)),
        ]);
        serverProfile = profileResult as AdminProfileResult | null;
        if (serverProfile && (
          !serverProfile.authenticated ||
          !serverProfile.is_admin ||
          serverProfile.is_active === false ||
          serverProfile.auth_user_id !== supabaseSession.user.id
        )) {
          await this.logout();
          return null;
        }
      }
    }

    const storage = getLocalStorage();
    if (storage) {
      const stored = storage.getItem(SESSION_STORAGE_KEY);
      let storedSession: UserSession | null = null;
      if (stored) {
        try {
          storedSession = JSON.parse(stored) as UserSession;
        } catch {
          storage.removeItem(SESSION_STORAGE_KEY);
        }
      }

      // A profile cache is valid only for the Supabase identity that is currently
      // selected in this origin. Never fall back to another admin's cached role
      // when the new account's profile request is offline or times out.
      if (
        this.isSupabaseConfigured() &&
        storedSession &&
        storedSession.authUserId !== activeAuthUserId
      ) {
        storedSession = null;
        storage.removeItem(SESSION_STORAGE_KEY);
      }

      // A successful server profile read is authoritative even when the local
      // 24-hour-era cache has expired. Rebuild it and refresh permissions instead
      // of treating a still-valid Supabase session as logged out.
      if (serverProfile) {
        const supabaseSession = await this.getSupabaseAuthSession();
        if (
          !supabaseSession?.user?.id ||
          supabaseSession.user.id !== activeAuthUserId ||
          supabaseSession.user.id !== serverProfile.auth_user_id
        ) {
          inMemorySession = null;
          storage.removeItem(SESSION_STORAGE_KEY);
          return null;
        }
        const session: UserSession = {
          userId: serverProfile.admin_id || storedSession?.userId || supabaseSession.user.id,
          authUserId: supabaseSession.user.id,
          email: serverProfile.email || storedSession?.email || supabaseSession?.user.email || "",
          fullName: serverProfile.full_name || serverProfile.username || storedSession?.fullName || "",
          role: serverProfile.role || storedSession?.role || "OPERATOR",
          permissions: serverProfile.permissions || [],
          tokenExpiresAt: createLocalSessionExpiry(),
        };
        inMemorySession = session;
        storage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
        return session;
      }

      // A profile timeout is not proof that the account was revoked. Keep the
      // last known session for offline-first navigation; sensitive server actions
      // remain protected by the server-side session and permission checks.
      if (storedSession) {
        inMemorySession = storedSession;
        return storedSession;
      }
    } else if (serverProfile && this.isSupabaseConfigured()) {
      const supabaseSession = await this.getSupabaseAuthSession();
      if (
        !supabaseSession?.user?.id ||
        supabaseSession.user.id !== activeAuthUserId ||
        supabaseSession.user.id !== serverProfile.auth_user_id
      ) {
        inMemorySession = null;
        return null;
      }
      const session: UserSession = {
        userId: serverProfile.admin_id || supabaseSession.user.id,
        authUserId: supabaseSession.user.id,
        email: serverProfile.email || supabaseSession?.user.email || "",
        fullName: serverProfile.full_name || serverProfile.username || "",
        role: serverProfile.role || "OPERATOR",
        permissions: serverProfile.permissions || [],
        tokenExpiresAt: createLocalSessionExpiry(),
      };
      inMemorySession = session;
      return session;
    }
    return null;
  }

  hasPermission(session: UserSession | null, permission: Permission): boolean {
    if (!session) return false;
    const roleNormalized = String(session.role || '').toUpperCase().replace(/\s+/g, '_');
    if (roleNormalized === 'SUPER_ADMIN') return true;
    return Boolean(session.permissions?.includes(permission));
  }

  hasRole(session: UserSession | null, role: UserRole): boolean {
    if (!session) return false;
    const roleNormalized = String(session.role || '').toUpperCase().replace(/\s+/g, '_');
    if (roleNormalized === 'SUPER_ADMIN') return true;
    return roleNormalized === String(role).toUpperCase().replace(/\s+/g, '_');
  }

  async verifyCurrentAdminBin(bin: string): Promise<{ success: boolean; error: string | null; remainingAttempts?: number; failedAttempts?: number; status?: string }> {
    const cleanBin = normalizeBinDigits(bin.trim());
    if (!/^\d{4,}$/.test(cleanBin)) return { success: false, error: 'WRONG_BIN' };
    if (!this.isSupabaseConfigured()) return { success: false, error: 'SERVER_BIN_VERIFICATION_REQUIRED' };
    const session = await this.getSupabaseAuthSession();
    const token = getSupabaseAuthToken() || session?.access_token;
    if (!session?.user?.id || !token) return { success: false, error: 'ACTIVE_ADMIN_SESSION_REQUIRED' };
    try {
      const result = await rpcVerifyAdminBinWithTracking(cleanBin, token);
      if (result.success) return { success: true, error: null, status: result.status };
      if (result.isTechnicalError || result.status === 'ERROR') {
        return { success: false, error: 'BIN_VERIFICATION_UNAVAILABLE', status: result.status };
      }
      // Only an authenticated, active account with a rejected PIN is a wrong BIN.
      // The RPC also reports authentication/account-state failures; never disguise
      // those as a bad PIN or consume the user's remaining BIN attempts.
      const error =
        result.is_locked || result.status === 'LOCKED' ? 'BIN_LOCKED_FROZEN'
          : result.status === 'UNAUTHENTICATED' ? 'ACTIVE_ADMIN_SESSION_REQUIRED'
          : result.status === 'INACTIVE' ? 'ADMIN_ACCOUNT_INACTIVE'
          : result.status === 'ACTIVE' ? 'WRONG_BIN'
          : 'BIN_VERIFICATION_UNAVAILABLE';
      return {
        success: false,
        error,
        remainingAttempts: result.remaining_attempts,
        failedAttempts: result.failed_attempts,
        status: result.status,
      };
    } catch {
      return { success: false, error: 'BIN_VERIFICATION_UNAVAILABLE' };
    }
  }

  verifyBin(bin: string): boolean {
    const cleanBin = bin.trim();
    return cleanBin === SUPER_ADMIN_TEST_ACCOUNT.bin || cleanBin === "1234" || cleanBin === "123456";
  }
}

export const authService: AuthService = new DefaultAuthService();
