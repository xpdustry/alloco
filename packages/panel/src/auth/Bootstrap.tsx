import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
} from "react";

import { useBootstrap } from "../api/auth.ts";
import type { Schemas } from "../api/client.ts";
import { fits, sessionDrafts, useSessionDraft } from "../drafts/sessionDraft.ts";
import { Link } from "../navigation/Link.tsx";
import { dropHash, navigate, paths } from "../navigation/router.ts";
import { budgetOf, STARTING_DRAFT, UNLIMITED_DRAFT, type BudgetDraft } from "../org/budget.ts";
import { BudgetFields } from "../org/BudgetFields.tsx";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Field, Input } from "../ui/Field.tsx";
import { Icon } from "../ui/Icons.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Doorway } from "./Doorway.tsx";
import { PasswordInput } from "./PasswordInput.tsx";
import {
  codeFromHash,
  MIN_PASSWORD,
  SETUP_STEPS,
  stepErrors,
  stepReady,
  stepToFix,
  type SetupDraft,
  type SetupErrors,
  type SetupStep,
} from "./setup.ts";

type Budget = Schemas["Budget"];
type Draft = SetupDraft;

function TextField({
  label,
  hint,
  error,
  onValue,
  ...input
}: {
  readonly label: string;
  readonly hint?: string;
  readonly error?: string | null | undefined;
  readonly onValue: (value: string) => void;
} & Omit<ComponentProps<typeof Input>, "id" | "onChange">) {
  return (
    <Field label={label} hint={hint} error={error ?? null}>
      {(id, describedBy) => (
        <Input
          id={id}
          required
          aria-describedby={describedBy}
          aria-invalid={(error ?? null) !== null || undefined}
          onChange={(event) => onValue(event.target.value)}
          {...input}
        />
      )}
    </Field>
  );
}

function Steps({
  current,
  onPick,
}: {
  readonly current: SetupStep;
  readonly onPick: (step: SetupStep) => void;
}) {
  const at = SETUP_STEPS.findIndex(({ step }) => step === current);
  return (
    <ol aria-label="Setup steps" className="mb-4 flex items-center gap-2 text-xs">
      {SETUP_STEPS.map(({ step, title }, index) => (
        <li
          key={step}
          className={cn(
            "flex min-w-0 items-center gap-2",
            index < SETUP_STEPS.length - 1 && "flex-1",
          )}
        >
          <StepMark
            title={title}
            number={index + 1}
            state={placeOf(index, at)}
            onPick={() => onPick(step)}
          />
          {index < SETUP_STEPS.length - 1 ? (
            <span aria-hidden className="h-px flex-1 bg-border" />
          ) : null}
        </li>
      ))}
    </ol>
  );
}

const placeOf = (index: number, at: number): Place => {
  if (index < at) return -1;
  return index === at ? 0 : 1;
};

type Place = -1 | 0 | 1;

const MARK = {
  [-1]: {
    button: "text-muted-foreground hover:text-foreground",
    dot: "border-success/30 bg-success/10 text-success-foreground",
  },
  0: { button: "text-foreground", dot: "border-brand bg-brand text-primary-foreground" },
  1: { button: "text-muted-foreground", dot: "" },
} as const;

function StepMark({
  title,
  number,
  state,
  onPick,
}: {
  readonly title: string;
  readonly number: number;
  readonly state: Place;
  readonly onPick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={state !== -1}
      aria-current={state === 0 ? "step" : undefined}
      className={cn(
        "flex min-w-0 items-center gap-1.5 rounded-md focus-ring pointer-coarse:min-h-10 pointer-coarse:min-w-9",
        MARK[state].button,
      )}
      onClick={onPick}
    >
      <span
        className={cn(
          "grid size-5 shrink-0 place-items-center rounded-full border font-mono text-2xs",
          MARK[state].dot,
        )}
      >
        {state === -1 ? <Icon name="check" className="size-3" /> : number}
      </span>
      <span className={cn("truncate", state !== 0 && "max-sm:sr-only")}>{title}</span>
      {state === -1 ? <span className="sr-only">(completed)</span> : null}
    </button>
  );
}

