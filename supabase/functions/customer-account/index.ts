import { createClient } from "npm:@supabase/supabase-js@2";
import { readBoundedRequestBody } from "../_shared/http/requestBodyLimit.ts";
import { CUSTOMER_ACCOUNT_TERMS_VERSION } from "../_shared/customerAccountTerms.ts";
import { canRegisterCustomerSession } from "../_shared/customerSessionPolicy.ts";
import { buildWhatsAppRecoveryDestinations } from "../_shared/whatsappPhone.ts";
import { sendWhatsAppRecoveryOtp } from "../_shared/whatsappCloud.ts";
import { isWhatsAppRecoveryRuntimeConfig } from "../_shared/whatsappConfig.ts";

const TERMS_VERSION = CUSTOMER_ACCOUNT_TERMS_VERSION;
const SESSION_DAYS = 7;
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};
type Json = Record<string, unknown>;
const respond = (status: number, body: Json) =>
  new Response(JSON.stringify(body), { status, headers: corsHeaders });

// Fingerprint the authenticated customer's own read model so unchanged polls return
// a tiny invalidation response instead of retransmitting the complete snapshot.
async function snapshotVersion(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
const knownVersion = (value: unknown) =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value) ? value : "";
const genericFailure = () => respond(401, { ok: false, error: "ACCOUNT_UNAVAILABLE_OR_INVALID" });
const normalize = (value: unknown, max = 256) =>
  typeof value === "string" && value.length <= max ? value.trim() : "";
const rawPassword = (value: unknown) => typeof value === "string" && value.length <= 128 ? value : "";
const customerCode = (customerId: string) => customerId.replace(/-/g, "").slice(0, 4).toUpperCase();
const strongPassword = (value: string) => {
  if (value.length < 8 || value.length > 128) return false;
  const common = new Set(["password", "password123", "12345678", "qwerty123", "11111111", "123456789", "1234567890", "qwertyuiop", "abc12345", "letmein123", "iloveyou", "admin123", "welcome1", "monkey123", "dragon123"]);
  return !common.has(value.trim().toLowerCase()) && !/^(.)(\1){7,}$/.test(value);
};
const validTemporaryCode = (value: string) =>
  /^[a-z0-9]{6}$/.test(value) && /[a-z]/.test(value) && /[0-9]/.test(value);
const makeTemporaryCode = () => {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const bytes = crypto.getRandomValues(new Uint8Array(6));
    const value = Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
    if (validTemporaryCode(value)) return value;
  }
  throw new Error("TEMPORARY_CODE_GENERATION_FAILED");
};
const hashTemporaryCode = async (value: string, pepper: string) => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(pepper + ":" + value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
};
const makeInternalAuthPassword = () => {
  const lower = "abcdefghijklmnopqrstuvwxyz";
  const upper = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const digits = "0123456789";
  const symbols = "!@#$%^&*";
  const alphabet = lower + upper + digits + symbols;
  const randomIndex = (max: number) => (crypto.getRandomValues(new Uint32Array(1))[0] ?? 0) % max;
  const chars = [
    lower.charAt(randomIndex(lower.length)),
    upper.charAt(randomIndex(upper.length)),
    digits.charAt(randomIndex(digits.length)),
    symbols.charAt(randomIndex(symbols.length)),
    ...Array.from({ length: 44 }, () => alphabet.charAt(randomIndex(alphabet.length))),
  ];
  for (let index = chars.length - 1; index > 0; index -= 1) {
    const swapIndex = randomIndex(index + 1);
    [chars[index], chars[swapIndex]] = [chars[swapIndex], chars[index]];
  }
  return chars.join("");
};
const decodeClaims = (jwt: string): Record<string, unknown> | null => {
  try {
    const part = jwt.split(".")[1];
    if (!part) return null;
    const normalized = part.replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=")));
  } catch { return null; }
};

