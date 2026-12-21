import { useId } from "react";

import { PasswordInput } from "../auth/PasswordInput.tsx";
import { Button } from "../ui/Button.tsx";
import { Checkbox, Input } from "../ui/Field.tsx";
import { Icon } from "../ui/Icons.tsx";
import {
  addArg,
  changeArg,
  filledArgs,
  MAX_ARGS,
  removeArg,
  type ArgDraft,
  type ArgProblem,
} from "./buildView.ts";
import { REMOVE_MARK, useRowFocus } from "./rowFocus.ts";

const NAME_MARK = { "data-arg-name": "" } as const;

function ArgLine({
  arg,
  problem,
  onChange,
  onRemove,
}: {
  readonly arg: ArgDraft;
  readonly problem: ArgProblem | null;
  readonly onChange: (arg: ArgDraft) => void;
  readonly onRemove: () => void;
}) {
  const problemId = useId();
  const name = arg.name.trim();
  const label = name === "" ? "argument" : name;
  const marks = (field: ArgProblem["field"]) =>
    problem?.field === field ? { "aria-invalid": true, "aria-describedby": problemId } : {};
  const value = {
    "aria-label": `Value of ${label}`,
    className: "font-mono",
    spellCheck: false,
    value: arg.value,
    onChange: (event: { readonly target: { readonly value: string } }) =>
      onChange({ ...arg, value: event.target.value }),
    ...marks("value"),
  };
  return (
    <li className="flex flex-col gap-1">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <Input
          className="font-mono sm:w-2/5"
          aria-label={`Name of ${label}`}
          placeholder="NAME"
          autoComplete="off"
          spellCheck={false}
          value={arg.name}
          onChange={(event) => onChange({ ...arg, name: event.target.value })}
          {...NAME_MARK}
          {...marks("name")}
        />
        <div className="min-w-0 flex-1">
          {arg.secret ? (
            <PasswordInput
              autoComplete="new-password"
              placeholder="secret value"
              toggleSubject={name || "secret"}
              {...value}
            />
          ) : (
            <Input autoComplete="off" placeholder="value" {...value} />
          )}
        </div>
        <div className="flex items-center justify-between gap-1 sm:justify-start">
          <Checkbox
            label="Secret"
            // The labelled row is the target, so it grows to 44 px on touch.
            className="pointer-coarse:min-h-11 pointer-coarse:items-center"
            checked={arg.secret}
            onCheckedChange={(secret) => onChange({ ...arg, secret })}
          />
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`Remove ${label}`}
            className="ends-row text-muted-foreground hover:text-destructive"
            {...REMOVE_MARK}
            onClick={onRemove}
          >
            <Icon name="trash" />
          </Button>
        </div>
      </div>
      {problem === null ? null : (
        <p id={problemId} role="alert" className="text-xs text-destructive">
          {problem.message}
        </p>
      )}
    </li>
  );
}

/** Build argument rows: a name, a value, and whether BuildKit takes it as a secret. */
export function BuildArgsEditor({
  args,
  problems,
  onChange,
}: {
  readonly args: ReadonlyArray<ArgDraft>;
  readonly problems: ReadonlyArray<ArgProblem | null>;
  readonly onChange: (args: ReadonlyArray<ArgDraft>) => void;
}) {
  const focus = useRowFocus();
  const full = filledArgs(args) >= MAX_ARGS;
  return (
    <fieldset className="flex flex-col gap-2 sm:col-span-3">
      <legend className="mb-1 text-sm font-medium">Build arguments</legend>
      <p className="text-xs text-muted-foreground">
        <code>ARG</code> values can appear in image history. Tick <strong>Secret</strong> to mount
        the value only in steps that use{" "}
        <code className="inline-block max-w-full wrap-anywhere">
          RUN --mount=type=secret,id=NAME
        </code>
        .
      </p>
      {args.length === 0 ? null : (
        <ul ref={focus.list} aria-label="Build arguments" className="flex flex-col gap-4 sm:gap-2">
          {args.map((arg, index) => (
            <ArgLine
              key={arg.id}
              arg={arg}
              problem={problems[index] ?? null}
              onChange={(changed) => onChange(changeArg(args, changed))}
              onRemove={() => {
                onChange(removeArg(args, arg.id));
                focus.removed(index);
              }}
            />
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Button
          ref={focus.add}
          variant={args.length === 0 ? "outline" : "ghost"}
          size="sm"
          className="w-fit"
          disabled={full}
          onClick={() => {
            onChange(addArg(args));
            requestAnimationFrame(() => {
              const row = focus.list.current?.lastElementChild;
              row
                ?.querySelector<HTMLInputElement>("[data-arg-name]")
                ?.focus({ preventScroll: true });
              row?.scrollIntoView({ block: "nearest" });
            });
          }}
        >
          <Icon name="plus" />
          Add argument
        </Button>
        {full ? (
          <p className="flex gap-2 text-xs text-muted-foreground">
            <span className="tabular-nums">
              {MAX_ARGS} / {MAX_ARGS}
            </span>
            <span>Up to {MAX_ARGS} arguments per build.</span>
          </p>
        ) : null}
      </div>
    </fieldset>
  );
}
