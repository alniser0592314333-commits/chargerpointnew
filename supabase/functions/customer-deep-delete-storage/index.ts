const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

const decodeObjectPath = (value: string) =>
  value.split("/").map((segment) => {
    try { return decodeURIComponent(segment); } catch { return segment; }
  }).join("/");

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);

  const supabaseUrl = Deno.env.get("SUPABASE_URL")?.replace(/\/+$/, "");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") || Deno.env.get("SUPABASE_PUBLISHABLE_KEY");
  const serviceRoleKey = Deno.env.get("auth_supabase_secret_key") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const authorization = req.headers.get("Authorization");

  if (!supabaseUrl || !anonKey || !serviceRoleKey || !authorization?.startsWith("Bearer ")) {
    return json({ error: "AUTH_CONFIGURATION_REQUIRED" }, 401);
  }

  try {
    // Verify the caller's JWT with Supabase Auth; never trust a user ID in the body.
    const userResponse = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: { apikey: anonKey, Authorization: authorization },
    });
    if (!userResponse.ok) return json({ error: "AUTHENTICATION_REQUIRED" }, 401);
    const user = await userResponse.json();
    if (typeof user?.id !== "string") return json({ error: "AUTHENTICATION_REQUIRED" }, 401);

    const adminResponse = await fetch(
      `${supabaseUrl}/rest/v1/admins?auth_user_id=eq.${encodeURIComponent(user.id)}&select=role,is_active,disabled_at&limit=1`,
      { headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}` } },
    );
    if (!adminResponse.ok) return json({ error: "ADMIN_VERIFICATION_FAILED" }, 403);
    const admins = await adminResponse.json();
    const admin = Array.isArray(admins) ? admins[0] : null;
    const role = String(admin?.role || "").trim().toUpperCase().replace(/\s+/g, "_");
    if (!admin || role !== "SUPER_ADMIN" || admin.is_active !== true || admin.disabled_at) {
      return json({ error: "SUPER_ADMIN_ONLY" }, 403);
    }

    // This queue intentionally contains no customer ID or customer profile fields.
    const queueResponse = await fetch(
      `${supabaseUrl}/rest/v1/customer_deep_delete_storage_queue?select=id,bucket_id,object_path,attempts&order=queued_at.asc&limit=100`,
      { headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}` } },
    );
    if (!queueResponse.ok) return json({ error: "STORAGE_QUEUE_READ_FAILED" }, 502);
    const queue = await queueResponse.json();
    let deleted = 0;
    let failed = 0;

    for (const item of Array.isArray(queue) ? queue : []) {
      const bucket = String(item.bucket_id || "");
      const objectPath = decodeObjectPath(String(item.object_path || ""));
      if (!bucket || !objectPath) {
        failed += 1;
        continue;
      }

      const encodedPath = objectPath.split("/").map(encodeURIComponent).join("/");
      const removeResponse = await fetch(
        `${supabaseUrl}/storage/v1/object/${encodeURIComponent(bucket)}/${encodedPath}`,
        { method: "DELETE", headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}` } },
      );

      if (removeResponse.ok || removeResponse.status === 404) {
        const queueDelete = await fetch(
          `${supabaseUrl}/rest/v1/customer_deep_delete_storage_queue?id=eq.${encodeURIComponent(String(item.id))}`,
          { method: "DELETE", headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}` } },
        );
        if (queueDelete.ok) deleted += 1;
        else failed += 1;
      } else {
        failed += 1;
        await fetch(
          `${supabaseUrl}/rest/v1/customer_deep_delete_storage_queue?id=eq.${encodeURIComponent(String(item.id))}`,
          {
            method: "PATCH",
            headers: {
              apikey: serviceRoleKey,
              Authorization: `Bearer ${serviceRoleKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ attempts: Number(item.attempts || 0) + 1, last_error: `STORAGE_DELETE_HTTP_${removeResponse.status}` }),
          },
        );
      }
    }

    const remainingResponse = await fetch(
      `${supabaseUrl}/rest/v1/customer_deep_delete_storage_queue?select=id&limit=1000`,
      { headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}` } },
    );
    const remainingRows = remainingResponse.ok ? await remainingResponse.json() : null;
    return json({
      success: failed === 0,
      deleted,
      failed,
      pending: Array.isArray(remainingRows) ? remainingRows.length : null,
    }, failed === 0 ? 200 : 207);
  } catch {
    // Do not return storage paths, object names, or customer-related details.
    return json({ error: "STORAGE_CLEANUP_FAILED" }, 500);
  }
});
