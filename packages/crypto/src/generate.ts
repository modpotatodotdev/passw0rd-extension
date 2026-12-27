import { randomBytes } from "./encoding";

/** A whole number from 0 up to `below`, every one equally likely. */
export function randomBelow(below: number): number {
  // Throw away the uneven end of the range, which would favour the low numbers.
  const limit = 2 ** 32 - (2 ** 32 % below);
  for (;;) {
    const n = new DataView(randomBytes(4).buffer).getUint32(0);
    if (n < limit) return n % below;
  }
}

export const SETS = {
  uppercase: "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
  lowercase: "abcdefghijklmnopqrstuvwxyz",
  numbers: "0123456789",
  symbols: "!@#$%^&*()-_=+[]{};:,.?",
} as const;
export type SetName = keyof typeof SETS;

/** Characters people mix up when they read a password aloud or copy it from paper. */
const LOOKALIKES = /[0Oo1lI|]/g;

export interface CharacterOptions {
  length: number;
  sets: SetName[];
  /** Leave out 0, O, 1, l, I and the like. */
  readable: boolean;
}

const alphabets = ({ sets, readable }: CharacterOptions) => sets.map((s) => (readable ? SETS[s].replace(LOOKALIKES, "") : SETS[s]));

/** Random characters, with at least one of every chosen kind, because many sites insist. */
export function randomPassword(options: CharacterOptions): string {
  const kinds = alphabets(options);
  if (kinds.length === 0 || options.length < kinds.length) throw new Error("Nothing to choose from");
  const all = kinds.join("");
  for (;;) {
    const text = Array.from({ length: options.length }, () => all[randomBelow(all.length)]).join("");
    // Draw again rather than patching one in, which would make some positions predictable.
    if (kinds.every((kind) => [...text].some((c) => kind.includes(c)))) return text;
  }
}

export function passphrase(words: readonly string[], count: number): string {
  return Array.from({ length: count }, () => words[randomBelow(words.length)]).join("-");
}

export function pin(length: number): string {
  return Array.from({ length }, () => randomBelow(10)).join("");
}

/** Bits of randomness: each one doubles the number of guesses needed. */
export const bits = (choices: number, picks: number) => Math.log2(choices) * picks;
export const characterBits = (o: CharacterOptions) => bits(alphabets(o).join("").length, o.length);

/** A stolen, badly protected password database can be guessed at about this speed. */
export const GUESSES_PER_SECOND = 1e12;

/** How long guessing takes on average at that speed, in words. */
export function timeToGuess(entropy: number): string {
  const seconds = 2 ** (entropy - 1) / GUESSES_PER_SECOND;
  if (seconds < 1) return "less than a second";
  const steps: [number, string][] = [
    [60, "second"],
    [60, "minute"],
    [24, "hour"],
    [365, "day"],
    [Infinity, "year"],
  ];
  let n = seconds;
  for (const [size, unit] of steps) {
    if (n < size) {
      if (unit !== "year" || n < 1000) {
        const whole = Math.round(n);
        return `about ${whole} ${unit}${whole === 1 ? "" : "s"}`;
      }
      break;
    }
    n /= size;
  }
  for (const [size, name] of [[1e12, "trillion"], [1e9, "billion"], [1e6, "million"], [1e3, "thousand"]] as const) {
    if (n >= size) return n >= size * 1000 ? `more than a thousand ${name} years` : `about ${Math.round(n / size)} ${name} years`;
  }
  return "years";
}
