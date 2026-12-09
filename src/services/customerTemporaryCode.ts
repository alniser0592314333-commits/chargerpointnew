const letters = 'abcdefghijklmnopqrstuvwxyz';
const digits = '0123456789';
const alphabet = letters + digits;

const secureIndex = (max: number): number => {
  const ceiling = Math.floor(256 / max) * max;
  while (true) {
    const byte = crypto.getRandomValues(new Uint8Array(1))[0] ?? 0;
    if (byte < ceiling) return byte % max;
  }
};

export const makeCustomerTemporaryCode = (): string => {
  const chars = Array.from({ length: 6 }, () => alphabet.charAt(secureIndex(alphabet.length)));
  const letterIndex = secureIndex(6);
  chars[letterIndex] = letters.charAt(secureIndex(letters.length));
  let digitIndex = secureIndex(5);
  if (digitIndex >= letterIndex) digitIndex += 1;
  chars[digitIndex] = digits.charAt(secureIndex(digits.length));

  for (let index = chars.length - 1; index > 0; index -= 1) {
    const swapIndex = secureIndex(index + 1);
    [chars[index], chars[swapIndex]] = [chars[swapIndex], chars[index]];
  }
  return chars.join('');
};

export const isCustomerTemporaryCode = (value: string): boolean =>
  /^[a-z0-9]{6}$/.test(value) && /[a-z]/.test(value) && /[0-9]/.test(value);
