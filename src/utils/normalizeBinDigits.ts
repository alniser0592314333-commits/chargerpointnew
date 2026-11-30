/**
 * Normalize numeric BIN input from Arabic, Persian, and full-width keyboards
 * to the ASCII digits expected by the server-side verifier.
 * Other characters are preserved so the authoritative verifier can reject
 * malformed input rather than silently accepting a different secret.
 */
export const normalizeBinDigits = (value: string): string =>
  Array.from(value, (character) => {
    const code = character.codePointAt(0) ?? 0;
    if (code >= 0x0660 && code <= 0x0669) return String(code - 0x0660);
    if (code >= 0x06f0 && code <= 0x06f9) return String(code - 0x06f0);
    if (code >= 0xff10 && code <= 0xff19) return String(code - 0xff10);
    return character;
  }).join('');
