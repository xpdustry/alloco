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
