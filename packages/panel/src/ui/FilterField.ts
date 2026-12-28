import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Component, Mount } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Input } from "effect/ui/kit";

import { cn } from "./cn.ts";
import { Icon } from "./Icons.ts";

const TYPED_INTO =
  'input, textarea, select, [contenteditable="true"], [role="textbox"], [role="searchbox"], [role="menu"], [role="combobox"]';
const DIALOG = '[role="dialog"], [role="alertdialog"], dialog[open]';

const asksForFilter = (event: KeyboardEvent, field: HTMLElement) => {
  if (event.key !== "/" || event.defaultPrevented || event.isComposing) return false;
  if (event.ctrlKey || event.altKey || event.metaKey) return false;
  const { ownerDocument: document } = field;
  if (field.closest("[inert]") !== null) return false;
  const open = Array.from(document.querySelectorAll(DIALOG)).some((dialog) =>
    dialog.checkVisibility({ visibilityProperty: true }),
  );
  if (open && field.closest(DIALOG) === null) return false;
  return !(event.target instanceof Element && event.target.closest(TYPED_INTO) !== null);
};

const focusOnSlash = (field: HTMLInputElement) => (event: KeyboardEvent) => {
  if (!asksForFilter(event, field)) return;
  event.preventDefault();
  field.focus();
};

/** Escape empties the field first, and only then closes the dialog or sheet around it. */
const clearOnEscape = (field: HTMLInputElement) => (event: KeyboardEvent) => {
  if (event.key !== "Escape" || event.isComposing || field.value === "") return;
  event.preventDefault();
  event.stopPropagation();
  field.value = "";
  field.dispatchEvent(new InputEvent("input", { bubbles: true }));
};

const FilterKeys = Mount.make("FilterKeys", {}, (field: HTMLInputElement) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const listening = new AbortController();
      field.ownerDocument.addEventListener("keydown", focusOnSlash(field), listening);
      field.addEventListener("keydown", clearOnEscape(field), listening);
      return listening;
    }),
    (listening) => Effect.sync(() => listening.abort()),
  ).pipe(Effect.as(Component.noop)),
);

/** Moves focus when a press removes the button that held it, which also ends anything it runs. */
export const FocusOnClick = Mount.make(
  "FocusOnClick",
  { args: { target: Schema.String } },
  (button: HTMLElement, { target }) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const room = button.closest("[data-quick-filter], section");
        const listening = new AbortController();
        // The press may remove the button before the event reaches it.
        globalThis.addEventListener(
          "click",
          (event) => {
            if (event.target instanceof Node && button.contains(event.target))
              queueMicrotask(() =>
                (
                  room?.querySelector<HTMLElement>(target) ??
                  room?.querySelector<HTMLElement>("h2[tabindex]") ??
                  document.querySelector<HTMLElement>("[data-page-heading]")
                )?.focus(),
              );
          },
          { capture: true, signal: listening.signal },
        );
        return listening;
      }),
      (listening) => Effect.sync(() => listening.abort()),
    ).pipe(Effect.as(Component.noop)),
);

export const FilterField = <M>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly placeholder?: string;
    readonly value: string;
    readonly onUpdate: (value: string) => M;
    /** What Enter does, for a list whose first result it opens. */
    readonly onEnter?: M;
    readonly className?: string;
    readonly large?: boolean;
    readonly decorate?: (input: Html.H<M>["input"]) => Html.H<M>["input"];
  },
) => {
  const { label, value, onUpdate, onEnter, decorate = (input) => input } = options;
  const empty = Str.isEmpty(value);
  return h.div
    .class(
      cn(
        "group/input-group relative flex h-8 w-full min-w-0 items-center rounded-lg border border-input transition-colors outline-none has-[input:focus-visible]:border-ring has-[input:focus-visible]:ring-3 has-[input:focus-visible]:ring-ring/35 dark:bg-input/30 pointer-coarse:h-11",
        options.large === true && "h-11",
        options.className,
      ),
    )
    .attrs({
      role: "group",
      "data-slot": "input-group",
      "data-quick-filter": options.large === true ? "lg" : "default",
    })
    .children(
      h.span
        .class("pointer-events-none flex shrink-0 pl-2 text-muted-foreground")
        .children(Icon(h, "search")),
      Input(h, {
        element: decorate(h.input)
          .class(
            "h-full w-full min-w-0 flex-1 rounded-none border-0 bg-transparent px-1.5 py-1 text-base outline-none placeholder:text-muted-foreground pointer-coarse:min-h-11 desk:text-sm",
          )
          .attrs({
            type: "text",
            "data-slot": "input-group-control",
            "aria-label": label,
            "aria-keyshortcuts": "/",
            placeholder: options.placeholder ?? label,
            autocomplete: "off",
            enterkeyhint: onEnter === undefined ? "search" : "go",
          })
          .on("keydown", ({ key, composing }) =>
            key === "Enter" && !composing ? onEnter : undefined,
          )
          .onMount(FilterKeys()),
        props: { value },
        onUpdate: ({ value: next }) => onUpdate(next),
      }),
      h.span
        .class(
          "flex w-8 shrink-0 items-center justify-center",
          empty ? "phone:hidden" : "pointer-coarse:w-11",
        )
        .children(
          empty
            ? h.kbd
                .key("hint")
                .class(
                  "pointer-events-none inline-flex h-5 min-w-5 items-center justify-center rounded-sm bg-muted px-1 font-sans text-xs font-medium text-muted-foreground select-none",
                )
                .attr("aria-hidden", "true")
                .children("/")
            : h.button
                .key("clear")
                .class(
                  "touch-target relative inline-flex size-7 items-center justify-center rounded-md text-muted-foreground focus-ring hover:bg-muted hover:text-foreground pointer-coarse:size-9",
                )
                .attrs({ type: "button", "data-slot": "button", "aria-label": "Clear filter" })
                .on("click", onUpdate(""))
                .onMount(FocusOnClick({ target: "input" }))
                .children(Icon(h, "close")),
        ),
    );
};
