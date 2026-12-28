import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Command, Component, Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { AccountOrgNodeClient } from "../access/accountOrgNodeApi.ts";
import {
  confirmError,
  MIN_PASSWORD,
  passwordError,
  USERNAME_HINT,
  usernameError,
} from "../access/accountRules.ts";
import { BudgetDraft, budgetOf, STARTING_AMOUNTS, UNLIMITED_DRAFT } from "../access/budgetDraft.ts";
import { BudgetFields } from "../access/BudgetFields.ts";
import { SignIn } from "../api/session.ts";
import { OpenPath } from "../navigation/Navigation.ts";
import { DropHash, PageQuery, queryStream } from "../navigation/pageAddress.ts";
import { paths } from "../navigation/routes.ts";
import { Button, PlainButton } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { FoldPanel } from "../ui/Fold.ts";
import { FormField } from "../ui/FormField.ts";
import { Pills } from "../ui/FormRows.ts";
import { Icon } from "../ui/Icons.ts";
import { FocusFirstInput } from "../ui/keepsFocus.ts";
import { Link } from "../ui/Link.ts";
import { PasswordField } from "../ui/PasswordField.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { TEXT_LINK } from "../ui/ScopedPage.ts";
import { Toaster } from "../ui/toasts.ts";
import { BootstrapNode } from "./accountCommands.ts";
import { SignedOutFrame } from "./SignedOutFrame.ts";

const SetupStep = Schema.Literals(["code", "account", "organisation"]);
type SetupStep = typeof SetupStep.Type;

const SETUP_STEPS: ReadonlyArray<{ readonly step: SetupStep; readonly title: string }> = [
  { step: "code", title: "Setup code" },
  { step: "account", title: "Account" },
  { step: "organisation", title: "Organisation" },
];

const SetupDraft = Schema.Struct({
  code: Schema.String,
  username: Schema.String,
  password: Schema.String,
  confirm: Schema.String,
  organisation: Schema.String,
});
type SetupDraft = typeof SetupDraft.Type;

