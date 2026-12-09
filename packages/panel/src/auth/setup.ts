import type { Schemas } from "../api/client.ts";
import { ProblemError } from "../api/problem.ts";

export type SetupStep = "code" | "account" | "organisation";

export const SETUP_STEPS: ReadonlyArray<{
  readonly step: SetupStep;
  readonly title: string;
  readonly fix: string;
}> = [
  { step: "code", title: "Setup code", fix: "Edit setup code" },
  { step: "account", title: "Account", fix: "Edit account" },
  { step: "organisation", title: "Organisation", fix: "Edit organisation" },
];

export const MIN_PASSWORD = 12;

export const codeFromHash = (hash: string) =>
  (new URLSearchParams(hash.replace(/^#/u, "")).get("code") ?? "").trim();

const USERNAME = /^[a-z0-9][a-z0-9._-]{1,31}$/u;

export const usernameError = (username: string) => {
  const trimmed = username.trim();
  if (trimmed === "") return "Enter a username.";
  if (trimmed.length < 2 || trimmed.length > 32)
    return "Username must be between 2 and 32 characters.";
  return USERNAME.test(trimmed)
    ? null
    : "Use lowercase letters, numbers, dots, hyphens, or underscores, starting with a letter or number.";
};

export const passwordError = (password: string) => {
  if (password.length >= MIN_PASSWORD) return null;
  return password === ""
    ? `Enter a password with at least ${MIN_PASSWORD} characters.`
    : `Password must be at least ${MIN_PASSWORD} characters (${password.length}/${MIN_PASSWORD}).`;
};

export const confirmError = (password: string, confirm: string) => {
  if (confirm === password) return null;
  return confirm === "" ? "Confirm your password." : "Passwords do not match.";
};

export interface SetupDraft {
  readonly code: string;
  readonly username: string;
  readonly password: string;
  readonly confirm: string;
  readonly organisation: string;
}

export type SetupErrors = Readonly<Partial<Record<keyof SetupDraft, string | null>>>;

export const stepErrors = (step: SetupStep, draft: SetupDraft): SetupErrors => {
  if (step === "code") {
    return { code: draft.code.trim() === "" ? "Enter the setup code." : null };
  }
  if (step === "account") {
    return {
      username: usernameError(draft.username),
      password: passwordError(draft.password),
      confirm: confirmError(draft.password, draft.confirm),
    };
  }
  return {
    organisation: draft.organisation.trim() === "" ? "Enter an organisation name." : null,
  };
};

export const stepReady = (step: SetupStep, draft: SetupDraft, budgetChosen: boolean) =>
  Object.values(stepErrors(step, draft)).every((error) => error === null) &&
  (step !== "organisation" || budgetChosen);

const FIELD_STEPS: Readonly<Record<keyof Schemas["Bootstrap"], SetupStep>> = {
  token: "code",
  username: "account",
  password: "account",
  organisationName: "organisation",
  budget: "organisation",
};

const isField = (segment: string | number): segment is keyof typeof FIELD_STEPS =>
  typeof segment === "string" && Object.hasOwn(FIELD_STEPS, segment);

const pathsOf = (error: ProblemError): ReadonlyArray<ReadonlyArray<string | number>> =>
  "errors" in error.problem && Array.isArray(error.problem.errors)
    ? error.problem.errors.map((each) => each.path)
    : [];

export const stepToFix = (error: unknown): SetupStep | null => {
  if (!(error instanceof ProblemError)) return null;
  if (error.status === 401) return "code";
  for (const path of pathsOf(error)) {
    for (const segment of path) {
      if (isField(segment)) return FIELD_STEPS[segment];
    }
  }
  return null;
};
