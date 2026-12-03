export type SarahVoiceDiagnostic = {
  code: string;
  category: "permission" | "network" | "provider" | "session" | "device" | "unknown";
  detail: string;
  closeCode?: number;
  timestamp: string;
};

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? value as Record<string, unknown> : {};

const readString = (value: unknown): string =>
  typeof value === "string" ? value : "";

const redact = (value: string): string => value
  .replace(/Bearer\s+[^\s,;]+/gi, "Bearer [REDACTED]")
  .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED_KEY]")
  .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}/g, "[REDACTED_TOKEN]")
  .replace(/(token|key|authorization|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]")
  .replace(/[\r\n\t]+/g, " ")
  .slice(0, 240);

export const diagnoseSarahVoiceError = (error: unknown): SarahVoiceDiagnostic => {
  const root = asRecord(error);
  const nested = asRecord(root.error);
  const closeCodeValue = Number(root.code ?? nested.code);
  const closeCode = Number.isInteger(closeCodeValue) && closeCodeValue > 0 ? closeCodeValue : undefined;
  const raw = [
    readString(root.message),
    readString(root.code),
    Number.isFinite(Number(root.status)) ? `HTTP ${Number(root.status)}` : "",
    readString(nested.message),
    readString(root.reason),
    readString(root.statusText),
    readString(root.type),
    readString(nested.status),
  ].filter(Boolean).join(" | ");
  const name = readString(root.name);
  const text = [name, raw].filter(Boolean).join(" | ") || "VOICE_CONNECTION_FAILED";
  const upper = text.toUpperCase();
  let code = "VOICE_CONNECTION_FAILED";
  let category: SarahVoiceDiagnostic["category"] = "unknown";
  if (/NOTALLOWEDERROR|SECURITYERROR|MICROPHONE.*DENIED|AUDIO_CAPTURE.*DENIED/.test(upper)) {
    code = "MICROPHONE_PERMISSION_DENIED"; category = "permission";
  } else if (closeCode === 1006) {
    code = "VOICE_WEBSOCKET_HANDSHAKE_FAILED"; category = "network";
  } else if (/NETWORK|FAILED TO FETCH|ERR_INTERNET|ERR_CONNECTION|WEBSOCKET.*CLOSED|ABNORMAL CLOSURE/.test(upper)) {
    code = "VOICE_NETWORK_DISCONNECTED"; category = "network";
  } else if (/AUTH_SESSION|ACCOUNT_CHANGED|SESSION_EXPIRED|401|403|UNAUTHENTICATED|PERMISSION_DENIED|TOKEN.*(EXPIRED|INVALID)|AUTHENTICATION/.test(upper) || closeCode === 1008) {
    code = "VOICE_SESSION_REJECTED"; category = "session";
  } else if (/429|RESOURCE_EXHAUSTED|QUOTA|RATE.?LIMIT/.test(upper)) {
    code = "VOICE_PROVIDER_RATE_LIMITED"; category = "provider";
  } else if (/UNAVAILABLE|INTERNAL|500|502|503|504|SERVER_ERROR/.test(upper) || closeCode === 1011) {
    code = "VOICE_PROVIDER_UNAVAILABLE"; category = "provider";
  } else if (/AUDIO_CONTEXT|VOICE_CONTEXT|DEVICE_UNSUPPORTED|MEDIA_DEVICE|NOTFOUNDERROR|OVERCONSTRAINEDERROR/.test(upper)) {
    code = "VOICE_AUDIO_DEVICE_UNAVAILABLE"; category = "device";
  }
  return { code, category, detail: redact(text), closeCode, timestamp: new Date().toISOString() };
};

export const sarahVoiceErrorMessage = (diagnostic: SarahVoiceDiagnostic, english = false): string => {
  const messages: Record<string, [string, string]> = {
    MICROPHONE_PERMISSION_DENIED: ["إذن المايك مرفوض. فعّل إذن الميكروفون لسارة من إعدادات التطبيق.", "Microphone permission was denied. Enable it in the app settings."],
    VOICE_NETWORK_DISCONNECTED: ["انقطع اتصال الصوت بالشبكة. يمكنك إعادة الاتصال دون فقدان المحادثة.", "The voice network connection was interrupted. Reconnect without losing the conversation."],
    VOICE_WEBSOCKET_HANDSHAKE_FAILED: ["تعذر فتح قناة WebSocket مع Gemini. هذا لا يعني بالضرورة انقطاع الإنترنت؛ قد تكون الشبكة أو WebView تمنع اتصال WebSocket.", "The Gemini WebSocket handshake failed. This does not necessarily mean the internet is down; the network or WebView may be blocking WebSockets."],
    VOICE_PROVIDER_RATE_LIMITED: ["مزود الصوت وصل إلى حد الطلبات مؤقتاً. انتظر قليلاً ثم أعد الاتصال.", "The voice provider is temporarily rate-limited. Wait briefly, then reconnect."],
    VOICE_SESSION_REJECTED: ["رفض مزود الصوت جلسة الاتصال أو انتهت صلاحية رمزها. أعد فتح الاتصال للحصول على رمز جديد.", "The voice session was rejected or its token expired. Reconnect to obtain a fresh token."],
    VOICE_PROVIDER_UNAVAILABLE: ["خدمة الصوت لدى المزود غير متاحة مؤقتاً. المحادثة النصية ما زالت متاحة.", "The voice provider is temporarily unavailable. Text chat remains available."],
    VOICE_AUDIO_DEVICE_UNAVAILABLE: ["تعذر تشغيل جهاز الصوت أو أن المتصفح لا يدعمه.", "The audio device is unavailable or unsupported by this browser."],
  };
  return messages[diagnostic.code]?.[english ? 1 : 0] || (english
    ? "Voice connection failed. Open technical details for the exact event."
    : "تعذر الاتصال الصوتي. افتح التفاصيل الفنية لمعرفة الخطأ المحدد.");
};