const codeFromHash = (hash: string) =>
  (new URLSearchParams(hash.replace(/^#/u, "")).get("code") ?? "").trim();

const setupErrors = (step: SetupStep, draft: SetupDraft) => {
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

const isStepReady = (step: SetupStep, draft: SetupDraft) =>
  Object.values(setupErrors(step, draft)).every((error) => error === null);

const chosenBudget = (unlimited: boolean, budget: BudgetDraft) =>
  budgetOf(unlimited ? UNLIMITED_DRAFT : budget);

const DraftField = Schema.Literals(["code", "username", "password", "confirm", "organisation"]);

export const NodeSetupMessage = UiSchema.TaggedEnum({
  LearnedQuery: { query: PageQuery },
  UpdatedField: { field: DraftField, value: Schema.String },
  PickedBudget: { unlimited: Schema.Boolean },
  ChangedBudget: { draft: BudgetDraft },
  ClickedStep: { step: SetupStep },
  ClickedBack: {},
  Submitted: {},
  SucceededSetup: {},
  SucceededSignIn: {},
  FailedSetup: { problem: Problem },
});
const Message = NodeSetupMessage;
type Message = typeof Message.Type;

const EMPTY: SetupDraft = { code: "", username: "", password: "", confirm: "", organisation: "" };

const indexOf = (step: SetupStep) => SETUP_STEPS.findIndex((each) => each.step === step);

const WRONG_CODE = {
  title: "Invalid setup code",
  detail:
    "Check bootstrap.code in the node’s data directory. A setup code works once, and only the latest one is valid.",
};

const StepMarks = (h: Html.H<Message>, current: SetupStep, pending: boolean) => {
  const at = indexOf(current);
  return h.ol
    .class("mb-4 flex items-center gap-2 text-xs")
    .attr("aria-label", "Setup steps")
    .children(
      SETUP_STEPS.map(({ step, title }, index) => {
        const last = index === SETUP_STEPS.length - 1;
        const done = index < at;
        const here = index === at;
        return h.li
          .key(step)
          .class("flex min-w-0 items-center gap-2", !last && "flex-1")
          .children(
            PlainButton(h)
              .class(
                "flex min-w-0 items-center gap-1.5 rounded-md focus-ring pointer-coarse:min-h-11 pointer-coarse:min-w-11",
                here ? "text-foreground" : "text-muted-foreground",
                done && "hover:text-foreground",
              )
              .disabled(!done || pending)
              .attrs({ "aria-current": here ? "step" : undefined })
              .on("click", Message.ClickedStep({ step }))
              .children(
                h.span
                  .class(
                    "grid size-5 shrink-0 place-items-center rounded-full border font-mono text-2xs",
                    done && "border-success-border bg-success-surface text-success-foreground",
                    here && "border-brand bg-brand text-primary-foreground",
                  )
                  .children(done ? Icon(h, "check", "size-3") : `${index + 1}`),
                h.span.class("truncate", !here && "max-sm:sr-only").children(title),
                done ? h.span.class("sr-only").children("(completed)") : null,
              ),
            last ? null : h.span.class("h-px flex-1 bg-border").attr("aria-hidden", "true"),
          );
      }),
    );
};

export const NodeSetupScreenNoDeps = Html.component({
  name: "NodeSetupScreen",
  model: Schema.Struct({
    step: SetupStep,
    draft: SetupDraft,
    unlimited: Schema.Boolean,
    budget: BudgetDraft,
    tried: Schema.Array(SetupStep),
    pending: Schema.Boolean,
    problem: Schema.NullOr(Problem),
  }),
  message: Message,
  restore: false,
}).make({
  init: () => ({
    step: "code" as const,
    draft: EMPTY,
    unlimited: true,
    budget: STARTING_AMOUNTS,
    tried: [],
    pending: false,
    problem: null,
  }),
  update: {
    LearnedQuery: ($, { query }) => {
      const code = codeFromHash(query.hash);
      if (Str.isEmpty(code)) return $.model;
      return $.evolve({
        draft: (draft) => ({ ...draft, code }),
        step: (step) => (step === "code" ? "account" : step),
      }).run(DropHash.make().pipe(Command.asNoop));
    },
    UpdatedField: ($, { field, value }) =>
      $.model.pending ? $.model : $.evolve({ draft: (draft) => ({ ...draft, [field]: value }) }),
    PickedBudget: ($, { unlimited }) => $.evolve({ unlimited }),
    ChangedBudget: ($, { draft }) => $.evolve({ budget: draft }),
    ClickedStep: ($, { step }) => ($.model.pending ? $.model : $.evolve({ step, problem: null })),
    ClickedBack: ($) => {
      const before = SETUP_STEPS[indexOf($.model.step) - 1];
      return before === undefined || $.model.pending
        ? $.model
        : $.evolve({ step: before.step, problem: null });
    },
    Submitted: ($) => {
      const { step, draft, pending, unlimited, budget } = $.model;
      if (pending) return $.model;
      if (!isStepReady(step, draft)) return $.evolve({ tried: (tried) => [...tried, step] });
      const next = SETUP_STEPS[indexOf(step) + 1];
      if (next !== undefined) return $.evolve({ step: next.step, problem: null });
      const chosen = chosenBudget(unlimited, budget);
      if (chosen === null) return $.model;
      return $.evolve({ pending: true, problem: null }).run(
        BootstrapNode.make({
          payload: {
            token: draft.code.trim(),
            username: draft.username.trim(),
            password: draft.password,
            organisationName: draft.organisation.trim(),
            budget: chosen,
          },
        }).pipe(
          Command.match({
            onSuccess: () => Message.SucceededSetup(),
            onFailure: (error) => Message.FailedSetup({ problem: problemOf(error) }),
          }),
        ),
      );
    },
    SucceededSetup: ($) =>
      $.run(
        SignIn.make({
          payload: { username: $.model.draft.username.trim(), password: $.model.draft.password },
        }).pipe(
          Command.match({
            onSuccess: () => Message.SucceededSignIn(),
            onFailure: () => Message.SucceededSignIn(),
          }),
        ),
      ),
    SucceededSignIn: ($) =>
      $.evolve({ pending: false, draft: EMPTY }).run(
        OpenPath.make({ to: paths.fleet, replace: true }).pipe(Command.asNoop),
      ),
    FailedSetup: ($, { problem }) =>
      $.evolve({
        pending: false,
        problem: problem.status === 401 ? { ...problem, ...WRONG_CODE } : problem,
      }),
  },
  subscriptions: () => [queryStream((query) => Message.LearnedQuery({ query }))],
  head: () => [Head.title("Set up this node - Alloco")],
  view: (h, model) => {
    const { step, draft, unlimited, budget, tried, pending, problem } = model;
    const errors = tried.includes(step) ? setupErrors(step, draft) : {};
    const set = (field: typeof DraftField.Type) => (value: string) =>
      Message.UpdatedField({ field, value });
    const wrongCode = problem?.status === 401 && step !== "code";
    const last = indexOf(step) === SETUP_STEPS.length - 1;
    const fields = {
      code: () => [
        FormField(h, {
          key: "code",
          label: "Setup code",
          value: draft.code,
          mono: true,
          hint: "Find bootstrap.code in the node’s data directory.",
          error: errors.code,
          onUpdate: set("code"),
        }),
      ],
      account: () => [
        FormField(h, {
          key: "username",
          label: "Username",
          value: draft.username,
          autocomplete: "username",
          hint: USERNAME_HINT,
          error: errors.username,
          onUpdate: set("username"),
        }),
        PasswordField(h, {
          key: "password",
          props: {
            label: "Password",
            value: draft.password,
            autocomplete: "new-password",
            strength: true,
            hint: Str.isEmpty(draft.password) ? `At least ${MIN_PASSWORD} characters.` : undefined,
            error: errors.password ?? null,
          },
          onEmit: { Updated: ({ value }) => set("password")(value) },
        }),
        PasswordField(h, {
          key: "confirm",
          props: {
            label: "Confirm password",
            subject: "confirmation",
            value: draft.confirm,
            autocomplete: "new-password",
            error: errors.confirm ?? null,
          },
          onEmit: { Updated: ({ value }) => set("confirm")(value) },
        }),
      ],
      organisation: () => [
        FormField(h, {
          key: "organisation",
          label: "Organisation name",
          value: draft.organisation,
          error: errors.organisation,
          disabled: pending,
          onUpdate: set("organisation"),
        }),
        h.div
          .key("budget-choice")
          .class("flex flex-col gap-2")
          .children(
            Pills(h, {
              key: "budget",
              label: "Budget",
              reveals: true,
              value: unlimited ? "unlimited" : "limited",
              items: [
                { value: "unlimited", label: "Unlimited resources" },
                { value: "limited", label: "Set a budget" },
              ],
              disabled: pending,
              onPick: (value) => Message.PickedBudget({ unlimited: value === "unlimited" }),
            }),
            h.p
              .class("text-xs text-muted-foreground")
              .children(
                unlimited
                  ? "Only individual server limits apply."
                  : "Limit total CPU, memory and disk.",
              ),
            FoldPanel(h, {
              key: "limits",
              open: !unlimited,
              children: [
                h.div.class("pt-2").children(
                  BudgetFields(h, {
                    key: "limits",
                    props: { draft: budget, disabled: pending },
                    onEmit: {
                      Changed: ({ draft: next }) => Message.ChangedBudget({ draft: next }),
                    },
                  }),
                ),
              ],
            }),
          ),
      ],
    } as const;
    return Toaster(h, [
      SignedOutFrame(h, {
        title: "Set up this node",
        children: [
          StepMarks(h, step, pending),
          h.form
            .key(step)
            .class("flex flex-col gap-4")
            .attr("novalidate", "")
            .on("submit", Message.Submitted(), { preventDefault: true })
            .onMount(FocusFirstInput())
            .children(
              h.div.class("flex flex-col gap-4").children(fields[step]()),
              problem === null ? null : ProblemBanner(h, { error: problem }),
              wrongCode
                ? Button(h, {
                    className: "self-start",
                    onPress: Message.ClickedStep({ step: "code" }),
                    children: [Icon(h, "chevronLeft"), "Edit setup code"],
                  })
                : null,
              h.div.class("flex items-center justify-between gap-2").children(
                indexOf(step) === 0
                  ? h.span()
                  : Button(h, {
                      variant: "ghost",
                      disabled: pending,
                      onPress: Message.ClickedBack(),
                      children: ["Back"],
                    }),
                Button(h, {
                  variant: "brand",
                  type: "submit",
                  loading: pending,
                  disabled: last && chosenBudget(unlimited, budget) === null,
                  children: [last ? "Complete setup" : "Continue"],
                }),
              ),
              h.p
                .class("text-center text-xs text-muted-foreground")
                .children(
                  "Already set up? ",
                  Link(h, paths.fleet).class(TEXT_LINK, "text-foreground").children("Sign in"),
                ),
            ),
        ],
      }),
    ]);
  },
});

export const NodeSetupScreen = NodeSetupScreenNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(BootstrapNode.layerLasting, OpenPath.layer, DropHash.layer).pipe(
      Layer.provide(AccountOrgNodeClient.layer),
    ),
  ),
);

/** What `/bootstrap` shows to someone who is signed in. */
export const NodeAlreadySetUpScreen = Html.component({
  name: "NodeAlreadySetUpScreen",
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    EmptyState(h, {
      icon: "check",
      title: "Node already set up",
      description: "Initial setup is complete and the setup code can no longer be used.",
      className: "py-24",
      action: [Link(h, paths.fleet, "up").class(TEXT_LINK).children("Go to Fleet")],
    }),
});
