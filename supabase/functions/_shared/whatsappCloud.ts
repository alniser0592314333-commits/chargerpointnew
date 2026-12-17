import { buildWhatsAppRecoveryDestinations } from './whatsappPhone.ts';

export type WhatsAppSendAttempt = {
  prefix: '+970' | '+972';
  accepted: boolean;
  messageId?: string;
  errorCode?: string;
};

export type WhatsAppRuntimeConfig = {
  accessToken: string;
  phoneNumberId: string;
  graphApiVersion: string;
  templateName: string;
  templateLanguage: string;
};

async function sendOne(
  config: WhatsAppConfig,
  destination: { prefix: '+970' | '+972'; phone: string },
  code: string,
): Promise<WhatsAppSendAttempt> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(
      `https://graph.facebook.com/${config.graphApiVersion}/${config.phoneNumberId}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: destination.phone.replace(/^\+/, ''),
          type: 'template',
          template: {
            name: config.templateName,
            language: { code: config.templateLanguage },
            components: [
              {
                type: 'body',
                parameters: [{ type: 'text', text: code }],
              },
              {
                type: 'button',
                sub_type: 'url',
                index: '0',
                parameters: [{ type: 'text', text: code }],
              },
            ],
          },
        }),
        signal: controller.signal,
      },
    );
    const payload = await response.json().catch(() => null);
    const messageId = typeof payload?.messages?.[0]?.id === 'string' ? payload.messages[0].id : '';
    if (!response.ok || !messageId) {
      const providerCode = payload?.error?.code;
      return {
        prefix: destination.prefix,
        accepted: false,
        ...(Number.isFinite(Number(providerCode)) ? { errorCode: String(providerCode) } : {}),
      };
    }
    return { prefix: destination.prefix, accepted: true, messageId };
  } catch {
    return { prefix: destination.prefix, accepted: false, errorCode: 'NETWORK_OR_TIMEOUT' };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Sends one identical OTP to both country-code variants concurrently.
 * An accepted API response is NOT delivery confirmation; webhook reconciliation
 * must later confirm at least one delivered destination.
 */
export async function sendWhatsAppRecoveryOtp(rawPhone: unknown, code: string): Promise<{
  configured: boolean;
  attempts: WhatsAppSendAttempt[];
}> {
  if (!/^[a-z0-9]{6}$/.test(code) || !/[a-z]/.test(code) || !/[0-9]/.test(code)) {
    return { configured: false, attempts: [] };
  }
  const destinations = buildWhatsAppRecoveryDestinations(rawPhone);
  if (!config || !config.accessToken || !config.phoneNumberId ||
      !/^v[0-9]+\\.[0-9]+$/.test(config.graphApiVersion) ||
      !/^[a-z0-9_]{1,128}$/.test(config.templateName) ||
      !/^[a-z]{2}(?:_[A-Z]{2})?$/.test(config.templateLanguage) ||
      destinations.length !== 2) return { configured: false, attempts: [] };
  const attempts = await Promise.all(destinations.map((destination) => sendOne(config, destination, code)));
  return { configured: true, attempts };
}
