export type WhatsAppRecoveryRuntimeConfig = {
  accessToken: string;
  phoneNumberId: string;
  graphApiVersion: string;
  templateName: string;
  templateLanguage: string;
  webhookVerifyToken: string;
  appSecret: string;
};

/** One canonical validator shared by the customer sender and Meta webhook. */
export function isWhatsAppRecoveryRuntimeConfig(value: unknown): value is WhatsAppRecoveryRuntimeConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const config = value as Record<string, unknown>;
  return typeof config.accessToken === "string" && config.accessToken.length >= 20 && config.accessToken.length <= 4096 &&
    typeof config.phoneNumberId === "string" && /^\d{8,32}$/.test(config.phoneNumberId) &&
    typeof config.graphApiVersion === "string" && /^v\d+\.\d+$/.test(config.graphApiVersion) &&
    typeof config.templateName === "string" && /^[a-z0-9_]{1,128}$/.test(config.templateName) &&
    typeof config.templateLanguage === "string" && /^[a-z]{2}(?:_[A-Z]{2})?$/.test(config.templateLanguage) &&
    typeof config.webhookVerifyToken === "string" && config.webhookVerifyToken.length >= 8 && config.webhookVerifyToken.length <= 256 &&
    typeof config.appSecret === "string" && config.appSecret.length >= 32 && config.appSecret.length <= 512;
}
