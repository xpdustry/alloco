/** Advisory password strength meter; the node enforces only the 12-character minimum (MIN_PASSWORD). */
import { MIN_PASSWORD } from "./setup.ts";

export type StrengthTone = "danger" | "warn" | "info" | "ok";

export interface StrengthCheck {
  readonly key: string;
  readonly label: string;
  readonly met: boolean;
  readonly required?: boolean;
}

export interface PasswordStrength {
  readonly score: 0 | 1 | 2 | 3 | 4;
  readonly label: string;
  readonly tone: StrengthTone;
  readonly checks: ReadonlyArray<StrengthCheck>;
}

const checksOf = (password: string): ReadonlyArray<StrengthCheck> => [
  {
    key: "length",
    label: `At least ${MIN_PASSWORD} characters`,
    met: password.length >= MIN_PASSWORD,
    required: true,
  },
  {
    key: "case",
    label: "Uppercase and lowercase",
    met: /[a-z]/u.test(password) && /[A-Z]/u.test(password),
  },
  {
    key: "digit",
    label: "At least one number",
    met: /\d/u.test(password),
  },
  {
    key: "extra",
    label: "Symbol or 16+ characters",
    met: /[^a-zA-Z0-9]/u.test(password) || password.length >= 16,
  },
];

const bonusOf = (password: string) => {
  let bonus = 0;
  if (/[a-z]/u.test(password) && /[A-Z]/u.test(password)) bonus += 1;
  if (/\d/u.test(password)) bonus += 1;
  if (/[^a-zA-Z0-9]/u.test(password)) bonus += 1;
  if (password.length >= 16) bonus += 1;
  if (password.length >= 20) bonus += 1;
  return bonus;
};

const gradeOf = (
  password: string,
): { readonly score: 0 | 1 | 2 | 3 | 4; readonly label: string; readonly tone: StrengthTone } => {
  if (password === "") return { score: 0, label: "", tone: "danger" };
  if (password.length < MIN_PASSWORD) return { score: 1, label: "Too short", tone: "danger" };
  if (new Set(password).size < 4) return { score: 1, label: "Weak", tone: "danger" };
  const bonus = bonusOf(password);
  if (bonus <= 1) return { score: 2, label: "Fair", tone: "warn" };
  if (bonus === 2) return { score: 3, label: "Good", tone: "info" };
  return { score: 4, label: "Strong", tone: "ok" };
};

export const passwordStrength = (password: string): PasswordStrength => ({
  ...gradeOf(password),
  checks: checksOf(password),
});
