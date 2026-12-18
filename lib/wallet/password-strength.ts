import { MIN_PASSWORD_LENGTH } from "./keystore";

export type PasswordStrengthLabel = "" | "Weak" | "Fair" | "Strong";

export interface PasswordStrengthResult {
  /** 0 when empty, otherwise 1 (weakest) through 5 (strongest). */
  score: number;
  label: PasswordStrengthLabel;
  /** Up to 3 concrete, actionable suggestions for strengthening the password. */
  suggestions: string[];
}

export interface PasswordStrengthOptions {
  /** Optional account public key; warns if a significant substring appears in the password. */
  publicKey?: string | null;
}

/** Cap per-keystroke analysis to keep typing responsive on very long inputs. */
const MAX_ANALYSIS_CODEPOINTS = 128;

const COMMON_PASSWORDS = new Set([
  "password",
  "passw0rd",
  "p@ssword",
  "p@ssw0rd",
  "123456",
  "12345678",
  "123456789",
  "1234567890",
  "qwerty",
  "qwertyuiop",
  "letmein",
  "welcome",
  "admin",
  "administrator",
  "iloveyou",
  "monkey",
  "dragon",
  "baseball",
  "football",
  "sunshine",
  "princess",
  "trustno1",
  "abc123",
  "111111",
  "000000",
  "changeme",
  "stellar",
  "nyxwallet",
]);

const KEYBOARD_ROWS = ["qwertyuiop", "asdfghjkl", "zxcvbnm", "1234567890"];

function hasKeyboardWalk(lowerSample: string): boolean {
  const walkLen = 4;
  if (lowerSample.length < walkLen) return false;
  for (const row of KEYBOARD_ROWS) {
    const rev = row.split("").reverse().join("");
    for (const seq of [row, rev]) {
      for (let i = 0; i <= seq.length - walkLen; i++) {
        if (lowerSample.includes(seq.slice(i, i + walkLen))) {
          return true;
        }
      }
    }
  }
  return false;
}

function hasSequentialRun(sample: string): boolean {
  const seqLen = 4;
  if (sample.length < seqLen) return false;
  const lower = sample.toLowerCase();
  let asc = 1;
  let desc = 1;
  for (let i = 1; i < lower.length; i++) {
    const prev = lower.charCodeAt(i - 1);
    const curr = lower.charCodeAt(i);
    const isAlphaNum = (curr >= 48 && curr <= 57) || (curr >= 97 && curr <= 122);
    const prevAlphaNum = (prev >= 48 && prev <= 57) || (prev >= 97 && prev <= 122);

    if (isAlphaNum && prevAlphaNum && curr === prev + 1) {
      asc += 1;
      desc = 1;
    } else if (isAlphaNum && prevAlphaNum && curr === prev - 1) {
      desc += 1;
      asc = 1;
    } else {
      asc = 1;
      desc = 1;
    }
    if (asc >= seqLen || desc >= seqLen) return true;
  }
  return false;
}