const ARROW_STEP: Readonly<Record<string, number>> = {
  ArrowRight: 1,
  ArrowDown: 1,
  ArrowLeft: -1,
  ArrowUp: -1,
};

const BUDGET_CHOICES = [
  {
    unlimited: true,
    title: "Unlimited resources",
    text: "Only individual server limits apply.",
  },
  {
    unlimited: false,
    title: "Set a budget",
    text: "Limit total CPU, memory and disk.",
  },
] as const;

function BudgetChoice({
  unlimited,
  onChange,
}: {
  readonly unlimited: boolean;
  readonly onChange: (unlimited: boolean) => void;
}) {
  const radios = useRef<Array<HTMLButtonElement | null>>([]);
  const move = (event: KeyboardEvent, index: number) => {
    const step = ARROW_STEP[event.key];
    if (step === undefined) return;
    event.preventDefault();
    const next = (index + step + BUDGET_CHOICES.length) % BUDGET_CHOICES.length;
    const choice = BUDGET_CHOICES[next];
    if (choice === undefined) return;
    onChange(choice.unlimited);
    radios.current[next]?.focus();
  };
  return (
    <div role="radiogroup" aria-label="Budget" className="divide-y border-y">
      {BUDGET_CHOICES.map((option, index) => {
        const checked = unlimited === option.unlimited;
        return (
          <button
            key={option.title}
            ref={(radio) => {
              radios.current[index] = radio;
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            onClick={() => onChange(option.unlimited)}
            onKeyDown={(event) => move(event, index)}
            className={cn(
              "flex w-full items-center gap-3 py-3 text-left focus-ring transition-colors",
              checked ? "text-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            <span
              aria-hidden
              className={cn(
                "size-4 shrink-0 rounded-full border",
                checked ? "border-4 border-brand" : "border-muted-foreground/60",
              )}
            />
            <span>
              <span className="block text-sm font-medium">{option.title}</span>
              <span className="block text-xs text-muted-foreground">{option.text}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

const linkedNow = () => codeFromHash(globalThis.location.hash);

/** Reads #code=... from the URL hash and strips the one-use setup code from the address bar and history. */
const useSetupLink = (onLink: (code: string) => void) => {
  const take = useEffectEvent(() => {
    const code = linkedNow();
    if (code === "") return;
    dropHash();
    onLink(code);
  });
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- listens for setup links on the browser's address bar and strips their one-use code from it and its history entry
  useEffect(() => {
    const listener = () => take();
    listener();
    globalThis.addEventListener("hashchange", listener);
    return () => globalThis.removeEventListener("hashchange", listener);
  }, []);
};

type Set = (field: keyof Draft) => (value: string) => void;

interface StepProps {
  readonly draft: Draft;
  readonly set: Set;
  readonly errors: SetupErrors;
}

function CodeStep({ draft, set, errors }: StepProps) {
  return (
    <TextField
      label="Setup code"
      spellCheck={false}
      autoComplete="off"
      autoCapitalize="none"
      autoCorrect="off"
      hint="Find bootstrap.code in the node’s data directory."
      error={errors.code}
      value={draft.code}
      onValue={set("code")}
    />
  );
}

function AccountStep({ draft, set, errors }: StepProps) {
  return (
    <>
      <TextField
        label="Username"
        autoComplete="username"
        autoCapitalize="none"
        spellCheck={false}
        autoCorrect="off"
        autoFocus
        hint="Lowercase letters, numbers, dots, hyphens, or underscores."
        error={errors.username}
        value={draft.username}
        onValue={set("username")}
      />
      <Field
        label="Password"
        hint={draft.password === "" ? `At least ${MIN_PASSWORD} characters.` : undefined}
        error={errors.password ?? null}
      >
        {(id, describedBy) => (
          <PasswordInput
            id={id}
            strength
            autoComplete="new-password"
            required
            aria-describedby={describedBy}
            aria-invalid={(errors.password ?? null) !== null || undefined}
            value={draft.password}
            onChange={(event) => set("password")(event.target.value)}
          />
        )}
      </Field>
      <Field label="Confirm password" error={errors.confirm ?? null}>
        {(id, describedBy) => (
          <PasswordInput
            id={id}
            autoComplete="new-password"
            required
            aria-describedby={describedBy}
            aria-invalid={(errors.confirm ?? null) !== null || undefined}
            value={draft.confirm}
            onChange={(event) => set("confirm")(event.target.value)}
          />
        )}
      </Field>
    </>
  );
}

function OrganisationStep({
  draft,
  set,
  errors,
  unlimited,
  onUnlimited,
  budget,
  onBudget,
}: StepProps & {
  readonly unlimited: boolean;
  readonly onUnlimited: (unlimited: boolean) => void;
  readonly budget: BudgetDraft;
  readonly onBudget: (budget: BudgetDraft) => void;
}) {
  return (
    <>
      <TextField
        label="Organisation name"
        autoFocus
        error={errors.organisation}
        value={draft.organisation}
        onValue={set("organisation")}
      />
      <BudgetChoice unlimited={unlimited} onChange={onUnlimited} />
      {unlimited ? null : <BudgetFields draft={budget} onChange={onBudget} />}
    </>
  );
}

const fixOf = (step: SetupStep) => SETUP_STEPS.find((each) => each.step === step)?.fix ?? step;

function Refusal({
  error,
  step,
  onFix,
}: {
  readonly error: unknown;
  readonly step: SetupStep;
  readonly onFix: (step: SetupStep) => void;
}) {
  if (error === null || error === undefined) return null;
  const fix = stepToFix(error);
  const words =
    fix === "code"
      ? {
          title: "Invalid setup code",
          hint: "Check bootstrap.code in the node's data directory. Setup codes are single-use, and only the latest code is valid.",
          replaces: true,
        }
      : {};
  return (
    <div className="flex flex-col gap-2">
      <ProblemBanner error={error} {...words} />
      {fix === null || fix === step ? null : (
        <Button type="button" variant="outline" className="self-start" onClick={() => onFix(fix)}>
          <Icon name="chevronLeft" />
          {fixOf(fix)}
        </Button>
      )}
    </div>
  );
}

function Navigation({
  index,
  pending,
  onBack,
}: {
  readonly index: number;
  readonly pending: boolean;
  readonly onBack: () => void;
}) {
  const last = index === SETUP_STEPS.length - 1;
  return (
    <div className="flex items-center justify-between gap-2">
      {index === 0 ? (
        <span />
      ) : (
        <Button type="button" variant="ghost" className="pointer-coarse:h-11" onClick={onBack}>
          Back
        </Button>
      )}
      <Button type="submit" variant="brand" size="lg" loading={last && pending}>
        {last ? "Complete setup" : "Continue"}
      </Button>
    </div>
  );
}

/** Persisted setup draft fields; never stores the setup code or password. */
interface Saved {
  readonly username: string;
  readonly organisation: string;
  readonly unlimited: boolean;
  readonly budget: BudgetDraft;
}

const SAVED: Saved = {
  username: "",
  organisation: "",
  unlimited: true,
  budget: STARTING_DRAFT,
};

const setupDrafts = sessionDrafts<Saved>({
  family: "setup",
  parse: (stored) => (fits(SAVED, stored) ? stored : null),
});

const requestOf = (draft: Draft, budget: Budget) => ({
  token: draft.code.trim(),
  organisationName: draft.organisation.trim(),
  username: draft.username.trim(),
  password: draft.password,
  budget,
});

const NO_ERRORS: SetupErrors = {};

const useSetupDraft = () => {
  const [saved, setSaved, clearSaved] = useSessionDraft(setupDrafts, "form", SAVED);
  const [secrets, setSecrets] = useState(() => ({ code: linkedNow(), password: "", confirm: "" }));
  const [tried, setTried] = useState<ReadonlyArray<SetupStep>>([]);
  const draft: Draft = { ...saved, ...secrets };
  const set: Set = (field) => (value) => {
    if (field === "username" || field === "organisation") setSaved({ ...saved, [field]: value });
    else setSecrets({ ...secrets, [field]: value });
  };
  const errorsOf = (step: SetupStep) =>
    tried.includes(step) ? stepErrors(step, draft) : NO_ERRORS;
  const attempt = (step: SetupStep) => {
    if (!tried.includes(step)) setTried([...tried, step]);
  };
  const choice = {
    unlimited: saved.unlimited,
    setUnlimited: (unlimited: boolean) => setSaved({ ...saved, unlimited }),
    budget: saved.budget,
    setBudget: (budget: BudgetDraft) => setSaved({ ...saved, budget }),
    chosen: budgetOf(saved.unlimited ? UNLIMITED_DRAFT : saved.budget),
  };
  const linkCode = (code: string) => setSecrets((now) => ({ ...now, code }));
  return { draft, set, errorsOf, attempt, choice, linkCode, clearSaved };
};

export function Bootstrap() {
  const setup = useSetupDraft();
  const { draft, choice } = setup;
  const [step, setStep] = useState<SetupStep>(draft.code === "" ? "code" : "account");
  useSetupLink((code) => {
    setup.linkCode(code);
    setStep((now) => (now === "code" ? "account" : now));
  });
  const bootstrap = useBootstrap((made) => {
    setup.clearSaved();
    navigate(paths.home(made.organisationId), { replace: true });
  });
  const index = SETUP_STEPS.findIndex((each) => each.step === step);
  const go = (to: SetupStep) => {
    bootstrap.reset();
    setStep(to);
  };
  const submit = () => {
    setup.attempt(step);
    if (!stepReady(step, draft, choice.chosen !== null)) return;
    const next = SETUP_STEPS[index + 1];
    if (next !== undefined) {
      setStep(next.step);
      return;
    }
    if (choice.chosen !== null) bootstrap.mutate(requestOf(draft, choice.chosen));
  };
  const props = { draft, set: setup.set, errors: setup.errorsOf(step) };
  return (
    <Doorway title="Set up this node" wide>
      <Steps current={step} onPick={go} />
      <form
        noValidate
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        {step === "code" ? <CodeStep {...props} /> : null}
        {step === "account" ? <AccountStep {...props} /> : null}
        {step === "organisation" ? (
          <OrganisationStep
            {...props}
            unlimited={choice.unlimited}
            onUnlimited={choice.setUnlimited}
            budget={choice.budget}
            onBudget={choice.setBudget}
          />
        ) : null}
        <Refusal error={bootstrap.error} step={step} onFix={go} />
        <Navigation
          index={index}
          pending={bootstrap.isPending}
          onBack={() => go(SETUP_STEPS[index - 1]?.step ?? "code")}
        />
        <p className="text-center text-xs text-muted-foreground">
          Already set up?{" "}
          <Link to={paths.signIn} className="text-foreground underline">
            Sign in
          </Link>
        </p>
      </form>
    </Doorway>
  );
}

export function AlreadySetUp({ org }: { readonly org: string | null }) {
  return (
    <EmptyState
      icon="check"
      title="Node already set up"
      className="py-24"
      action={
        <Link to={org === null ? "/" : paths.home(org)} className="text-sm underline">
          Go home
        </Link>
      }
    >
      Initial setup is complete and the setup code can no longer be used.
    </EmptyState>
  );
}
