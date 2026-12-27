// ============================================================
// passw0rd — client-side cryptography
// ============================================================
// The server never sees the master password, a vault key or plaintext.
// See vault.ts for the v2 scheme and legacy.ts for the v1 (migration-only) decrypt path.
// ============================================================

export * from "./encoding";
export * from "./vault";
export * from "./legacy";

import { randomBytes } from "./encoding";

/**
 * Generates a strong random password.
 *
 * @param length - Password length (default: 20)
 * @param options - Character set options
 * @returns A cryptographically random password
 */
export function generatePassword(
  length = 20,
  options: {
    uppercase?: boolean;
    lowercase?: boolean;
    numbers?: boolean;
    symbols?: boolean;
  } = {},
): string {
  const {
    uppercase = true,
    lowercase = true,
    numbers = true,
    symbols = true,
  } = options;

  let charset = "";
  if (uppercase) charset += "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  if (lowercase) charset += "abcdefghijklmnopqrstuvwxyz";
  if (numbers) charset += "0123456789";
  if (symbols) charset += "!@#$%^&*()_+-=[]{}|;:,.<>?";

  if (charset.length === 0) {
    charset = "abcdefghijklmnopqrstuvwxyz0123456789";
  }

  // Use rejection sampling to avoid modulo bias
  const limit = 256 - (256 % charset.length);
  let password = "";
  while (password.length < length) {
    const randomValues = randomBytes(length - password.length);
    for (let i = 0; i < randomValues.length && password.length < length; i++) {
      if (randomValues[i] < limit) {
        password += charset[randomValues[i] % charset.length];
      }
    }
  }
  return password;
}
