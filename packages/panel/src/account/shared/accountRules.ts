import * as Str from "effect/String";

export const MIN_PASSWORD = 12;

const USERNAME = /^[a-z0-9][a-z0-9._-]{1,31}$/u;

export const USERNAME_HINT = "Lowercase letters, numbers, dots, hyphens, or underscores.";

export const usernameError = (username: string) => {
  const trimmed = username.trim();
  if (Str.isEmpty(trimmed)) return "Enter a username.";
  if (trimmed.length < 2 || trimmed.length > 32)
    return "Username must be between 2 and 32 characters.";
  return USERNAME.test(trimmed)
    ? null
    : "Use lowercase letters, numbers, dots, hyphens, or underscores, starting with a letter or number.";
};

export const typedUsernameProblem = (username: string) => {
  if (Str.isEmpty(username) || USERNAME.test(username)) return null;
  if (/[A-Z]/u.test(username)) return "Use lowercase letters only.";
  if (!/^[a-z0-9]/u.test(username)) return "Start with a letter or number.";
  if (/[^a-z0-9._-]/u.test(username))
    return "Use only letters, numbers, dots, hyphens, or underscores.";
  return username.length > 32 ? "Use at most 32 characters." : null;
};

export const passwordError = (password: string) => {
  if (password.length >= MIN_PASSWORD) return null;
  return Str.isEmpty(password)
    ? `Enter a password with at least ${MIN_PASSWORD} characters.`
    : `Password must be at least ${MIN_PASSWORD} characters (${password.length}/${MIN_PASSWORD}).`;
};

export const confirmError = (password: string, confirm: string) => {
  if (confirm === password) return null;
  return Str.isEmpty(confirm) ? "Confirm your password." : "Passwords do not match.";
};

export type StrengthTone = "danger" | "warn" | "info" | "ok";

const LOWER = /[a-z]/u;
const UPPER = /[A-Z]/u;
const DIGIT = /\d/u;
const SYMBOL = /[^a-zA-Z0-9]/u;

const mixesCase = (password: string) => LOWER.test(password) && UPPER.test(password);

const checksOf = (password: string) => [
  {
    key: "length",
    label: `At least ${MIN_PASSWORD} characters`,
    met: password.length >= MIN_PASSWORD,
  },
  { key: "case", label: "Uppercase and lowercase", met: mixesCase(password) },
  { key: "digit", label: "At least one number", met: DIGIT.test(password) },
  {
    key: "extra",
    label: "Symbol or 16+ characters",
    met: SYMBOL.test(password) || password.length >= 16,
  },
];

const bonusOf = (password: string) =>
  [
    mixesCase(password),
    DIGIT.test(password),
    SYMBOL.test(password),
    password.length >= 16,
    password.length >= 20,
  ].filter(Boolean).length;

interface Grade {
  readonly score: 0 | 1 | 2 | 3 | 4;
  readonly label: string;
  readonly tone: StrengthTone;
}

const gradeOf = (password: string): Grade => {
  if (Str.isEmpty(password)) return { score: 0, label: "", tone: "danger" };
  if (password.length < MIN_PASSWORD) return { score: 1, label: "Too short", tone: "danger" };
  if (new Set(password).size < 4) return { score: 1, label: "Weak", tone: "danger" };
  const bonus = bonusOf(password);
  if (bonus <= 1) return { score: 2, label: "Fair", tone: "warn" };
  if (bonus === 2) return { score: 3, label: "Good", tone: "info" };
  return { score: 4, label: "Strong", tone: "ok" };
};

export const passwordStrength = (password: string) => ({
  ...gradeOf(password),
  checks: checksOf(password),
});
