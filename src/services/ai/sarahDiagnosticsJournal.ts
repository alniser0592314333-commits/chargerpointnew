export type SarahDiagnosticEntry = {
  id: string;
  timestamp: string;
  stage: string;
  code: string;
  detail: string;
};

const STORAGE_KEY = "sarah_diagnostics_v1";
const MAX_ENTRIES = 100;

const safeToken = (value: string): string => value
  .replace(/Bearer\s+[^\s,;]+/gi, "Bearer [REDACTED]")
  .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED_KEY]")
  .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}/g, "[REDACTED_TOKEN]")
  .replace(/\bBIN\s*[:=]?\s*\d{4,32}\b/gi, "BIN [REDACTED]")
  .replace(/(?:\+?970|\+?972|0)5[0-9\s-]{7,12}/g, "[REDACTED_PHONE]")
  .replace(/[\r\n\t]+/g, " ")
  .slice(0, 280);

const readStored = (): SarahDiagnosticEntry[] => {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    return Array.isArray(parsed) ? parsed.filter((item) =>
      item && typeof item.id === "string" && typeof item.timestamp === "string"
      && typeof item.stage === "string" && typeof item.code === "string"
      && typeof item.detail === "string"
    ).slice(-MAX_ENTRIES) : [];
  } catch { return []; }
};

export const readSarahDiagnostics = (): SarahDiagnosticEntry[] => readStored().reverse();

export const recordSarahDiagnostic = (stage: string, code: string, detail = ""): void => {
  try {
    const entries = readStored();
    entries.push({
      id: typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : String(Date.now()),
      timestamp: new Date().toISOString(),
      stage: safeToken(stage),
      code: safeToken(code).replace(/[^A-Za-z0-9_ -]/g, "").slice(0, 80) || "UNKNOWN",
      detail: safeToken(detail),
    });
    localStorage.setItem(STORAGE_KEY, JSON.stringify(entries.slice(-MAX_ENTRIES)));
    window.dispatchEvent(new Event("sarah-diagnostics-updated"));
  } catch { /* Diagnostics must never interrupt Sarah's main operation. */ }
};

export const clearSarahDiagnostics = (): void => {
  try { localStorage.removeItem(STORAGE_KEY); } catch { /* Best-effort local cleanup. */ }
  if (typeof window !== "undefined") window.dispatchEvent(new Event("sarah-diagnostics-updated"));
};
