import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { confirmError, passwordError, usernameError } from "./shared/accountRules.ts";
import { type BudgetDraft, budgetOf, UNLIMITED_DRAFT } from "./shared/budgetDraft.ts";

export const SetupStep = Schema.Literals(["code", "account", "organisation"]);
export type SetupStep = typeof SetupStep.Type;

export const SETUP_STEPS: ReadonlyArray<{ readonly step: SetupStep; readonly title: string }> = [
  { step: "code", title: "Setup code" },
  { step: "account", title: "Account" },
  { step: "organisation", title: "Organisation" },
];

export const SetupDraft = Schema.Struct({
  code: Schema.String,
  username: Schema.String,
  password: Schema.String,
  confirm: Schema.String,
  organisation: Schema.String,
});
export type SetupDraft = typeof SetupDraft.Type;

export const codeFromHash = (hash: string) =>
  (new URLSearchParams(hash.replace(/^#/u, "")).get("code") ?? "").trim();

export const setupErrors = (step: SetupStep, draft: SetupDraft) => {
  const errors: Partial<Record<keyof SetupDraft, string | null>> =
    step === "code"
      ? { code: Str.isEmpty(draft.code.trim()) ? "Enter the setup code." : null }
      : step === "account"
        ? {
            username: usernameError(draft.username),
            password: passwordError(draft.password),
            confirm: confirmError(draft.password, draft.confirm),
          }
        : {
            organisation: Str.isEmpty(draft.organisation.trim())
              ? "Enter an organisation name."
              : null,
          };
  return errors;
};

export const isStepReady = (step: SetupStep, draft: SetupDraft) =>
  Object.values(setupErrors(step, draft)).every((error) => error === null);

export const chosenBudget = (unlimited: boolean, budget: BudgetDraft) =>
  budgetOf(unlimited ? UNLIMITED_DRAFT : budget);
