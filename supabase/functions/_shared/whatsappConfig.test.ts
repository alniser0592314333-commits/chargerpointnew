import { isWhatsAppRecoveryRuntimeConfig } from "./whatsappConfig.ts";

const validConfig = {
  accessToken: "test_access_token_value_0123456789",
  phoneNumberId: "123456789012345",
  graphApiVersion: "v27.0",
  templateName: "chargerpoint_recovery",
  templateLanguage: "ar",
  webhookVerifyToken: "test_verify_token_123456",
  appSecret: "0123456789abcdef0123456789abcdef",
};

Deno.test("accepts a complete valid WhatsApp Cloud API configuration", () => {
  if (!isWhatsAppRecoveryRuntimeConfig(validConfig)) throw new Error("Expected valid config to pass");
});

Deno.test("rejects malformed sender ID and Graph API version", () => {
  if (isWhatsAppRecoveryRuntimeConfig({ ...validConfig, phoneNumberId: "not-a-number" })) throw new Error("Invalid sender ID passed");
  if (isWhatsAppRecoveryRuntimeConfig({ ...validConfig, graphApiVersion: "v27x0" })) throw new Error("Invalid API version passed");
});

Deno.test("rejects missing and undersized secrets", () => {
  if (isWhatsAppRecoveryRuntimeConfig({ ...validConfig, appSecret: "" })) throw new Error("Missing App Secret passed");
  if (isWhatsAppRecoveryRuntimeConfig({ ...validConfig, webhookVerifyToken: "short" })) throw new Error("Short webhook token passed");
  if (isWhatsAppRecoveryRuntimeConfig({ ...validConfig, accessToken: "short" })) throw new Error("Short access token passed");
});

Deno.test("rejects arrays and null", () => {
  if (isWhatsAppRecoveryRuntimeConfig(null)) throw new Error("Null passed");
  if (isWhatsAppRecoveryRuntimeConfig([])) throw new Error("Array passed");
});
