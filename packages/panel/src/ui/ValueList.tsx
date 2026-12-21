import {
  type ComponentProps,
  useId,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";

import { Button } from "./Button.tsx";
import { Input } from "./Field.tsx";
import { Icon } from "./Icons.tsx";
import {
  BLANK_PAIR,
  insertedIn,
  isBlankPair,
  limitText,
  type Pair,
  type PairProblem,
  type Pasted,
  pastedPairs,
  splitLines,
  splitValues,
} from "./valueRows.ts";

/** A key per row, so a revealed secret and the focus stay with their row when another goes. */
const keysFor = (held: ReadonlyArray<number>, count: number): ReadonlyArray<number> => {
  const keys = held.slice(0, count);
  while (keys.length < count) keys.push(Math.max(-1, ...keys) + 1);
  return keys;
};

/** Values are typed as they are: nothing completes or corrects them. */
const PLAIN = {
  autoCapitalize: "none",
  autoComplete: "off",
  autoCorrect: "off",
  spellCheck: false,
} as const;

/** A part of the row at `index`, in the list that `from` is in. */
const partOf = (from: Element, index: number, selector: string) =>
  from
    .closest("[data-value-list]")
    ?.querySelector("ul")
    ?.children[index]?.querySelector<HTMLElement>(selector);

const focusInput = (from: Element, index: number) => {
  const input = partOf(from, index, "input");
  input?.focus();
  if (input instanceof HTMLInputElement) {
    input.setSelectionRange(input.value.length, input.value.length);
  }
};

const capitalised = (noun: string) => noun.charAt(0).toUpperCase() + noun.slice(1);

interface ListProps {
  /** From the `Field` or `FieldRow` around it: its label leads to the first row. */
  readonly id?: string | undefined;
  readonly "aria-describedby"?: string | undefined;
  /** What the whole list is, for a screen reader: the field's label. */
  readonly label: string;
  /** One value, as in "Add resolver" and "Resolver 2". */
  readonly noun: string;
  readonly disabled?: boolean | undefined;
}

/** What the first input of a row takes: it starts the row, so Backspace and a paste act on it. */
interface Lead {
  readonly id: string | undefined;
  readonly "aria-describedby": string | undefined;
  readonly onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
  readonly onPaste: (event: ClipboardEvent<HTMLInputElement>) => void;
}

function Rows<Row>({
  id,
  "aria-describedby": describedBy,
  label,
  noun,
  disabled = false,
  rows,
  blank,
  isBlank,
  problems,
  max,
  split,
  onChange,
  children,
}: ListProps & {
  readonly rows: ReadonlyArray<Row>;
  readonly blank: Row;
  readonly isBlank: (row: Row) => boolean;
  readonly problems: ReadonlyArray<string | null>;
  readonly max?: number | undefined;
  /** The rows a paste makes of its row, or `null` to paste it as it is. */
  readonly split: (row: Row, pasted: Pasted) => ReadonlyArray<Row> | null;
  readonly onChange: (rows: ReadonlyArray<Row>) => void;
  readonly children: (
    row: Row,
    at: {
      readonly index: number;
      /** "Resolver 2". */
      readonly name: string;
      readonly lead: Lead;
      /** The row's problem, for under the input it is about. */
      readonly note: ReactNode;
      readonly noteId: string | undefined;
      readonly set: (row: Row) => void;
      /** Puts rows in this one's place, and the focus on the last. */
      readonly put: (from: Element, rows: ReadonlyArray<Row>) => void;
    },
  ) => ReactNode;
}) {
  const noteId = useId();
  const [held, setHeld] = useState<ReadonlyArray<number>>([]);
  // An empty list still has a row to type or paste into.
  const shown = rows.length === 0 ? [blank] : rows;
  const keys = keysFor(held, shown.length);
  const full = max !== undefined && shown.length >= max;

  const put = (from: Element, index: number, pieces: ReadonlyArray<Row>) => {
    const next = [...shown.slice(0, index), ...pieces, ...shown.slice(index + 1)];
    const fresh = keysFor(keys, keys.length + pieces.length).slice(keys.length);
    const taken = [keys[index] ?? fresh[0] ?? 0, ...fresh].slice(0, pieces.length);
    // Drawn at once, so the focus moves within the tap or key press: iOS opens no keyboard later.
    flushSync(() => {
      setHeld([...keys.slice(0, index), ...taken, ...keys.slice(index + 1)]);
      onChange(next);
    });
    focusInput(from, index + pieces.length - 1);
  };

  const append = (from: Element) => {
    const empty = shown.findIndex(isBlank);
    if (empty === -1) put(from, shown.length, [blank]);
    else focusInput(from, empty);
  };

  /** The focus has moved off the row already: a dialog takes back what a removed element held. */
  const drop = (index: number) => {
    // Emptying the only row starts it over, under a new key.
    setHeld(shown.length === 1 ? [(keys[0] ?? 0) + 1] : keys.filter((_, at) => at !== index));
    onChange(shown.filter((_, at) => at !== index));
  };

  return (
    <div data-value-list="" className="flex min-w-0 flex-col items-start gap-2">
      <ul aria-label={label} className="flex w-full min-w-0 flex-col gap-2 @max-md/pairs:gap-4">
        {shown.map((row, index) => {
          const name = `${capitalised(noun)} ${index + 1}`;
          const problem = problems[index] ?? null;
          const problemId = problem === null ? undefined : `${noteId}-${keys[index]}`;
          const said = [index === 0 ? describedBy : undefined, problemId];
          const lead: Lead = {
            id: index === 0 ? id : undefined,
            "aria-describedby": said.filter(Boolean).join(" ") || undefined,
            onKeyDown: (event) => {
              // A held Backspace that emptied the row stops there.
              if (event.key !== "Backspace" || event.repeat) return;
              if (shown.length === 1 || !isBlank(row)) return;
              event.preventDefault();
              focusInput(event.currentTarget, index === 0 ? 1 : index - 1);
              drop(index);
            },
            onPaste: (event) => {
              const input = event.currentTarget;
              const pieces = split(row, {
                before: input.value.slice(0, input.selectionStart ?? 0),
                text: event.clipboardData.getData("text/plain"),
                after: input.value.slice(input.selectionEnd ?? input.value.length),
              });
              if (pieces === null) return;
              event.preventDefault();
              put(input, index, pieces);
            },
          };
          return (
            <li key={keys[index]} className="flex min-w-0 items-start gap-1">
              {children(row, {
                index,
                name,
                lead,
                note:
                  problem === null ? null : (
                    <p id={problemId} className="text-xs wrap-anywhere text-destructive">
                      {problem}
                    </p>
                  ),
                noteId: problemId,
                set: (next) => onChange(shown.map((each, at) => (at === index ? next : each))),
                put: (from, pieces) => put(from, index, pieces),
              })}
              <span className="flex h-8 shrink-0 items-center pointer-coarse:h-11">
                <Button
                  data-row-remove=""
                  size="icon-sm"
                  variant="ghost"
                  className="text-muted-foreground hover:text-destructive"
                  aria-label={`Remove ${noun} ${index + 1}`}
                  disabled={disabled || (shown.length === 1 && isBlank(row))}
                  onClick={({ currentTarget }) => {
                    const beside = index + 1 < shown.length ? index + 1 : index - 1;
                    const left = shown[beside];
                    if (shown.length === 2 && left !== undefined && isBlank(left)) {
                      // The empty row left alone has no Remove to go to.
                      focusInput(currentTarget, beside);
                      drop(index);
                      return;
                    }
                    const next =
                      partOf(currentTarget, beside, "[data-row-remove]") ??
                      currentTarget
                        .closest("[data-value-list]")
                        ?.querySelector<HTMLElement>("[data-row-add]");
                    next?.focus();
                    drop(index);
                  }}
                >
                  <Icon name="trash" />
                </Button>
              </span>
            </li>
          );
        })}
      </ul>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Button
          data-row-add=""
          size="sm"
          disabled={disabled || full}
          focusableWhenDisabled={full}
          aria-describedby={full ? `${noteId}-full` : undefined}
          onClick={(event) => append(event.currentTarget)}
        >
          <Icon name="plus" />
          Add {noun}
        </Button>
        {full ? (
          <p id={`${noteId}-full`} className="text-xs text-muted-foreground">
            {limitText(noun, max)}
          </p>
        ) : null}
      </div>
    </div>
  );
}

/**
 * A list of values, one input each, instead of one text to separate by hand. Pasting several at once
 * makes a row of each. Give the rows as typed and read them with `filled`, which ignores empty ones.
 */
export function ValueList({
  values,
  problems = [],
  max,
  exact = false,
  placeholder,
  onChange,
  ...list
}: ListProps & {
  readonly values: ReadonlyArray<string>;
  /** What is wrong with each value, in its place: see `rowProblems`. */
  readonly problems?: ReadonlyArray<string | null>;
  readonly max?: number;
  /** Any text is a value, spaces and commas too: only "" is empty, and a paste splits at new lines. */
  readonly exact?: boolean;
  readonly placeholder?: string;
  readonly onChange: (values: ReadonlyArray<string>) => void;
}) {
  return (
    <Rows
      {...list}
      rows={values}
      blank=""
      isBlank={(value) => (exact ? value : value.trim()) === ""}
      problems={problems}
      max={max}
      split={(_, { before, text: pasted, after }) => {
        const text = before + pasted + after;
        const pieces = exact ? splitLines(text) : splitValues(text);
        return pieces.length === 0 || pieces[0] === text ? null : pieces;
      }}
      onChange={onChange}
    >
      {(value, { name, lead, note, noteId, set }) => (
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <Input
            {...PLAIN}
            {...lead}
            aria-label={name}
            aria-invalid={noteId !== undefined || undefined}
            className="font-mono"
            disabled={list.disabled}
            placeholder={placeholder}
            value={value}
            onChange={(event) => set(event.target.value)}
          />
          {note}
        </div>
      )}
    </Rows>
  );
}

interface PairField {
  readonly label: string;
  readonly placeholder?: string;
}

/** What the input for a pair's value takes. */
type ValueInputProps = Omit<ComponentProps<typeof Input>, "value"> & { readonly value: string };

/**
 * `ValueList` for rows of a name and a value, side by side where there is room. The value can be a
 * secret, so nothing pasted as a name that `split` takes for more than one shows there.
 */
export function PairList({
  pairs,
  problems = [],
  name: nameField,
  value: valueField,
  split,
  onChange,
  children,
  ...list
}: ListProps & {
  readonly pairs: ReadonlyArray<Pair>;
  readonly problems?: ReadonlyArray<PairProblem | null>;
  readonly name: PairField;
  readonly value: PairField;
  /** The pairs a text pasted as a name stands for, or `null` for a plain name: see `pastedPairs`. */
  readonly split: (text: string) => ReadonlyArray<Pair> | null;
  readonly onChange: (pairs: ReadonlyArray<Pair>) => void;
  /** Draws the value's input, such as one that hides a secret. `row` names it: "Header 2". */
  readonly children: (props: ValueInputProps, row: string) => ReactNode;
}) {
  // A paste draws the values anew, so one that was revealed hides what replaced it.
  const [pastes, setPastes] = useState(0);
  const pasted = (row: Pair, text: Pasted) => {
    const pieces = pastedPairs(row, text, split);
    if (pieces !== null) setPastes(pastes + 1);
    return pieces;
  };
  return (
    <div className="@container/pairs w-full min-w-0">
      <Rows
        {...list}
        rows={pairs}
        blank={BLANK_PAIR}
        isBlank={isBlankPair}
        problems={problems.map((problem) => problem?.message ?? null)}
        split={pasted}
        onChange={onChange}
      >
        {(pair, { index, name, lead, note, noteId, set, put }) => {
          const wrong = problems[index]?.field;
          return (
            <div className="flex min-w-0 flex-1 flex-col gap-2 @md/pairs:flex-row">
              <div className="flex min-w-0 flex-col gap-1 @md/pairs:w-2/5">
                <Input
                  {...PLAIN}
                  {...lead}
                  disabled={list.disabled}
                  aria-label={`${name}, ${nameField.label.toLowerCase()}`}
                  aria-invalid={wrong === "name" || undefined}
                  className="font-mono"
                  placeholder={nameField.placeholder}
                  value={pair.name}
                  onChange={({ target }) => {
                    // A phone's keyboard and a drop insert a whole text without a paste.
                    const typed = insertedIn(pair.name, target.value);
                    const pieces = typed.text.length > 1 ? pasted(pair, typed) : null;
                    if (pieces === null) set({ ...pair, name: target.value });
                    else put(target, pieces);
                  }}
                />
                {wrong === "name" ? note : null}
              </div>
              <div key={pastes} className="flex min-w-0 flex-col gap-1 @md/pairs:flex-1">
                {children(
                  {
                    ...PLAIN,
                    disabled: list.disabled,
                    "aria-label": `${name}, ${valueField.label.toLowerCase()}`,
                    "aria-describedby": wrong === "value" ? noteId : undefined,
                    "aria-invalid": wrong === "value" || undefined,
                    className: "font-mono",
                    placeholder: valueField.placeholder,
                    value: pair.value,
                    onChange: (event) => set({ ...pair, value: event.target.value }),
                  },
                  name,
                )}
                {wrong === "value" ? note : null}
              </div>
            </div>
          );
        }}
      </Rows>
    </div>
  );
}
