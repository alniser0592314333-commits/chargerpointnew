import { buildWhatsAppRecoveryDestinations } from './whatsappPhone.ts';

export type WhatsAppSendAttempt = {
  prefix: '+970' | '+972';
  accepted: boolean;
  messageId?: string;
  errorCode?: string;
};

type WhatsAppConfig = {
  accessToken: string;
  phoneNumberId: string;
  graphApiVersion: string;
  templateName: string;
  templateLanguage: string;
};

function getConfig(): WhatsAppConfig | null {
  const accessToken = Deno.env.get('WHATSAPP_ACCESS_TOKEN') || '';
  const phoneNumberId = Deno.env.get('WHATSAPP_PHONE_NUMBER_ID') || '';
  const graphApiVersion = Deno.env.get('WHATSAPP_GRAPH_API_VERSION') || '';
  const templateName = Deno.env.get('WHATSAPP_OTP_TEMPLATE_NAME') || '';
  const templateLanguage = Deno.env.get('WHATSAPP_OTP_TEMPLATE_LANGUAGE') || '';
  if (![accessToken, phoneNumberId, graphApiVersion, templateName, templateLanguage].every(Boolean)) return null;
  if (!/^v[0-9]+\\.[0-9]+$/.test(graphApiVersion)) return null;
  if (!/^[a-z0-9_]{1,128}$/.test(templateName)) return null;
  if (!/^[a-z]{2}(?:_[A-Z]{2})?$/.test(templateLanguage)) return null;
  return { accessToken, phoneNumberId, graphApiVersion, templateName, templateLanguage };
}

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
          to: destination.phone.replace(/^\\+/, ''),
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
  const config = getConfig();
  const destinations = buildWhatsAppRecoveryDestinations(rawPhone);
  if (!config || destinations.length !== 2) return { configured: false, attempts: [] };
  const attempts = await Promise.all(destinations.map((destination) => sendOne(config, destination, code)));
  return { configured: true, attempts };
}
