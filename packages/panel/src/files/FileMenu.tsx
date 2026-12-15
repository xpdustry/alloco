import { useRef, type RefObject } from "react";

import type { CodeHandle } from "../ui/CodeMirrorEditor.tsx";
import { Menu, type MenuEntry } from "../ui/Menu.tsx";
import { useFlag } from "../ui/useFlag.ts";

export interface CodeView {
  readonly ref: RefObject<CodeHandle | null>;
  readonly wrap: boolean;
  /** What the file's menu offers for the text on screen. */
  readonly entries: ReadonlyArray<MenuEntry>;
}

/** How this browser shows a file's text: wrapped or not, remembered for every file. */
export const useCodeView = (): CodeView => {
  const ref = useRef<CodeHandle>(null);
  const [wrap, toggleWrap] = useFlag("alloco:files:wrap", false);
  return {
    ref,
    wrap,
    entries: [
      {
        key: "find",
        label: "Find in file",
        icon: "search",
        group: "view",
        onSelect: () => ref.current?.find(),
      },
      {
        key: "wrap",
        label: "Wrap long lines",
        icon: "wrap",
        group: "view",
        checked: wrap,
        onSelect: toggleWrap,
      },
    ],
  };
};

export function FileMenu({ entries }: { readonly entries: ReadonlyArray<MenuEntry> }) {
  return entries.length === 0 ? null : (
    <Menu label="More file actions" align="end" toolbar entries={entries} />
  );
}