Deno.serve(async (request: Request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return respond(405, { ok: false, error: "METHOD_NOT_ALLOWED" });

  const url = Deno.env.get("SUPABASE_URL");
  const secret = Deno.env.get("auth_supabase_secret_key") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") || Deno.env.get("SUPABASE_PUBLISHABLE_KEY");
  if (!url || !secret || !anonKey) return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
  const serviceUrl: string = url;
  const serviceSecret: string = secret;
  const publicApiKey: string = anonKey;

  const admin = createClient(serviceUrl, serviceSecret, { auth: { persistSession: false, autoRefreshToken: false } });
  const authClient = createClient(serviceUrl, publicApiKey, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
  const declaredLength = Number(request.headers.get("content-length") || 0);
  if (Number.isFinite(declaredLength) && declaredLength > 16384) return respond(413, { ok: false, error: "REQUEST_TOO_LARGE" });
  const bodyBytes = await readBoundedRequestBody(request, 16384).catch(() => null);
  if (bodyBytes === null) return respond(413, { ok: false, error: "REQUEST_TOO_LARGE" });
  const bodyText = new TextDecoder().decode(bodyBytes);
  let input: (Json & { action?: string }) | null;
  try { input = JSON.parse(bodyText) as (Json & { action?: string }) | null; }
  catch { return respond(400, { ok: false, error: "INVALID_REQUEST" }); }
  if (!input || typeof input.action !== "string") return respond(400, { ok: false, error: "INVALID_REQUEST" });
  const action = input.action;
  const bearer = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() || "";
  const now = new Date();

  async function resolveQr(rawToken: unknown) {
    const token = normalize(rawToken, 64);
    if (!token || !/^[A-Za-z0-9_-]+$/.test(token)) return null;

    // Customer UUIDs are login identifiers, not QR capabilities. They can only
    // identify the account; password/session checks remain mandatory.
    const isCustomerUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(token);
    if (isCustomerUuid) {
      const { data: customer, error: customerError } = await admin.from("customers")
        .select("id,name,is_active,status,deleted_at").eq("id", token).maybeSingle();
      if (customerError || !customer || customer.is_active !== true || customer.deleted_at ||
        customer.status === "DELETED") return null;
      return { token, customer: { ...customer, customer_code: customerCode(customer.id) }, isQrToken: false };
    }

    // Customer codes are the canonical four-character prefix generated from the
    // customer's UUID by public.derive_customer_code(). The customers table has
    // no customer_code column, so resolve that code against the UUID range.
    if (/^[0-9a-f]{4}$/i.test(token)) {
      const prefix = token.toLowerCase();
      const { data: matches, error: codeError } = await admin.from("customers")
        .select("id,name,is_active,status,deleted_at")
        .gte("id", `${prefix}0000-0000-0000-0000-000000000000`)
        .lte("id", `${prefix}ffff-ffff-ffff-ffff-ffffffffffff`)
        .eq("is_active", true).is("deleted_at", null).limit(2);
      if (codeError || !matches || matches.length !== 1 || matches[0].status === "DELETED") return null;
      const customer = matches[0];
      return { token, customer: { ...customer, customer_code: customerCode(customer.id) }, isQrToken: false };
    }

    // Only opaque public customer QR capabilities may authorize first-time activation.
    if (token.length >= 24) {
      const { data: qr, error: qrError } = await admin.from("qr_tokens")
        .select("target_id,expires_at").eq("public_token", token).eq("token_type", "CUSTOMER")
        .eq("is_active", true).maybeSingle();
      if (qrError || !qr || (qr.expires_at && new Date(qr.expires_at).getTime() <= Date.now())) return null;
      const { data: customer, error: customerError } = await admin.from("customers")
        .select("id,name,is_active,status,deleted_at").eq("id", qr.target_id).maybeSingle();
      if (customerError || !customer || customer.is_active !== true || customer.deleted_at ||
        customer.status === "DELETED") return null;
      return { token, customer: { ...customer, customer_code: customerCode(customer.id) }, isQrToken: true };
    }

    return null;
  }

  async function getCustomerQrToken(customerId: string): Promise<string | null> {
    const { data } = await admin.from("qr_tokens")
      .select("public_token").eq("target_id", customerId).eq("token_type", "CUSTOMER")
      .eq("is_active", true).maybeSingle();
    return typeof data?.public_token === "string" && data.public_token.length >= 24
      ? data.public_token
      : null;
  }

  async function userFromBearer() {
    if (!bearer || bearer === anonKey) return null;
    const { data, error } = await admin.auth.getUser(bearer);
    return error || !data.user ? null : { user: data.user, claims: decodeClaims(bearer) };
  }

  async function linkForUser(userId: string) {
    const { data, error } = await admin.from("customer_account_links")
      .select("customer_id,auth_user_id,login_email,auth_provider,account_status,must_change_password,email_verified,terms_version")
      .eq("auth_user_id", userId).maybeSingle();
    if (error || !data) return null;
    const { data: customer, error: customerError } = await admin.from("customers")
      .select("id,name,is_active,status,deleted_at").eq("id", data.customer_id).maybeSingle();
    if (customerError || !customer || customer.is_active !== true || customer.deleted_at ||
      customer.status === "DELETED" || data.account_status !== "ACTIVE") return null;
    return { ...data, customer: { ...customer, customer_code: customerCode(customer.id) } };
  }

  async function registerSession(link: any, userId: string, claims: Record<string, unknown> | null, allowFreshPasswordSession = false) {
    const sessionId = normalize(claims?.session_id, 64);
    const issuedAt = Number(claims?.iat);
    if (!/^[0-9a-f-]{36}$/i.test(sessionId) || !Number.isSafeInteger(issuedAt) || issuedAt <= 0) return false;
    const { data: existing, error: existingError } = await admin.from("customer_account_sessions")
      .select("session_id,auth_issued_at,expires_at,revoked_at")
      .eq("customer_id", link.customer_id).maybeSingle();
    if (existingError) return false;
    // Password-authenticated sign-ins are freshly verified by Supabase in this
    // request. Permit replacing the previous session when Auth's second-resolution
    // iat ties, while still rejecting older tokens and stale non-password sessions.
    if (!canRegisterCustomerSession(existing ?? null, sessionId, issuedAt, allowFreshPasswordSession)) return false;
    const expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const { error } = await admin.from("customer_account_sessions").upsert({
      customer_id: link.customer_id, auth_user_id: userId, session_id: sessionId,
      auth_issued_at: issuedAt, created_at: now.toISOString(), expires_at: expiresAt, revoked_at: null,
    }, { onConflict: "customer_id" });
    return !error;
  }

  async function activeSessionExpiresAt(link: any, userId: string, claims: Record<string, unknown> | null): Promise<string | null> {
    const sessionId = normalize(claims?.session_id, 64);
    const { data: registered, error } = await admin.from("customer_account_sessions")
      .select("session_id,expires_at,revoked_at").eq("customer_id", link.customer_id)
      .eq("auth_user_id", userId).maybeSingle();
    if (error || !registered || registered.revoked_at || registered.session_id !== sessionId ||
      new Date(registered.expires_at).getTime() <= Date.now()) return null;
    return registered.expires_at;
  }

  async function sessionIsActive(link: any, userId: string, claims: Record<string, unknown> | null) {
    return Boolean(await activeSessionExpiresAt(link, userId, claims));
  }


  async function rateLimit(customerId: string, actionName: string, maxAttempts: number, windowSeconds: number, reset = false) {
    const { data, error } = await admin.rpc("customer_account_consume_rate_limit", {
      p_rate_key: customerId, p_action: actionName, p_max_attempts: maxAttempts,
      p_window_seconds: windowSeconds, p_reset: reset,
    });
    return !error && data === true;
  }

  async function requireAdmin() {
    const authenticated = await userFromBearer();
    if (!authenticated) return null;
    const response = await fetch(serviceUrl.replace(/\/+$/, "") + "/rest/v1/rpc/get_current_admin_profile", {
      method: "POST",
      headers: { apikey: serviceSecret, Authorization: "Bearer " + bearer, "Content-Type": "application/json" },
      body: "{}",
    });
    if (!response.ok) return null;
    const raw = await response.json().catch(() => null);
    const profile = Array.isArray(raw) ? raw[0] : raw;
    if (!profile || profile.auth_user_id !== authenticated.user.id || profile.is_admin !== true || profile.is_active !== true) return null;
    const permissions = Array.isArray(profile.permissions) ? profile.permissions : [];
    const authorized = profile.role === "SUPER_ADMIN" ||
      permissions.includes("customers:edit") || permissions.includes("customers:write") ||
      permissions.includes("customers:manage") || permissions.includes("customer_accounts:manage") ||
      permissions.includes("customer_accounts:reset") || permissions.includes("admin:manage");
    if (!authorized) return null;
    return { adminId: typeof profile.admin_id === "string" ? profile.admin_id : null };
  }

  try {
    if (action === "resolve-order-customer-id") {
      const orderToken = normalize(input.token, 128);
      if (!orderToken || orderToken.length < 20 || !/^[A-Za-z0-9_-]+$/.test(orderToken)) return genericFailure();
      const { data: qr, error: qrError } = await admin.from("qr_tokens")
        .select("target_id,expires_at").eq("public_token", orderToken).eq("token_type", "ORDER")
        .eq("is_active", true).maybeSingle();
      if (qrError || !qr || (qr.expires_at && new Date(qr.expires_at).getTime() <= Date.now())) return genericFailure();
      const { data: order, error: orderError } = await admin.from("orders")
        .select("customer_id,deleted_at,cancelled_at").eq("id", qr.target_id).maybeSingle();
      if (orderError || !order || order.deleted_at || order.cancelled_at || !order.customer_id) return genericFailure();
      const { data: customer, error: customerError } = await admin.from("customers")
        .select("id,is_active,status,deleted_at").eq("id", order.customer_id).maybeSingle();
      if (customerError || !customer || customer.is_active !== true || customer.deleted_at || customer.status === "DELETED") return genericFailure();
      return respond(200, { ok: true, customer_id: customer.id });
    }

    if (action === "entry") {
      const resolved = await resolveQr(input.token);
      if (!resolved) return genericFailure();
      const { data: link, error } = await admin.from("customer_account_links")
        .select("account_status,must_change_password,email_verified,login_email,auth_provider,terms_version")
        .eq("customer_id", resolved.customer.id).maybeSingle();
      if (error) return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
      if (link && link.account_status !== "ACTIVE") return genericFailure();
      return respond(200, {
        ok: true, valid: true, activated: Boolean(link),
        customer_name: resolved.customer.name,
        customer_code: resolved.customer.customer_code ?? null,
        email_recovery_available: Boolean(link?.email_verified && link?.login_email &&
          !String(link.login_email).endsWith(".invalid")),
        auth_provider: link?.auth_provider ?? null,
        terms_version: link?.terms_version ?? null,
      });
    }

    if (action === "activate-password") {
      const resolved = await resolveQr(input.token);
      const password = rawPassword(input.password);
      if (!resolved || !resolved.isQrToken || !(await rateLimit(resolved.customer.id, "ACTIVATE", 5, 3600)) ||
        !strongPassword(password) || input.confirmPassword !== password ||
        input.termsAccepted !== true || input.termsVersion !== TERMS_VERSION) return genericFailure();
      const { data: existing, error: existingError } = await admin.from("customer_account_links")
        .select("customer_id").eq("customer_id", resolved.customer.id).maybeSingle();
      if (existingError) return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
      if (existing) return respond(409, { ok: false, error: "ACCOUNT_ALREADY_ACTIVATED" });
      const loginEmail = "cp-customer-" + resolved.customer.id + "@accounts.chargerpoint.invalid";
      const { data: created, error: createError } = await admin.auth.admin.createUser({
        email: loginEmail, password, email_confirm: true,
        user_metadata: { account_type: "customer" },
      });
      if (createError || !created.user) {
        console.error("Customer account activation failed", createError?.status ?? "unknown");
        return respond(503, { ok: false, error: "ACTIVATION_UNAVAILABLE" });
      }
      const { error: linkError } = await admin.from("customer_account_links").insert({
        customer_id: resolved.customer.id, auth_user_id: created.user.id, login_email: loginEmail,
        account_status: "ACTIVE", auth_provider: "password", must_change_password: false, email_verified: false,
        terms_version: TERMS_VERSION, terms_accepted_at: now.toISOString(), password_changed_at: now.toISOString(),
      });
      if (linkError) {
        await admin.auth.admin.deleteUser(created.user.id);
        return respond(409, { ok: false, error: "ACCOUNT_ALREADY_ACTIVATED" });
      }
      const { data: signedIn, error: signInError } = await authClient.auth.signInWithPassword({ email: loginEmail, password });
      if (signInError || !signedIn.session) {
        await admin.from("customer_account_links").delete().eq("customer_id", resolved.customer.id);
        await admin.auth.admin.deleteUser(created.user.id);
        return respond(503, { ok: false, error: "ACTIVATION_UNAVAILABLE" });
      }
      const claims = decodeClaims(signedIn.session.access_token);
      const { data: link } = await admin.from("customer_account_links").select("customer_id").eq("customer_id", resolved.customer.id).single();
      if (!link || !(await registerSession(link, created.user.id, claims))) {
        await admin.from("customer_account_links").delete().eq("customer_id", resolved.customer.id);
        await admin.auth.admin.deleteUser(created.user.id);
        return respond(503, { ok: false, error: "ACTIVATION_UNAVAILABLE" });
      }
      await rateLimit(resolved.customer.id, "ACTIVATE", 5, 3600, true);
      return respond(200, { ok: true, session: signedIn.session, session_expires_at: await activeSessionExpiresAt(link, created.user.id, claims) });
    }

    if (action === "login-temporary-code") {
      const resolved = await resolveQr(input.token);
      const temporaryCode = rawPassword(input.temporaryCode);
      if (!resolved || !validTemporaryCode(temporaryCode) ||
          !(await rateLimit(resolved.customer.id, "LOGIN", 8, 900))) return genericFailure();
      const { data: link, error: linkError } = await admin.from("customer_account_links")
        .select("customer_id,auth_user_id,login_email,account_status,must_change_password,email_verified,terms_version,auth_provider")
        .eq("customer_id", resolved.customer.id).maybeSingle();
      if (linkError || !link || link.account_status !== "ACTIVE" || link.must_change_password !== true) return genericFailure();
      const codeHash = await hashTemporaryCode(temporaryCode, serviceSecret);
      await admin.from("customer_account_temporary_codes")
        .update({ status: "ACTIVE", processing_at: null })
        .eq("customer_id", resolved.customer.id).eq("status", "PROCESSING")
        .lt("processing_at", new Date(now.getTime() - 2 * 60 * 1000).toISOString())
        .gt("expires_at", now.toISOString());
      const { data: claimed, error: claimError } = await admin.from("customer_account_temporary_codes")
        .update({ status: "PROCESSING", processing_at: now.toISOString() })
        .eq("customer_id", resolved.customer.id).eq("code_hash", codeHash)
        .eq("status", "ACTIVE").gt("expires_at", now.toISOString())
        .select("customer_id").maybeSingle();
      if (claimError || !claimed) return genericFailure();

      const internalPassword = makeInternalAuthPassword();
      const { error: passwordError } = await admin.auth.admin.updateUserById(link.auth_user_id, { password: internalPassword });
      if (passwordError) {
        await admin.from("customer_account_temporary_codes").update({ status: "ACTIVE", processing_at: null })
          .eq("customer_id", resolved.customer.id).eq("status", "PROCESSING");
        return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
      }
      const { data: signedIn, error: signInError } = await authClient.auth.signInWithPassword({
        email: link.login_email, password: internalPassword,
      });
      if (signInError || !signedIn.session || signedIn.user?.id !== link.auth_user_id) {
        await admin.from("customer_account_temporary_codes").update({ status: "ACTIVE", processing_at: null })
          .eq("customer_id", resolved.customer.id).eq("status", "PROCESSING");
        return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
      }
      const claims = decodeClaims(signedIn.session.access_token);
      if (!(await registerSession(link, signedIn.user.id, claims, true))) {
        await admin.from("customer_account_temporary_codes").update({ status: "ACTIVE", processing_at: null })
          .eq("customer_id", resolved.customer.id).eq("status", "PROCESSING");
        return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
      }
      const { error: consumeError } = await admin.from("customer_account_temporary_codes")
        .update({ status: "CONSUMED", processing_at: null })
        .eq("customer_id", resolved.customer.id).eq("status", "PROCESSING");
      if (consumeError) {
        await admin.from("customer_account_sessions").update({ revoked_at: now.toISOString() })
          .eq("customer_id", resolved.customer.id).eq("auth_user_id", signedIn.user.id)
          .eq("session_id", normalize(claims?.session_id, 64));
        return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
      }
      await rateLimit(resolved.customer.id, "LOGIN", 8, 900, true);
      return respond(200, {
        ok: true, session: signedIn.session, must_change_password: true,
        terms_version: link.terms_version, auth_provider: link.auth_provider,
        customer_code: resolved.customer.customer_code ?? null,
        customer_qr_token: await getCustomerQrToken(resolved.customer.id),
        session_expires_at: await activeSessionExpiresAt(link, signedIn.user.id, claims),
      });
    }

    if (action === "login") {
      const resolved = await resolveQr(input.token);
      const password = rawPassword(input.password);
      if (!resolved || !password || !(await rateLimit(resolved.customer.id, "LOGIN", 8, 900))) return genericFailure();
      const { data: link, error: linkError } = await admin.from("customer_account_links")
        .select("customer_id,auth_user_id,login_email,account_status,must_change_password,email_verified,terms_version,auth_provider")
        .eq("customer_id", resolved.customer.id).maybeSingle();
      if (linkError || !link || link.account_status !== "ACTIVE") return genericFailure();
      const { data: activeTemporaryCode, error: temporaryCodeLookupError } = await admin.from("customer_account_temporary_codes")
        .select("customer_id").eq("customer_id", resolved.customer.id)
        .in("status", ["ACTIVE", "PROCESSING"]).gt("expires_at", now.toISOString()).maybeSingle();
      if (temporaryCodeLookupError) return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
      if (activeTemporaryCode) return genericFailure();
      const { data: signedIn, error: signInError } = await authClient.auth.signInWithPassword({
        email: link.login_email, password,
      });
      if (signInError || !signedIn.session || signedIn.user?.id !== link.auth_user_id) return genericFailure();
      await rateLimit(resolved.customer.id, "LOGIN", 8, 900, true);
      const claims = decodeClaims(signedIn.session.access_token);
      if (!(await registerSession(link, signedIn.user.id, claims, true))) {
        return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
      }
      return respond(200, {
        ok: true, session: signedIn.session, must_change_password: link.must_change_password,
        terms_version: link.terms_version, auth_provider: link.auth_provider,
        customer_code: resolved.customer.customer_code ?? null,
        customer_qr_token: await getCustomerQrToken(resolved.customer.id),
        session_expires_at: await activeSessionExpiresAt(link, signedIn.user.id, claims),
      });
    }

    if (action === "activate-social") {
      const authenticated = await userFromBearer();
      const resolved = await resolveQr(input.token);
      if (!authenticated || !resolved || !resolved.isQrToken ||
        !(await rateLimit(resolved.customer.id, "SOCIAL_ACTIVATE", 5, 3600)) ||
        input.termsAccepted !== true || input.termsVersion !== TERMS_VERSION || !authenticated.user.email) return genericFailure();
      const { data: existing, error } = await admin.from("customer_account_links")
        .select("customer_id").eq("customer_id", resolved.customer.id).maybeSingle();
      if (error) return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
      if (existing) return respond(409, { ok: false, error: "ACCOUNT_ALREADY_ACTIVATED" });
      const { error: linkError } = await admin.from("customer_account_links").insert({
        customer_id: resolved.customer.id, auth_user_id: authenticated.user.id,
        login_email: authenticated.user.email.toLowerCase(),
        auth_provider: ["google", "apple", "facebook"].includes(String(authenticated.user.app_metadata?.provider))
          ? String(authenticated.user.app_metadata?.provider) : "password",
        account_status: "ACTIVE",
        must_change_password: false, email_verified: Boolean(authenticated.user.email_confirmed_at),
        terms_version: TERMS_VERSION, terms_accepted_at: now.toISOString(), password_changed_at: now.toISOString(),
      });
      if (linkError) return respond(409, { ok: false, error: "ACCOUNT_ALREADY_ACTIVATED" });
      const { data: link } = await admin.from("customer_account_links")
        .select("customer_id").eq("customer_id", resolved.customer.id).single();
      if (!link || !(await registerSession(link, authenticated.user.id, authenticated.claims))) {
        await admin.from("customer_account_links").delete().eq("customer_id", resolved.customer.id);
        return respond(503, { ok: false, error: "ACTIVATION_UNAVAILABLE" });
      }
      await rateLimit(resolved.customer.id, "SOCIAL_ACTIVATE", 5, 3600, true);
      return respond(200, { ok: true, must_change_password: false, session_expires_at: await activeSessionExpiresAt(link, authenticated.user.id, authenticated.claims) });
    }

    if (action === "register-session" || action === "verify-session" || action === "portal-data" || action === "customer-activity" || action === "mark-notifications-read" || action === "request-goal" || action === "request-goal-cancellation" || action === "request-history" || action === "complete-password-change" || action === "logout" || action === "accept-terms" || action === "reauthenticate") {
      const authenticated = await userFromBearer();
      if (!authenticated) return genericFailure();
      const link = await linkForUser(authenticated.user.id);
      if (!link) return genericFailure();

      if (action === "reauthenticate") {
        const password = rawPassword(input.password);
        if (!password || link.must_change_password || link.terms_version !== TERMS_VERSION ||
            !(await sessionIsActive(link, authenticated.user.id, authenticated.claims))) return genericFailure();
        const { data: refreshed, error: reauthError } = await authClient.auth.signInWithPassword({
          email: link.login_email, password,
        });
        if (reauthError || !refreshed.session || refreshed.user?.id !== authenticated.user.id) return genericFailure();
        const refreshedClaims = decodeClaims(refreshed.session.access_token);
        if (!(await registerSession(link, authenticated.user.id, refreshedClaims, true))) return genericFailure();
        return respond(200, { ok: true, session: refreshed.session });
      }

      if (action === "register-session") {
        const resolved = await resolveQr(input.token);
        const provider = normalize(authenticated.user.app_metadata?.provider, 32);
        if (!resolved || resolved.customer.id !== link.customer_id ||
          !["google", "apple", "facebook"].includes(provider) || link.auth_provider !== provider ||
          !(await registerSession(link, authenticated.user.id, authenticated.claims))) return genericFailure();
        return respond(200, {
          ok: true, customer_name: link.customer.name,
          customer_code: link.customer.customer_code ?? null,
          auth_provider: link.auth_provider,
          terms_version: link.terms_version,
          must_change_password: link.must_change_password,
          session_expires_at: await activeSessionExpiresAt(link, authenticated.user.id, authenticated.claims),
          email_recovery_available: Boolean(link.email_verified && !String(link.login_email).endsWith(".invalid")),
        });
      }

      if (action === "verify-session") {
        // QR-based entry still verifies the QR against the authenticated account.
        // Biometric login may have no locally stored QR after app data is cleared;
        // in that case the authenticated Supabase user + linked customer + active
        // server session are the proof. A missing token never bypasses session checks.
        if (input.token) {
          const resolved = await resolveQr(input.token);
          if (!resolved || resolved.customer.id !== link.customer_id) return genericFailure();
        }
        if (!(await sessionIsActive(link, authenticated.user.id, authenticated.claims))) return genericFailure();
        return respond(200, {
          ok: true, customer_name: link.customer.name,
          terms_version: link.terms_version,
          must_change_password: link.must_change_password,
          customer_code: link.customer.customer_code ?? null,
          customer_qr_token: await getCustomerQrToken(link.customer_id),
          session_expires_at: await activeSessionExpiresAt(link, authenticated.user.id, authenticated.claims),
          email_recovery_available: Boolean(link.email_verified && !String(link.login_email).endsWith(".invalid")),
        });
      }

      if (action === "accept-terms") {
        const resolved = await resolveQr(input.token);
        if (!resolved || resolved.customer.id !== link.customer_id || input.termsAccepted !== true ||
          input.termsVersion !== TERMS_VERSION || !(await sessionIsActive(link, authenticated.user.id, authenticated.claims)) ||
          link.must_change_password) return genericFailure();
        const { error: termsError } = await admin.from("customer_account_links").update({
          terms_version: TERMS_VERSION, terms_accepted_at: now.toISOString(), updated_at: now.toISOString(),
        }).eq("customer_id", link.customer_id).eq("auth_user_id", authenticated.user.id);
        if (termsError) return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
        const { error: eventError } = await admin.from("customer_account_events").insert({
          customer_id: link.customer_id, event_type: "TERMS_ACCEPTED",
          payload: { terms_version: TERMS_VERSION },
        });
        if (eventError) return respond(503, { ok: false, error: "TERMS_ACCEPTED_AUDIT_PENDING" });
        return respond(200, { ok: true, terms_version: TERMS_VERSION });
      }

      if (action === "logout") {
        const { error } = await admin.from("customer_account_sessions").update({ revoked_at: now.toISOString() })
          .eq("customer_id", link.customer_id).eq("auth_user_id", authenticated.user.id)
          .eq("session_id", normalize(authenticated.claims?.session_id, 64));
        return error ? respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" }) : respond(200, { ok: true });
      }

      if (action === "complete-password-change") {
        const methods = Array.isArray(authenticated.claims?.amr)
          ? (authenticated.claims!.amr as unknown[]).map((item) =>
              typeof item === "string" ? item : item && typeof item === "object" && "method" in item ? String((item as { method: unknown }).method) : "")
          : [];
        const recoverySession = methods.includes("recovery");
        if (!recoverySession && !(await sessionIsActive(link, authenticated.user.id, authenticated.claims))) return genericFailure();
        if (recoverySession && !link.email_verified) return genericFailure();
        const { error: updateError } = await admin.from("customer_account_links").update({
          must_change_password: false, password_changed_at: now.toISOString(), updated_at: now.toISOString(),
        }).eq("customer_id", link.customer_id).eq("auth_user_id", authenticated.user.id);
        if (updateError) return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
        await admin.from("customer_account_events").insert({ customer_id: link.customer_id, event_type: "PASSWORD_CHANGED" });
        if (!(await registerSession(link, authenticated.user.id, authenticated.claims))) {
          return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
        }
        return respond(200, { ok: true, session_expires_at: await activeSessionExpiresAt(link, authenticated.user.id, authenticated.claims), terms_version: link.terms_version });
      }

      const resolved = await resolveQr(input.token);
      if (!resolved || resolved.customer.id !== link.customer_id || link.must_change_password ||
        link.terms_version !== TERMS_VERSION) return genericFailure();
      const { data: registered, error: sessionError } = await admin.from("customer_account_sessions")
        .select("session_id,expires_at,revoked_at").eq("customer_id", link.customer_id).eq("auth_user_id", authenticated.user.id).maybeSingle();
      const currentSessionId = normalize(authenticated.claims?.session_id, 64);
      if (sessionError || !registered || registered.revoked_at ||
        registered.session_id !== currentSessionId || new Date(registered.expires_at).getTime() <= Date.now()) return genericFailure();

      if (action === "request-history") {
        const { data: pending, error: pendingError } = await admin.from("customer_history_access_requests")
          .select("id,status").eq("customer_id", link.customer_id).eq("status", "PENDING").maybeSingle();
        if (pendingError) return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
        if (pending) return respond(200, { ok: true, status: "PENDING" });
        const { data: access, error: accessError } = await admin.from("customer_history_access_requests")
          .select("status,access_expires_at").eq("customer_id", link.customer_id).eq("status", "APPROVED")
          .gt("access_expires_at", now.toISOString()).order("access_expires_at", { ascending: false }).limit(1).maybeSingle();
        if (accessError) return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
        if (access) return respond(200, { ok: true, status: "APPROVED", access_expires_at: access.access_expires_at });
        const { error: insertError } = await admin.from("customer_history_access_requests").insert({
          customer_id: link.customer_id, status: "PENDING", requested_at: now.toISOString(),
        });
        if (insertError) {
          if (insertError.code === "23505") return respond(200, { ok: true, status: "PENDING" });
          return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
        }
        return respond(200, { ok: true, status: "PENDING" });
      }

      if (action === "request-goal") {
        const { data: activeGoal, error: activeGoalError } = await admin.from("goals")
          .select("id").eq("customer_id", link.customer_id).eq("status", "ACTIVE").limit(1).maybeSingle();
        const { data: pendingRequest, error: pendingRequestError } = await admin.from("goal_requests")
          .select("id").eq("customer_id", link.customer_id).eq("status", "PENDING").limit(1).maybeSingle();
        if (activeGoalError || pendingRequestError) return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
        if (activeGoal) return respond(409, { ok: false, error: "GOAL_ALREADY_ACTIVE" });
        const ensureGoalRequestEvent = async (requestId: string): Promise<boolean> => {
          const { data: existingEvent, error: eventLookupError } = await admin.from("customer_account_events")
            .select("id").eq("customer_id", link.customer_id).eq("event_type", "GOAL_REQUESTED")
            .contains("payload", { goal_request_id: requestId }).limit(1).maybeSingle();
          if (eventLookupError) {
            console.error("Goal request notification lookup failed");
            return false;
          }
          if (existingEvent) return true;
          const { error: eventInsertError } = await admin.from("customer_account_events").insert({
            customer_id: link.customer_id,
            event_type: "GOAL_REQUESTED",
            payload: { goal_request_id: requestId },
          });
          if (eventInsertError) {
            console.error("Goal request notification could not be recorded");
            return false;
          }
          return true;
        };
        if (pendingRequest) {
          if (!(await ensureGoalRequestEvent(pendingRequest.id))) return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
          return respond(200, { ok: true, already_pending: true, status: "PENDING" });
        }

        const requestId = crypto.randomUUID();
        const { data: created, error: createError } = await admin.from("goal_requests").insert({
          id: requestId,
          customer_id: link.customer_id,
          requested_target: null,
          status: "PENDING",
          created_at: now.toISOString(),
          updated_at: now.toISOString(),
          version: 1,
        }).select("id,status,created_at").single();
        if (createError) {
          if (createError.code === "23505") {
            const { data: duplicateRequest } = await admin.from("goal_requests")
              .select("id").eq("customer_id", link.customer_id).eq("status", "PENDING").limit(1).maybeSingle();
            if (!duplicateRequest || !(await ensureGoalRequestEvent(duplicateRequest.id))) return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
            return respond(200, { ok: true, already_pending: true, status: "PENDING" });
          }
          console.error("Customer goal request could not be recorded");
          return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
        }
        if (!(await ensureGoalRequestEvent(created.id))) return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
        return respond(200, { ok: true, already_pending: false, request: created });
      }

      if (action === "request-goal-cancellation") {
        // This action invokes a service-role-only RPC. A valid Supabase JWT is
        // not enough: require the customer's currently registered, unrevoked
        // application session before using elevated database privileges.
        if (!(await sessionIsActive(link, authenticated.user.id, authenticated.claims))) return genericFailure();

        const goalId = typeof input.goal_id === "string" ? input.goal_id.trim() : "";
        const reason = typeof input.reason === "string" ? input.reason.trim() : "";
        if (!/^[0-9a-f-]{36}$/i.test(goalId) || reason.length < 3 || reason.length > 500) {
          return respond(400, { ok: false, error: "INVALID_REQUEST" });
        }

        // The authenticated account link supplies customer_id; the browser cannot
        // choose another customer's goal. The DB RPC locks the goal and writes
        // the request + version atomically without granting direct table writes.
        const { data: result, error: requestError } = await admin.rpc(
          "customer_request_goal_cancellation",
          { p_customer_id: link.customer_id, p_goal_id: goalId, p_reason: reason },
        );
        if (requestError) {
          const code = String(requestError.code || "");
          if (code === "P0002") return genericFailure();
          if (code === "P0001") return respond(409, { ok: false, error: "GOAL_NOT_AVAILABLE" });
          if (code === "22023") return respond(400, { ok: false, error: "INVALID_REQUEST" });
          console.error("Goal cancellation request could not be recorded");
          return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
        }
        return respond(200, {
          ok: true,
          already_pending: Boolean(result?.already_pending),
          status: "PENDING",
        });
      }

      if (action === "mark-notifications-read") {
        if (!(await sessionIsActive(link, authenticated.user.id, authenticated.claims))) return genericFailure();
        // Only mark notifications belonging to the authenticated customer. Keep this
        // server-side so the read state survives reinstall and follows the account.
        const { data: changedEvents, error: markError } = await admin
          .from("customer_account_events")
          .update({ is_read: true })
          .eq("customer_id", link.customer_id)
          .eq("is_read", false)
          .select("id");
        if (markError) {
          console.error("Customer notifications could not be marked as read");
          return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
        }
        return respond(200, { ok: true, updated_count: changedEvents?.length ?? 0 });
      }

      if (action === "customer-activity") {
        const [ledgerResult, goalRequestsResult, eventsResult, sessionResult, ordersResult] = await Promise.all([
          admin.from("financial_ledger")
            .select("id,event_type,amount_minor,created_at")
            .eq("customer_id", link.customer_id).order("created_at", { ascending: false }).limit(100),
          admin.from("goal_requests")
            .select("id,status,requested_target,created_at,reviewed_at,rejection_reason")
            .eq("customer_id", link.customer_id).order("created_at", { ascending: false }).limit(20),
          admin.from("customer_account_events")
            .select("id,event_type,is_read,created_at,payload")
            .eq("customer_id", link.customer_id).order("created_at", { ascending: false }).limit(50),
          admin.from("customer_account_sessions")
            .select("created_at,expires_at").eq("customer_id", link.customer_id)
            .eq("auth_user_id", authenticated.user.id).eq("session_id", currentSessionId)
            .is("revoked_at", null).maybeSingle(),
          admin.from("orders").select("id,display_number,created_at")
            .eq("customer_id", link.customer_id).is("deleted_at", null)
            .order("created_at", { ascending: false }).limit(100),
        ]);
        if (ledgerResult.error || goalRequestsResult.error || eventsResult.error || sessionResult.error || ordersResult.error) {
          console.error("Customer activity could not be loaded");
          return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
        }

        // Discounts are stored as immutable order-item snapshots, not as ledger event rows.
        // Project only recognized, non-deleted items belonging to this customer's orders.
        const customerOrders = ordersResult.data ?? [];
        let discountEntries: Array<{ id: string; event_type: string; amount_minor: number; created_at: string; reference_id: string | null; metadata: Record<string, unknown> }> = [];
        if (customerOrders.length) {
          const { data: items, error: itemsError } = await admin.from("order_items")
            .select("id,order_id,discount_snapshot_minor,created_at,financially_recognized_at")
            .in("order_id", customerOrders.map((order: { id: string }) => order.id))
            .is("deleted_at", null)
            .gt("discount_snapshot_minor", 0)
            .not("financially_recognized_at", "is", null)
            .order("created_at", { ascending: false }).limit(100);
          if (itemsError) {
            console.error("Customer discount history could not be loaded");
            return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
          }
          const orderNumbers = new Map(customerOrders.map((order: { id: string; display_number: number }) => [order.id, order.display_number]));
          discountEntries = (items ?? []).map((item: { id: string; order_id: string; discount_snapshot_minor: number; created_at: string }) => ({
            id: "discount-" + item.id,
            event_type: "DISCOUNT",
            amount_minor: Number(item.discount_snapshot_minor),
            created_at: item.created_at,
            reference_id: item.order_id,
            metadata: { order_number: orderNumbers.get(item.order_id) ?? null },
          }));
        }

        const ledger = [...(ledgerResult.data ?? []), ...discountEntries]
          .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
          .slice(0, 150);
        const authTime = Number(authenticated.claims?.auth_time);
        const activitySnapshot = {
          ledger,
          goal_requests: goalRequestsResult.data ?? [],
          events: eventsResult.data ?? [],
          session: sessionResult.data ? { created_at: sessionResult.data.created_at, expires_at: sessionResult.data.expires_at } : null,
          last_login_at: Number.isFinite(authTime) && authTime > 0 ? new Date(authTime * 1000).toISOString() : sessionResult.data?.created_at ?? null,
        };
        const version = await snapshotVersion(activitySnapshot);
        if (knownVersion(input.knownVersion) === version) {
          return respond(200, { ok: true, unchanged: true, version });
        }
        return respond(200, { ok: true, ...activitySnapshot, version });
      }

      const { data: qr, error: qrError } = await admin.from("qr_tokens")
        .select("public_token").eq("target_id", link.customer_id).eq("token_type", "CUSTOMER")
        .eq("is_active", true).limit(1).maybeSingle();
      if (qrError || !qr) return genericFailure();
      const { data: projection, error: projectionError } = await admin.rpc("public_resolve_customer_portal", {
        p_public_token: qr.public_token,
      });
      if (projectionError || !projection) return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });

      // Read the bounded customer-facing history with its true source and IDs. The
      // SQL QR projection intentionally omits source/IDs, which made the client count
      // zero pending Jawwal requests and could incorrectly leave the action enabled.
      const { data: submissionRows, error: submissionError } = await admin.from("qr_payment_submissions")
        .select("id,amount_minor,status,payment_method,created_at,reviewed_at,note,rejection_reason,submission_source,payment_id")
        .eq("customer_id", link.customer_id)
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .limit(10);
      const { count: pendingJawwalCount, error: pendingCountError } = await admin.from("qr_payment_submissions")
        .select("id", { count: "exact", head: true })
        .eq("customer_id", link.customer_id)
        .eq("submission_source", "CUSTOMER_JAWAL_PAY")
        .eq("status", "PENDING");
      if (submissionError || pendingCountError || pendingJawwalCount === null) {
        console.error("Customer payment history or pending Jawwal count could not be loaded");
        return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
      }

      const approvedPaymentIds = (submissionRows ?? [])
        .filter((row: { status: string; payment_id: string | null }) => row.status === "APPROVED" && row.payment_id)
        .map((row: { payment_id: string }) => row.payment_id);
      const paymentAmounts = new Map<string, number>();
      if (approvedPaymentIds.length) {
        const { data: linkedPayments, error: linkedPaymentError } = await admin.from("payments")
          .select("id,amount_minor").in("id", approvedPaymentIds);
        if (linkedPaymentError || !linkedPayments) {
          console.error("Approved customer payment amounts could not be loaded");
          return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
        }
        for (const payment of linkedPayments) paymentAmounts.set(String(payment.id), Number(payment.amount_minor));
      }

      projection.payment_submissions = (submissionRows ?? []).map((row: {
        id: string; amount_minor: number; status: string; payment_method: string;
        created_at: string; reviewed_at: string | null; note: string | null;
        rejection_reason: string | null; submission_source: string; payment_id: string | null;
      }) => ({
        id: row.id,
        submission_source: row.submission_source,
        status: row.status,
        payment_method: row.payment_method,
        created_at: row.created_at,
        reviewed_at: row.reviewed_at,
        amount_minor: row.status === "APPROVED"
          ? (row.payment_id && paymentAmounts.has(row.payment_id) ? paymentAmounts.get(row.payment_id)! : Number(row.amount_minor))
          : Number(row.amount_minor),
        note: row.note,
        rejection_reason: row.rejection_reason,
      }));
      projection.pending_jawwal_payments_count = Number(pendingJawwalCount);

      const version = await snapshotVersion(projection);
      if (knownVersion(input.knownVersion) === version) {
        return respond(200, { ok: true, unchanged: true, version });
      }
      return respond(200, { ok: true, data: projection, version });
    }

    if (action === "request-reset" || action === "email-reset") {
      const resolved = await resolveQr(input.token);
      if (!resolved) return respond(200, { ok: true, message: "If the account is eligible, the request has been recorded." });
      const limitAction = action === "email-reset" ? "EMAIL_RESET" : "RESET_REQUEST";
      if (!(await rateLimit(resolved.customer.id, limitAction, 3, 3600))) {
        return respond(200, { ok: true, message: "If the account is eligible, the request has been recorded." });
      }
      const { data: link, error } = await admin.from("customer_account_links")
        .select("customer_id,login_email,email_verified,account_status")
        .eq("customer_id", resolved.customer.id).maybeSingle();
      if (error || !link || link.account_status !== "ACTIVE") {
        return respond(200, { ok: true, message: "If the account is eligible, the request has been recorded." });
      }
      if (action === "email-reset") {
        if (!link.email_verified || String(link.login_email).endsWith(".invalid")) {
          return respond(200, { ok: true, message: "If a verified email is available, a reset link will be sent." });
        }
        const redirectTo = normalize(input.redirectTo, 512);
        let allowedRedirect: string | undefined;
        const configuredOrigins = (Deno.env.get("CUSTOMER_PORTAL_ORIGINS") || "")
          .split(",").map((value) => value.trim()).filter(Boolean);
        const allowedOrigins = new Set<string>();
        for (const configuredOrigin of configuredOrigins) {
          try {
            const parsedOrigin = new URL(configuredOrigin);
            if (parsedOrigin.origin === configuredOrigin && parsedOrigin.pathname === "/" &&
                parsedOrigin.search === "" && parsedOrigin.hash === "") {
              allowedOrigins.add(parsedOrigin.origin);
            }
          } catch { /* Invalid configured origins are ignored; recovery fails closed. */ }
        }
        try {
          const parsedRedirect = new URL(redirectTo);
          if (allowedOrigins.has(parsedRedirect.origin) && parsedRedirect.pathname === "/c/" + resolved.token &&
              parsedRedirect.search === "?customer_recovery=1" && parsedRedirect.hash === "") {
            allowedRedirect = parsedRedirect.toString();
          }
        } catch { allowedRedirect = undefined; }
        if (!allowedRedirect) return respond(503, { ok: false, error: "EMAIL_RECOVERY_UNAVAILABLE" });
        const { error: mailError } = await authClient.auth.resetPasswordForEmail(link.login_email, {
          ...(allowedRedirect ? { redirectTo: allowedRedirect } : {}),
        });
        if (mailError) {
          console.error("Customer email recovery could not be initiated");
          return respond(503, { ok: false, error: "EMAIL_RECOVERY_UNAVAILABLE" });
        }
        await admin.from("customer_account_sessions").update({ revoked_at: now.toISOString() }).eq("customer_id", link.customer_id);
        await admin.from("customer_account_events").insert({ customer_id: link.customer_id, event_type: "EMAIL_RESET_SENT" });
        return respond(200, { ok: true });
      }
      const whatsappAvailable = input.whatsappAvailable === true;
      if (whatsappAvailable) {
        const { data: customerContact, error: contactError } = await admin.from("customers")
          .select("phone").eq("id", link.customer_id).maybeSingle();
        const destinations = buildWhatsAppRecoveryDestinations(customerContact?.phone);
        const { data: whatsappConfig } = await admin.rpc("whatsapp_recovery_get_config");
        const whatsappRuntime = isWhatsAppRecoveryRuntimeConfig(whatsappConfig) ? whatsappConfig : null;
        const whatsappConfigured = whatsappRuntime !== null;
        if (!contactError && destinations.length === 2 && whatsappConfigured) {
          await admin.from("customer_account_reset_requests").update({ status: "EXPIRED" })
            .eq("customer_id", link.customer_id).in("status", ["PENDING", "PROCESSING"]).lt("expires_at", now.toISOString());
          const { data: autoRequest, error: autoRequestError } = await admin.from("customer_account_reset_requests")
            .insert({
              customer_id: link.customer_id, status: "PROCESSING",
              recovery_method: "WHATSAPP_AUTO", whatsapp_delivery_status: "PENDING",
            }).select("id").single();
          if (autoRequestError || !autoRequest) {
            if (autoRequestError?.code === "23505") return respond(200, { ok: true, manualReview: false });
            return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
          }

          const { error: attemptsError } = await admin.from("customer_account_whatsapp_deliveries").insert(
            destinations.map((destination) => ({
              request_id: autoRequest.id, customer_id: link.customer_id,
              destination_prefix: destination.prefix, delivery_status: "QUEUED",
            })),
          );
          if (attemptsError) {
            await admin.from("customer_account_reset_requests").update({
              status: "PENDING", recovery_method: "MANUAL", whatsapp_delivery_status: "FAILED",
            }).eq("id", autoRequest.id);
            await admin.from("customer_account_events").insert({
              customer_id: link.customer_id, event_type: "WHATSAPP_RESET_MANUAL_REVIEW",
              request_id: autoRequest.id, payload: { reason: "DELIVERY_AUDIT_SETUP_FAILED" },
            });
            return respond(200, { ok: true, manualReview: true });
          }

          const temporaryCode = makeTemporaryCode();
          const codeHash = await hashTemporaryCode(temporaryCode, serviceSecret);
          const expiresAt = new Date(now.getTime() + 15 * 60 * 1000).toISOString();
          const { data: accountLink, error: accountLinkError } = await admin.from("customer_account_links")
            .select("auth_user_id,must_change_password").eq("customer_id", link.customer_id)
            .eq("account_status", "ACTIVE").maybeSingle();
          if (accountLinkError || !accountLink?.auth_user_id) {
            await admin.from("customer_account_reset_requests").update({
              status: "PENDING", recovery_method: "MANUAL", whatsapp_delivery_status: "FAILED",
            }).eq("id", autoRequest.id);
            await admin.from("customer_account_events").insert({
              customer_id: link.customer_id, event_type: "WHATSAPP_RESET_MANUAL_REVIEW",
              request_id: autoRequest.id, payload: { reason: "ACCOUNT_LINK_UNAVAILABLE" },
            });
            return respond(200, { ok: true, manualReview: true });
          }

          const { error: revokeError } = await admin.from("customer_account_sessions")
            .update({ revoked_at: now.toISOString() }).eq("customer_id", link.customer_id).is("revoked_at", null);
          const internalPassword = makeInternalAuthPassword();
          const { error: passwordError } = revokeError
            ? { error: revokeError }
            : await admin.auth.admin.updateUserById(accountLink.auth_user_id, { password: internalPassword });
          const { error: codeError } = passwordError
            ? { error: passwordError }
            : await admin.from("customer_account_temporary_codes").upsert({
                customer_id: link.customer_id, code_hash: codeHash, status: "ACTIVE",
                processing_at: null, expires_at: expiresAt, created_at: now.toISOString(),
              }, { onConflict: "customer_id" });
          const { error: forceChangeError } = codeError
            ? { error: codeError }
            : await admin.from("customer_account_links").update({
                must_change_password: true, updated_at: now.toISOString(),
              }).eq("customer_id", link.customer_id).eq("account_status", "ACTIVE");
          if (passwordError || codeError || forceChangeError) {
            await admin.from("customer_account_temporary_codes").delete().eq("customer_id", link.customer_id);
            await admin.from("customer_account_reset_requests").update({
              status: "PENDING", recovery_method: "MANUAL", whatsapp_delivery_status: "FAILED",
            }).eq("id", autoRequest.id);
            await admin.from("customer_account_events").insert({
              customer_id: link.customer_id, event_type: "WHATSAPP_RESET_MANUAL_REVIEW",
              request_id: autoRequest.id, payload: { reason: "SECURE_CODE_SETUP_FAILED" },
            });
            return respond(200, { ok: true, manualReview: true });
          }

          const sendResult = await sendWhatsAppRecoveryOtp(customerContact?.phone, temporaryCode, whatsappRuntime ? {
            accessToken: String(whatsappRuntime.accessToken || ""),
            phoneNumberId: String(whatsappRuntime.phoneNumberId || ""),
            graphApiVersion: String(whatsappRuntime.graphApiVersion || ""),
            templateName: String(whatsappRuntime.templateName || ""),
            templateLanguage: String(whatsappRuntime.templateLanguage || ""),
          } : null);
          if (!sendResult.configured || !sendResult.attempts.some((attempt) => attempt.accepted)) {
            await admin.from("customer_account_temporary_codes").delete().eq("customer_id", link.customer_id);
            await admin.from("customer_account_reset_requests").update({
              status: "PENDING", recovery_method: "MANUAL", whatsapp_delivery_status: "FAILED",
            }).eq("id", autoRequest.id);
            await admin.from("customer_account_whatsapp_deliveries").update({
              delivery_status: "FAILED", failed_at: now.toISOString(), provider_error_code: "SEND_FAILED",
              updated_at: now.toISOString(),
            }).eq("request_id", autoRequest.id);
            await admin.from("customer_account_events").insert({
              customer_id: link.customer_id, event_type: "WHATSAPP_RESET_MANUAL_REVIEW",
              request_id: autoRequest.id, payload: { reason: "BOTH_DESTINATIONS_SEND_FAILED" },
            });
            return respond(200, { ok: true, manualReview: true });
          }

          for (const attempt of sendResult.attempts) {
            await admin.from("customer_account_whatsapp_deliveries").update({
              delivery_status: attempt.accepted ? "ACCEPTED" : "FAILED",
              provider_message_id: attempt.messageId ?? null,
              provider_error_code: attempt.errorCode ?? null,
              accepted_at: attempt.accepted ? now.toISOString() : null,
              failed_at: attempt.accepted ? null : now.toISOString(),
              updated_at: now.toISOString(),
            }).eq("request_id", autoRequest.id).eq("destination_prefix", attempt.prefix);
          }
          await admin.from("customer_account_reset_requests").update({
            whatsapp_delivery_status: "PARTIAL",
          }).eq("id", autoRequest.id).eq("status", "PROCESSING");
          await admin.from("customer_account_events").insert({
            customer_id: link.customer_id, event_type: "WHATSAPP_RESET_AUTO_REQUESTED",
            request_id: autoRequest.id,
            payload: {
              source: "SARAH_AUTOMATION",
              destinations: sendResult.attempts.map((attempt) => ({
                prefix: attempt.prefix, status: attempt.accepted ? "ACCEPTED" : "FAILED",
              })),
            },
          });
          return respond(200, { ok: true, whatsappPendingDelivery: true });
        }
        // Missing/invalid contact or unconfigured provider: safely fall back to the existing manual review path.
      }
      await admin.from("customer_account_reset_requests").update({ status: "EXPIRED" })
        .eq("customer_id", link.customer_id).in("status", ["PENDING", "PROCESSING"]).lt("expires_at", now.toISOString());
      const { data: created, error: createError } = await admin.from("customer_account_reset_requests")
        .insert({ customer_id: link.customer_id, status: "PENDING", recovery_method: "MANUAL" }).select("id").single();
      if (createError) {
        // One active request per customer. A duplicate click remains an idempotent success.
        if (createError.code === "23505") return respond(200, { ok: true });
        return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
      }
      await admin.from("customer_account_events").insert({
        customer_id: link.customer_id, event_type: "RESET_REQUESTED", request_id: created.id,
        payload: { source: "CUSTOMER_REQUEST", recovery_method: "MANUAL" },
      });
      return respond(200, { ok: true, ...(whatsappAvailable ? { manualReview: true } : {}) });
    }

    if (action === "admin-send-debt-reminders") {
      const administrator = await requireAdmin();
      if (!administrator) return respond(403, { ok: false, error: "FORBIDDEN" });
      const { data: sentCount, error: sendError } = await admin.rpc("dispatch_customer_debt_reminders", {
        p_reminder_key: "manual-" + crypto.randomUUID(),
        p_force: true,
      });
      if (sendError || typeof sentCount !== "number") {
        console.error("Manual debt reminder dispatch failed");
        return respond(503, { ok: false, error: "REMINDER_SEND_FAILED" });
      }
      return respond(200, { ok: true, sent_count: sentCount });
    }

    if (action === "admin-counts") {
      const administrator = await requireAdmin();
      if (!administrator) return respond(403, { ok: false, error: "FORBIDDEN" });
      const accountEventTypes = [
        "TEMP_PASSWORD_ISSUED", "PASSWORD_CHANGED",
        "EMAIL_RESET_SENT", "ACCOUNT_FROZEN", "ACCOUNT_REACTIVATED", "ACCOUNT_CANCELLED",
        "WHATSAPP_RESET_AUTO_REQUESTED", "WHATSAPP_RESET_DELIVERED", "WHATSAPP_RESET_MANUAL_REVIEW",
      ];
      const [requestsResult, eventsResult] = await Promise.all([
        admin.from("customer_account_reset_requests")
          .select("id", { count: "exact", head: true })
          .eq("status", "PENDING").gt("expires_at", now.toISOString()),
        admin.from("customer_account_events")
          .select("id", { count: "exact", head: true })
          .in("event_type", accountEventTypes).eq("is_read", false),
      ]);
      if (requestsResult.error || eventsResult.error) return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
      return respond(200, {
        ok: true,
        pending_reset_requests: requestsResult.count ?? 0,
        unread_account_events: eventsResult.count ?? 0,
      });
    }

    if (action === "admin-list") {
      const administrator = await requireAdmin();
      if (!administrator) return respond(403, { ok: false, error: "FORBIDDEN" });
      const timeoutAt = now.toISOString();
      const manualReviewExpiry = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();
      const { data: timedOutRequests, error: timeoutError } = await admin.from("customer_account_reset_requests")
        .update({
          status: "PENDING", recovery_method: "MANUAL", whatsapp_delivery_status: "FAILED",
          expires_at: manualReviewExpiry,
        })
        .eq("status", "PROCESSING").eq("recovery_method", "WHATSAPP_AUTO")
        .lte("expires_at", timeoutAt).select("id,customer_id");
      if (timeoutError) return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
      for (const timedOut of timedOutRequests ?? []) {
        await admin.from("customer_account_temporary_codes").delete().eq("customer_id", timedOut.customer_id);
        await admin.from("customer_account_whatsapp_deliveries").update({
          delivery_status: "FAILED", failed_at: timeoutAt, provider_error_code: "STATUS_TIMEOUT",
          updated_at: timeoutAt,
        }).eq("request_id", timedOut.id).in("delivery_status", ["QUEUED", "ACCEPTED", "SENT"]);
        await admin.from("customer_account_events").insert({
          customer_id: timedOut.customer_id, event_type: "WHATSAPP_RESET_MANUAL_REVIEW",
          request_id: timedOut.id, payload: { reason: "DELIVERY_STATUS_TIMEOUT" },
        });
      }
      await admin.from("customer_account_reset_requests").update({ status: "EXPIRED" })
        .in("status", ["PENDING", "PROCESSING"]).lt("expires_at", timeoutAt);
      const { data: requests, error: requestError } = await admin.from("customer_account_reset_requests")
        .select("id,customer_id,status,requested_at,expires_at,customers(name,phone)")
        .eq("status", "PENDING").gt("expires_at", now.toISOString()).order("requested_at", { ascending: true });
      const { data: events, error: eventError } = await admin.from("customer_account_events")
        .select("id,customer_id,event_type,request_id,is_read,created_at,payload,customers(name,phone)")
        .in("event_type", ["TEMP_PASSWORD_ISSUED", "PASSWORD_CHANGED", "EMAIL_RESET_SENT", "ACCOUNT_FROZEN", "ACCOUNT_REACTIVATED", "ACCOUNT_CANCELLED", "WHATSAPP_RESET_AUTO_REQUESTED", "WHATSAPP_RESET_DELIVERED", "WHATSAPP_RESET_MANUAL_REVIEW"])
        .order("created_at", { ascending: false }).limit(100);
      const { data: accounts, error: accountsError } = await admin.from("customer_account_links")
        .select("customer_id,account_status,auth_provider,must_change_password,created_at,customers(name,phone)")
        .order("created_at", { ascending: false }).limit(1000);
      const { data: walletActivationRows, error: walletRequestsError } = await admin.from("wallet_activation_requests")
        .select("id,customer_id,status,requested_at")
        .eq("status", "PENDING").order("requested_at", { ascending: true }).limit(100);
      if (requestError || eventError || accountsError || walletRequestsError) return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
      const walletCustomerIds = [...new Set((walletActivationRows ?? []).map((row: { customer_id: string }) => row.customer_id))];
      let walletCustomers: Array<{ id: string; name: string }> = [];
      if (walletCustomerIds.length) {
        const { data, error: walletCustomersError } = await admin.from("customers").select("id,name").in("id", walletCustomerIds);
        if (walletCustomersError) return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
        walletCustomers = data ?? [];
      }
      const walletCustomerNames = new Map(walletCustomers.map((row) => [row.id, row.name]));
      const walletActivationRequests = (walletActivationRows ?? []).map((row: { id: string; customer_id: string; status: string; requested_at: string }) => ({
        ...row, customers: { name: walletCustomerNames.get(row.customer_id) ?? "" },
      }));
      return respond(200, { ok: true, requests: requests ?? [], events: events ?? [], accounts: accounts ?? [], walletActivationRequests });
    }

    if (action === "admin-review-wallet-activation") {
      const administrator = await requireAdmin();
      if (!administrator?.adminId) return respond(403, { ok: false, error: "FORBIDDEN" });
      const requestId = normalize(input.requestId, 64);
      const decision = normalize(input.decision, 16);
      const rejectionReason = normalize(input.rejectionReason, 1000);
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId) ||
          !["APPROVE", "REJECT"].includes(decision) || (decision === "APPROVE" && rejectionReason)) {
        return respond(400, { ok: false, error: "INVALID_REQUEST" });
      }
      const { data, error } = await admin.rpc("wallet_review_activation_request", {
        p_request_id: requestId,
        p_decision: decision,
        p_rejection_reason: decision === "REJECT" ? rejectionReason || null : null,
        p_admin_id: administrator.adminId,
      });
      if (error) {
        console.error("Wallet activation review failed", error.code ?? "unknown");
        return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
      }
      if (!data || data.ok !== true) {
        return respond(409, { ok: false, error: typeof data?.error === "string" ? data.error : "REQUEST_NO_LONGER_PENDING" });
      }
      return respond(200, { ok: true, status: data.status });
    }

    if (action === "admin-reset") {
      const administrator = await requireAdmin();
      if (!administrator) return respond(403, { ok: false, error: "FORBIDDEN" });
      const requestId = normalize(input.requestId, 64);
      const temporaryCode = rawPassword(input.temporaryCode);
      if (!/^[0-9a-f-]{36}$/i.test(requestId) || !validTemporaryCode(temporaryCode)) {
        return respond(400, { ok: false, error: "INVALID_REQUEST" });
      }
      const { data: claimed, error: claimError } = await admin.from("customer_account_reset_requests")
        .update({ status: "PROCESSING" }).eq("id", requestId).eq("status", "PENDING")
        .gt("expires_at", now.toISOString()).select("id,customer_id").maybeSingle();
      if (claimError || !claimed) return respond(409, { ok: false, error: "REQUEST_NO_LONGER_PENDING" });
      const { data: link, error: linkError } = await admin.from("customer_account_links")
        .select("auth_user_id,must_change_password").eq("customer_id", claimed.customer_id).eq("account_status", "ACTIVE").maybeSingle();
      if (linkError || !link) {
        await admin.from("customer_account_reset_requests").update({ status: "REJECTED", processed_at: now.toISOString(), processed_by: administrator.adminId }).eq("id", requestId);
        return respond(409, { ok: false, error: "ACCOUNT_UNAVAILABLE" });
      }
      const { error: requireChangeError } = await admin.from("customer_account_links")
        .update({ must_change_password: true, updated_at: now.toISOString() })
        .eq("customer_id", claimed.customer_id);
      if (requireChangeError) {
        await admin.from("customer_account_reset_requests").update({ status: "PENDING" })
          .eq("id", requestId).eq("status", "PROCESSING");
        return respond(503, { ok: false, error: "PASSWORD_RESET_FAILED" });
      }
      const { error: revokeError } = await admin.from("customer_account_sessions")
        .update({ revoked_at: now.toISOString() }).eq("customer_id", claimed.customer_id).is("revoked_at", null);
      if (revokeError) {
        await admin.from("customer_account_links").update({ must_change_password: link.must_change_password, updated_at: now.toISOString() })
          .eq("customer_id", claimed.customer_id);
        await admin.from("customer_account_reset_requests").update({ status: "PENDING" })
          .eq("id", requestId).eq("status", "PROCESSING");
        return respond(503, { ok: false, error: "PASSWORD_RESET_FAILED" });
      }
      const codeHash = await hashTemporaryCode(temporaryCode, serviceSecret);
      const expiresAt = new Date(now.getTime() + 15 * 60 * 1000).toISOString();
      const { error: codeError } = await admin.from("customer_account_temporary_codes").upsert({
        customer_id: claimed.customer_id, code_hash: codeHash, status: "ACTIVE", processing_at: null,
        expires_at: expiresAt, created_at: now.toISOString(),
      }, { onConflict: "customer_id" });
      if (codeError) {
        await admin.from("customer_account_links").update({ must_change_password: link.must_change_password, updated_at: now.toISOString() })
          .eq("customer_id", claimed.customer_id);
        await admin.from("customer_account_reset_requests").update({ status: "PENDING" })
          .eq("id", requestId).eq("status", "PROCESSING");
        return respond(503, { ok: false, error: "PASSWORD_RESET_FAILED" });
      }
      const { error: finishError } = await admin.from("customer_account_reset_requests").update({
        status: "APPROVED", processed_at: now.toISOString(), processed_by: administrator.adminId,
      }).eq("id", requestId).eq("status", "PROCESSING");
      if (finishError) {
        await admin.from("customer_account_temporary_codes").delete().eq("customer_id", claimed.customer_id);
        await admin.from("customer_account_links").update({ must_change_password: link.must_change_password, updated_at: now.toISOString() })
          .eq("customer_id", claimed.customer_id);
        await admin.from("customer_account_reset_requests").update({ status: "PENDING" })
          .eq("id", requestId).eq("status", "PROCESSING");
        return respond(503, { ok: false, error: "PASSWORD_RESET_FAILED" });
      }
      const internalPassword = makeInternalAuthPassword();
      const { error: passwordError } = await admin.auth.admin.updateUserById(link.auth_user_id, { password: internalPassword });
      if (passwordError) {
        await admin.from("customer_account_temporary_codes").delete().eq("customer_id", claimed.customer_id);
        await admin.from("customer_account_links").update({ must_change_password: link.must_change_password, updated_at: now.toISOString() })
          .eq("customer_id", claimed.customer_id);
        await admin.from("customer_account_reset_requests").update({ status: "PENDING", processed_at: null, processed_by: null })
          .eq("id", requestId).eq("status", "APPROVED");
        return respond(503, { ok: false, error: "PASSWORD_RESET_FAILED" });
      }
      await admin.from("customer_account_events").insert({
        customer_id: claimed.customer_id, event_type: "TEMP_PASSWORD_ISSUED", request_id: requestId,
      });
      return respond(200, { ok: true });
    }

    if (action === "admin-set-password") {
      const administrator = await requireAdmin();
      if (!administrator?.adminId) return respond(403, { ok: false, error: "FORBIDDEN" });
      const customerId = normalize(input.customerId, 64);
      const password = rawPassword(input.password);
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(customerId) ||
          !strongPassword(password)) {
        return respond(400, { ok: false, error: "INVALID_REQUEST" });
      }
      const { data: link, error: linkError } = await admin.from("customer_account_links")
        .select("auth_user_id,account_status").eq("customer_id", customerId).maybeSingle();
      if (linkError || !link || link.account_status !== "ACTIVE" || !link.auth_user_id) {
        return respond(409, { ok: false, error: "ACCOUNT_UNAVAILABLE" });
      }
      // Revoke existing customer sessions before changing credentials.
      const { error: revokeError } = await admin.from("customer_account_sessions")
        .update({ revoked_at: now.toISOString() }).eq("customer_id", customerId).is("revoked_at", null);
      if (revokeError) return respond(503, { ok: false, error: "PASSWORD_RESET_FAILED" });
      const { error: passwordError } = await admin.auth.admin.updateUserById(link.auth_user_id, { password });
      if (passwordError) {
        console.error("Administrator direct customer password reset failed");
        return respond(503, { ok: false, error: "PASSWORD_RESET_FAILED" });
      }
      const { error: flagError } = await admin.from("customer_account_links")
        .update({ must_change_password: false, updated_at: now.toISOString() })
        .eq("customer_id", customerId).eq("account_status", "ACTIVE");
      if (flagError) {
        console.error("Direct password was changed but account flag reconciliation is pending");
        return respond(503, { ok: false, error: "PASSWORD_CHANGED_ACCOUNT_UPDATE_PENDING" });
      }
      const { error: eventError } = await admin.from("customer_account_events").insert({
        customer_id: customerId,
        event_type: "PASSWORD_CHANGED",
        payload: { source: "ADMIN_DIRECT_RESET", admin_id: administrator.adminId },
      });
      if (eventError) {
        console.error("Direct password reset audit event could not be recorded");
        return respond(503, { ok: false, error: "PASSWORD_CHANGED_AUDIT_PENDING" });
      }
      return respond(200, { ok: true });
    }

    if (action === "admin-set-status") {
      const administrator = await requireAdmin();
      if (!administrator) return respond(403, { ok: false, error: "FORBIDDEN" });
      const customerId = normalize(input.customerId, 64);
      const nextStatus = normalize(input.status, 16);
      if (!/^[0-9a-f-]{36}$/i.test(customerId) || !["ACTIVE", "FROZEN", "CANCELLED"].includes(nextStatus)) {
        return respond(400, { ok: false, error: "INVALID_REQUEST" });
      }
      const { data: account, error: accountError } = await admin.from("customer_account_links")
        .select("customer_id,account_status").eq("customer_id", customerId).maybeSingle();
      if (accountError || !account) return genericFailure();
      const { error: updateError } = await admin.from("customer_account_links")
        .update({ account_status: nextStatus, updated_at: now.toISOString() }).eq("customer_id", customerId);
      if (updateError) return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
      if (nextStatus !== "ACTIVE") {
        const { error: revokeError } = await admin.from("customer_account_sessions")
          .update({ revoked_at: now.toISOString() }).eq("customer_id", customerId).is("revoked_at", null);
        if (revokeError) {
          // The frozen account status itself blocks every subsequent server-side read.
          console.error("Customer session revocation needs reconciliation");
          return respond(503, { ok: false, error: "STATUS_APPLIED_SESSION_REVOCATION_PENDING" });
        }
      }
      const eventType = nextStatus === "FROZEN" ? "ACCOUNT_FROZEN" : nextStatus === "CANCELLED" ? "ACCOUNT_CANCELLED" : "ACCOUNT_REACTIVATED";
      const { error: eventError } = await admin.from("customer_account_events").insert({
        customer_id: customerId, event_type: eventType,
        payload: { previous_status: account.account_status, next_status: nextStatus },
      });
      if (eventError) return respond(503, { ok: false, error: "STATUS_APPLIED_AUDIT_PENDING" });
      return respond(200, { ok: true, account_status: nextStatus });
    }

    if (action === "admin-mark-event-read") {
      const administrator = await requireAdmin();
      if (!administrator) return respond(403, { ok: false, error: "FORBIDDEN" });
      const eventId = normalize(input.eventId, 64);
      if (!/^[0-9a-f-]{36}$/i.test(eventId)) return respond(400, { ok: false, error: "INVALID_REQUEST" });
      const { error } = await admin.from("customer_account_events").update({
        is_read: true, read_at: now.toISOString(), read_by: administrator.adminId,
      }).eq("id", eventId);
      return error ? respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" }) : respond(200, { ok: true });
    }

    return respond(400, { ok: false, error: "UNKNOWN_ACTION" });
  } catch (error) {
    console.error("Customer account operation failed", action, error instanceof Error ? error.name : "unknown");
    return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
  }
});
