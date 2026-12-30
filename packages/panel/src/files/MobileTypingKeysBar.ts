import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { Button } from "../ui/Button.ts";
import { Icon } from "../ui/Icons.ts";
import { KeepsFocus } from "../ui/keepsFocus.ts";
import { languageOf } from "./codeMirrorLanguages.ts";
import type { EditorAction } from "./editorProtocol.ts";

const COMMON = ["{", "}", "[", "]", "=", ":", '"', "/", "-", "_"];

const FIRST: Readonly<Record<string, ReadonlyArray<string>>> = {
  YAML: [":", "-", "#", '"'],
  Properties: ["=", "#", ":", "-", "_"],
  TOML: ["=", '"', "[", "]", "#"],
  JSON: ["{", "}", "[", "]", '"', ":", ","],
  Shell: ["$", "/", "|", '"', "-", "=", "&"],
  Dockerfile: ["$", "/", '"', "-", "=", "\\", "&"],
  Caddyfile: ["{", "}", "@", "/", "*", ":", "#"],
  Alloy: ["{", "}", '"', "=", ".", "[", "]", "(", ")", ",", "/"],
  Nginx: ["{", "}", ";", "/", "$"],
  XML: ["<", ">", "/", "=", '"'],
  HTML: ["<", ">", "/", "=", '"'],
  Markdown: ["#", "-", "*", "`", "[", "]"],
};

const CODE = ["{", "}", "(", ")", "=", '"', ";", "/"];
const TEXT = [":", "-", "#", '"', "=", "/"];

export const mobileTypingKeysFor = (path: string): ReadonlyArray<string> => {
  const language = languageOf(path)?.name;
  const first = language === undefined ? TEXT : (FIRST[language] ?? CODE);
  return [...first, ...COMMON.filter((key) => !first.includes(key))];
};

export const MobileTypingKeysBar = <M, const S extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly path: string;
    readonly history: { readonly undo: boolean; readonly redo: boolean };
    readonly onStep: (action: EditorAction, text?: string) => M;
    readonly save: S;
  },
) => {
  const command = (action: "undo" | "redo" | "indent" | "outdent", label: string, idle = false) =>
    Button(h, {
      variant: "ghost",
      size: "icon",
      label,
      disabled: idle,
      className: "shrink-0",
      onPress: options.onStep(action),
      children: [Icon(h, action, "size-4.5")],
    });
  return h.div
    .key("typing-keys")
    .class("flex shrink-0 items-center gap-2 border-t bg-card py-1.5 pr-2 pl-1")
    .attrs({
      role: "toolbar",
      "aria-label": "Typing keys",
      "data-chrome-bar": "",
      "data-typing-bar": "",
    })
    .onMount(KeepsFocus())
    .children(
      h.div
        .class(
          "-my-1.5 no-scrollbar flex min-w-0 flex-1 items-center gap-3 overflow-x-auto overscroll-x-contain px-1.5 py-1.5",
        )
        .children(
          command("undo", "Undo", !options.history.undo),
          command("redo", "Redo", !options.history.redo),
          command("indent", "Indent"),
          mobileTypingKeysFor(options.path).map((key) =>
            Button(h, {
              variant: "secondary",
              size: "icon",
              label: `Insert ${key}`,
              className: "shrink-0 font-mono text-base",
              onPress: options.onStep("type", key),
              children: [key],
            }),
          ),
          command("outdent", "Outdent"),
        ),
      options.save,
    );
};