function matchesCommonDenylist(lowerSample: string): boolean {
  if (COMMON_PASSWORDS.has(lowerSample)) return true;
  // Catch common base + trailing digits/symbols such as "Password123!"
  const stripped = lowerSample.replace(/[\d!@#$%^&*._-]+$/g, "");
  return stripped.length >= 4 && COMMON_PASSWORDS.has(stripped);
}

function containsPublicKeySubstring(
  password: string,
  publicKey?: string | null
): boolean {
  if (!publicKey || publicKey.length < 6) return false;
  const upperPw = password.toUpperCase();
  const upperPk = publicKey.toUpperCase();
  const chunkLen = 6;
  for (let i = 0; i <= upperPk.length - chunkLen; i++) {
    if (upperPw.includes(upperPk.slice(i, i + chunkLen))) {
      return true;
    }
  }
  return false;
}

/**
 * Pure, deterministic password strength estimator with actionable feedback.
 * Never logs, persists, or transmits the password.
 */
export function estimatePasswordStrength(
  password: string,
  options?: PasswordStrengthOptions
): PasswordStrengthResult {
  if (password.length === 0) {
    return { score: 0, label: "", suggestions: [] };
  }

  // Cap codepoint iteration for responsiveness on very long inputs.
  const slice = password.slice(0, MAX_ANALYSIS_CODEPOINTS * 2);
  const allPoints = Array.from(slice);
  const codePoints = allPoints.slice(0, MAX_ANALYSIS_CODEPOINTS);
  const sample = codePoints.join("");
  const lowerSample = sample.toLowerCase();

  // Preserve credit for very long passphrases without scanning unbounded strings.
  const effectiveLength =
    password.length > MAX_ANALYSIS_CODEPOINTS * 2
      ? Math.max(codePoints.length, MAX_ANALYSIS_CODEPOINTS)
      : allPoints.length;

  const hasLower = /\p{Ll}/u.test(sample);
  const hasUpper = /\p{Lu}/u.test(sample);
  const hasDigit = /\p{Nd}/u.test(sample);
  const hasSymbol = /[^\p{L}\p{N}\s]/u.test(sample);
  const varietyCount = [hasLower, hasUpper, hasDigit, hasSymbol].filter(Boolean).length;

  const uniqueChars = new Set(codePoints).size;
  const words = sample
    .trim()
    .split(/[\s\-_]+/)
    .filter((w) => w.length >= 2);
  const uniqueWords = new Set(words.map((w) => w.toLowerCase())).size;

  let points = 0;
  if (effectiveLength >= 24) points += 4;
  else if (effectiveLength >= 16) points += 3;
  else if (effectiveLength >= MIN_PASSWORD_LENGTH) points += 2;
  else if (effectiveLength >= 8) points += 1;

  if (varietyCount >= 2) points += 1;
  if (varietyCount >= 3) points += 1;
  if (varietyCount === 4) points += 1;
  if (uniqueChars >= 10) points += 1;
  if (effectiveLength >= 16 && uniqueWords >= 3) points += 1;

  const suggestions: string[] = [];
  let cap: number | null = null;

  if (containsPublicKeySubstring(sample, options?.publicKey)) {
    points -= 2;
    cap = Math.min(cap ?? 5, 2);
    suggestions.push("Do not include your public key in your password");
  }

  if (matchesCommonDenylist(lowerSample)) {
    cap = Math.min(cap ?? 5, 1);
    suggestions.push("Avoid common passwords or predictable variations");
  }

  const hasRepeatRun = /(.)\1{2,}/u.test(sample);
  const hasPatternRepeat = /(.{2,4})\1{2,}/u.test(lowerSample);
  const lowDiversity =
    codePoints.length >= 6 &&
    uniqueChars <= Math.max(3, Math.floor(codePoints.length / 4));

  if (lowDiversity) {
    cap = Math.min(cap ?? 5, 1);
    suggestions.push("Avoid repeated characters or patterns");
  } else if (hasRepeatRun || hasPatternRepeat) {
    points -= 2;
    suggestions.push("Avoid repeated characters or patterns");
  }

  if (hasSequentialRun(sample)) {
    points -= 2;
    if (varietyCount <= 2) {
      cap = Math.min(cap ?? 5, 2);
    }
    suggestions.push("Avoid sequential letters or numbers");
  }

  if (hasKeyboardWalk(lowerSample)) {
    points -= 2;
    if (varietyCount <= 2) {
      cap = Math.min(cap ?? 5, 2);
    }
    suggestions.push("Avoid keyboard patterns like qwerty or asdf");
  }

  if (cap !== null) {
    points = Math.min(points, cap);
  }

  const score = Math.max(1, Math.min(5, points));
  const label: PasswordStrengthLabel =
    score <= 2 ? "Weak" : score <= 3 ? "Fair" : "Strong";

  if (effectiveLength < MIN_PASSWORD_LENGTH) {
    suggestions.push(`Use at least ${MIN_PASSWORD_LENGTH} characters`);
  } else if (score < 4) {
    if (effectiveLength < 16) {
      suggestions.push("Add length (16+ characters or a multi-word passphrase)");
    }
    if (varietyCount < 3 && uniqueWords < 3) {
      suggestions.push("Mix uppercase, lowercase, numbers, or symbols");
    }
  }

  const uniqueSuggestions = Array.from(new Set(suggestions)).slice(0, 3);
  return { score, label, suggestions: uniqueSuggestions };
}
