import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { Mount } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Input } from "effect/ui/kit";

import { Button } from "../ui/Button.ts";
import { cn } from "../ui/cn.ts";
import { Icon, type IconName } from "../ui/Icons.ts";
import { KeepsFocus } from "../ui/keepsFocus.ts";
import { INPUT } from "../ui/TextField.ts";
import {
  describeMatches,
  type EditorAction,
  type EditorFind,
  type EditorMatches,
} from "./editorProtocol.ts";

export const NO_FIND: EditorFind = {
  search: "",
  replace: "",
  caseSensitive: false,
  regexp: false,
  replacing: false,
};

const FocusOnOpen = Mount.makeStream("FocusOnOpen", {}, (field: HTMLInputElement) =>
  Stream.fromEffectDrain(
    Effect.sync(() => {
      field.focus();
      field.select();
    }),
  ),
);

type FindAction =
  | "close"
  | "next"
  | "previous"
  | "replace"
  | "replaceAll"
  | "toggleReplace"
  | "toggleCase"
  | "toggleRegexp";

interface Keystroke {
  readonly key: string;
  readonly code: string;
  readonly alt: boolean;
  readonly ctrl: boolean;
  readonly meta: boolean;
  readonly shift: boolean;
}

const findKeyAction = (stroke: Keystroke, field: "find" | "replace"): FindAction | null => {
  const { alt, ctrl, meta, shift, code } = stroke;
  const mod = ctrl || meta;
  const key = stroke.key.toLowerCase();
  const step = shift ? "previous" : "next";
  if (key === "escape") return "close";
  if (key === "enter") {
    if (field === "find") return step;
    return mod ? "replaceAll" : "replace";
  }
  if (key === "f3" || (mod && key === "g")) return step;
  if (ctrl && !meta && !alt && !shift && key === "r") return "toggleReplace";
  if (mod && (key === "h" || (alt && code === "KeyF"))) return "toggleReplace";
  if (!alt || mod) return null;
  if (code === "KeyC") return "toggleCase";
  return code === "KeyR" ? "toggleRegexp" : null;
};

const FIELD = "h-8 px-2 font-mono text-base desk:text-xs";

export const EditorFindBar = <M>(
  h: Html.H<M>,
  options: {
    readonly find: EditorFind;
    readonly matches: EditorMatches | null;
    readonly readOnly: boolean;
    readonly onFind: (find: EditorFind) => M;
    readonly onStep: (action: EditorAction) => M;
    readonly onClose: M;
  },
) => {
  const { find, matches, readOnly } = options;
  const replacing = find.replacing && !readOnly;
  const act = (action: FindAction): M => {
    switch (action) {
      case "close":
        return options.onClose;
      case "toggleReplace":
        return options.onFind({ ...find, replacing: !replacing });
      case "toggleCase":
        return options.onFind({ ...find, caseSensitive: !find.caseSensitive });
      case "toggleRegexp":
        return options.onFind({ ...find, regexp: !find.regexp });
      case "next":
      case "previous":
      case "replace":
      case "replaceAll":
        return options.onStep(action);
    }
  };
  const press = (field: "find" | "replace") => (stroke: Keystroke) => {
    const action = findKeyAction(stroke, field);
    return action === null || (readOnly && action === "toggleReplace") ? undefined : act(action);
  };
  const button = (
    label: string,
    icon: IconName,
    action: FindAction,
    extra: { readonly pressed?: boolean; readonly className?: string; readonly look?: string } = {},
  ) =>
    Button(h, {
      variant: "ghost",
      size: "toolbar-icon",
      label,
      className: cn(
        "text-muted-foreground hover:text-foreground aria-pressed:text-foreground aria-[pressed=true]:border-ring/60 aria-[pressed=true]:bg-accent",
        extra.className,
      ),
      ...(extra.pressed === undefined ? {} : { pressed: extra.pressed }),
      onPress: act(action),
      children: [Icon(h, icon, extra.look)],
    });
  const status = find.search === "" || matches === null ? null : matches;
  return h.div
    .key("find")
    .class(
      "order-first flex shrink-0 flex-col border-b bg-popover p-1.5 font-sans text-popover-foreground phone:sticky phone:top-screen phone:z-10",
    )
    .attrs({ role: "search", "aria-label": "Find in text" })
    .on("keydown", press("find"), { preventDefault: true })
    .children(
      h.div.class("flex flex-wrap items-center gap-1 phone:gap-x-0").children(
        h.div.class("relative min-w-0 flex-1 @max-md:basis-full").children(
          Input(h, {
            element: h.input
              .class(cn(INPUT, FIELD, "w-full pr-18"))
              .attrs({
                "aria-label": "Find",
                placeholder: "Find",
                autocomplete: "off",
                spellcheck: "false",
              })
              .onMount(FocusOnOpen()),
            props: { value: find.search },
            onUpdate: ({ value }) => options.onFind({ ...find, search: value }),
          }),
          status === null
            ? null
            : h.span
                .class(
                  "pointer-events-none absolute inset-y-0 right-2 flex items-center text-2xs text-muted-foreground tabular-nums",
                  status.invalid && "text-destructive-foreground",
                )
                .attr("aria-live", "polite")
                .children(describeMatches(status)),
        ),
        h.div
          .class("flex shrink-0 toolbar-icons items-center @max-md:w-full")
          .onMount(KeepsFocus())
          .children(
            readOnly
              ? null
              : button(
                  replacing ? "Hide replace" : "Show replace",
                  "chevronRight",
                  "toggleReplace",
                  {
                    look: cn(
                      "duration-200 ease-panel motion-safe:transition-transform",
                      replacing && "rotate-90",
                    ),
                  },
                ),
            button("Match case", "caseSensitive", "toggleCase", { pressed: find.caseSensitive }),
            button("Regular expression", "regex", "toggleRegexp", { pressed: find.regexp }),
            button("Previous match", "arrowUp", "previous", { className: "@max-md:ml-auto" }),
            button("Next match", "arrowDown", "next"),
            button("Close", "close", "close"),
          ),
      ),
      replacing
        ? h.div
            .key("replace")
            .class("flex items-center gap-1 py-1")
            .on("keydown", press("replace"), { preventDefault: true })
            .children(
              Input(h, {
                element: h.input.class(cn(INPUT, FIELD, "flex-1")).attrs({
                  "aria-label": "Replace",
                  placeholder: "Replace",
                  autocomplete: "off",
                  spellcheck: "false",
                }),
                props: { value: find.replace },
                onUpdate: ({ value }) => options.onFind({ ...find, replace: value }),
              }),
              Button(h, {
                variant: "ghost",
                size: "toolbar",
                onPress: options.onStep("replace"),
                children: ["Replace"],
              }),
              Button(h, {
                variant: "ghost",
                size: "toolbar",
                onPress: options.onStep("replaceAll"),
                children: ["All"],
              }),
            )
        : null,
    );
};
