import { createClient } from "npm:@supabase/supabase-js@2";
import { isWhatsAppRecoveryRuntimeConfig } from "../_shared/whatsappConfig.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-hub-signature-256",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

const json = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

async function verifySignature(rawBody: string, signature: string, appSecret: string) {
  if (!signature.startsWith("sha256=")) return false;
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(appSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody)));
  const expected = "sha256=" + hex(digest);
  if (expected.length !== signature.length) return false;
  let mismatch = 0;
  for (let i = 0; i < expected.length; i++) mismatch |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return mismatch === 0;
}

Deno.serve(async (request: Request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  const url = Deno.env.get("SUPABASE_URL") || "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || Deno.env.get("auth_supabase_secret_key") || "";
  if (!url || !serviceKey) return json(503, { ok: false });
  const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: savedConfig, error: configError } = await db.rpc("whatsapp_recovery_get_config");
  const partialConfig = savedConfig && typeof savedConfig === "object" && !Array.isArray(savedConfig)
    ? savedConfig as Record<string, unknown> : null;
  if (configError || !partialConfig) return json(503, { ok: false });
  const verifyToken = typeof partialConfig.webhookVerifyToken === "string" ? partialConfig.webhookVerifyToken : "";
  if (request.method === "GET") {
    const url = new URL(request.url);
    const mode = url.searchParams.get("hub.mode");
    const token = url.searchParams.get("hub.verify_token");
    const challenge = url.searchParams.get("hub.challenge");
    if (mode === "subscribe" && verifyToken && token === verifyToken && challenge) {
      return new Response(challenge, { status: 200, headers: { ...corsHeaders, "Content-Type": "text/plain" } });
    }
    return new Response("Forbidden", { status: 403, headers: corsHeaders });
  }

  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: corsHeaders });
  const config = isWhatsAppRecoveryRuntimeConfig(partialConfig) ? partialConfig : null;
  if (!config) return json(503, { ok: false });
  const appSecret = config.appSecret;
  const signature = request.headers.get("x-hub-signature-256") || "";
  if (!appSecret || !(await verifySignature(await request.clone().text(), signature, appSecret))) {
    return new Response("Unauthorized", { status: 401, headers: corsHeaders });
  }

  const body = await request.json().catch(() => null);
  if (!body || !Array.isArray(body.entry)) return json(400, { ok: false });

  const statusRows: Array<{ id: string; status: string; errors?: Array<{ code?: number | string }> }> = [];
  for (const entry of body.entry) {
    for (const change of entry?.changes ?? []) {
      const expectedPhoneNumberId = config.phoneNumberId;
      if (expectedPhoneNumberId && change?.value?.metadata?.phone_number_id !== expectedPhoneNumberId) continue;
      for (const status of change?.value?.statuses ?? []) {
        if (typeof status?.id === "string" && ["sent", "delivered", "read", "failed"].includes(status.status)) {
          statusRows.push(status);
        }
      }
    }
  }

  for (const item of statusRows) {
    const nextStatus = item.status.toUpperCase();
    const { data: delivery, error: lookupError } = await db.from("customer_account_whatsapp_deliveries")
      .select("id,request_id,customer_id,destination_prefix,delivery_status")
      .eq("provider_message_id", item.id).maybeSingle();
    if (lookupError || !delivery) continue;

    const current = delivery.delivery_status;
    const rank: Record<string, number> = { QUEUED: 0, ACCEPTED: 1, SENT: 2, DELIVERED: 3, READ: 4, FAILED: 5 };
    const alreadyDelivered = current === "DELIVERED" || current === "READ";
    if (current === "FAILED" || (!alreadyDelivered && nextStatus !== "FAILED" &&
        (rank[current] ?? 0) >= (rank[nextStatus] ?? 0))) continue;

    const timestamp = new Date().toISOString();
    const providerError = Array.isArray(item.errors) && item.errors[0]?.code != null
      ? String(item.errors[0].code).slice(0, 64) : null;
    if (!alreadyDelivered) {
      const patch: Record<string, unknown> = { delivery_status: nextStatus, updated_at: timestamp };
      if (nextStatus === "DELIVERED" || nextStatus === "READ") patch.delivered_at = timestamp;
      if (nextStatus === "FAILED") {
        patch.failed_at = timestamp;
        patch.provider_error_code = providerError;
      }
      const { data: changed, error: updateError } = await db.from("customer_account_whatsapp_deliveries")
        .update(patch).eq("id", delivery.id).eq("delivery_status", current).select("id").maybeSingle();
      if (updateError || !changed) continue;
    }

    const { data: attempts } = await db.from("customer_account_whatsapp_deliveries")
      .select("delivery_status").eq("request_id", delivery.request_id);
    const states = (attempts ?? []).map((row: { delivery_status: string }) => row.delivery_status);
    const anyDelivered = states.some((state: string) => state === "DELIVERED" || state === "READ");
    const bothFailed = states.length === 2 && states.every((state: string) => state === "FAILED");
    const aggregateStatus = anyDelivered ? (states.some((state: string) => state === "READ") ? "READ" : "DELIVERED")
      : bothFailed ? "MANUAL_REVIEW" : states.some((state: string) => state === "SENT") ? "SENT"
      : states.some((state: string) => state === "ACCEPTED") ? "ACCEPTED" : "PENDING";
    const { error: inboxMessageError } = await db.from("customer_whatsapp_messages")
      .update({ delivery_status: aggregateStatus, updated_at: timestamp })
      .eq("reset_request_id", delivery.request_id).eq("message_type", "RECOVERY_CODE");
    if (inboxMessageError) return json(503, { ok: false });
    const { error: conversationTouchError } = await db.from("customer_whatsapp_conversations")
      .update({ last_message_at: timestamp, updated_at: timestamp })
      .eq("customer_id", delivery.customer_id).eq("channel", "WHATSAPP").eq("purpose", "ACCOUNT_RECOVERY");
    if (conversationTouchError) return json(503, { ok: false });

    if (anyDelivered) {
      const { data: requestChanged } = await db.from("customer_account_reset_requests").update({
        status: "APPROVED", whatsapp_delivery_status: "DELIVERED", processed_at: timestamp,
      }).eq("id", delivery.request_id).eq("status", "PROCESSING")
        .eq("recovery_method", "WHATSAPP_AUTO").select("id").maybeSingle();
      const { data: approvedRequest } = await db.from("customer_account_reset_requests")
        .select("status,recovery_method").eq("id", delivery.request_id).maybeSingle();
      if (approvedRequest?.status === "APPROVED" && approvedRequest.recovery_method === "WHATSAPP_AUTO") {
        // Delivery is now confirmed: only at this point require a password change and revoke old sessions.
        const { error: linkUpdateError } = await db.from("customer_account_links").update({
          must_change_password: true, updated_at: timestamp,
        }).eq("customer_id", delivery.customer_id).eq("account_status", "ACTIVE");
        const { error: revokeError } = await db.from("customer_account_sessions")
          .update({ revoked_at: timestamp }).eq("customer_id", delivery.customer_id).is("revoked_at", null);
        if (linkUpdateError || revokeError) {
          // Return a retryable failure so Meta retries; duplicate delivered webhooks re-run this idempotent block.
          return json(503, { ok: false });
        }
      }
      if (nextStatus === "DELIVERED" || nextStatus === "READ") {
        const { data: existingDeliveryEvent } = await db.from("customer_account_events")
          .select("id").eq("request_id", delivery.request_id)
          .eq("event_type", "WHATSAPP_RESET_DELIVERED").limit(1).maybeSingle();
        if (!existingDeliveryEvent) {
          const { error: eventError } = await db.from("customer_account_events").insert({
            customer_id: delivery.customer_id,
            event_type: "WHATSAPP_RESET_DELIVERED",
            request_id: delivery.request_id,
            payload: { destination_prefix: delivery.destination_prefix, delivery_status: "DELIVERED" },
          });
          if (eventError) return json(503, { ok: false });
        }
      }
    } else if (bothFailed) {
      const { data: requestChanged } = await db.from("customer_account_reset_requests").update({
        status: "PENDING", recovery_method: "MANUAL", whatsapp_delivery_status: "FAILED",
      }).eq("id", delivery.request_id).eq("status", "PROCESSING")
        .eq("recovery_method", "WHATSAPP_AUTO").select("id").maybeSingle();
      if (requestChanged) {
        await db.from("customer_account_temporary_codes").delete().eq("customer_id", delivery.customer_id);
        await db.from("customer_account_events").insert({
          customer_id: delivery.customer_id,
          event_type: "WHATSAPP_RESET_MANUAL_REVIEW",
          request_id: delivery.request_id,
          payload: { reason: "BOTH_DESTINATIONS_FAILED", statuses: states },
        });
      }
    } else {
      await db.from("customer_account_reset_requests").update({
        whatsapp_delivery_status: "PARTIAL",
      }).eq("id", delivery.request_id).eq("status", "PROCESSING");
    }
  }

  return json(200, { ok: true });
});
