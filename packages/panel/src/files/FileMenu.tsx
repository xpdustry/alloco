import { useRef, type RefObject } from "react";

import { ViewToggle } from "../console/LogView.tsx";
import type { CodeHandle } from "../ui/CodeMirrorEditor.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Menu, type MenuEntry } from "../ui/Menu.tsx";
import { useIsMobile } from "../ui/shadcn/sidebar.tsx";
import { useFlag } from "../ui/useFlag.ts";

export interface CodeView {
  readonly ref: RefObject<CodeHandle | null>;
  readonly wrap: boolean;
  readonly toggleWrap: () => void;
  /** Whether wrapping is toggled beside the menu rather than in it. */
  readonly toggled: boolean;
  /** What the file's menu offers for the text on screen. */
  readonly entries: ReadonlyArray<MenuEntry>;
}

/**
 * How this browser shows a file's text: wrapped unless turned off, remembered for every file.
 * A phone header has no room for the toggle beside the path, so its menu holds it.
 */
export const useCodeView = (): CodeView => {
  const ref = useRef<CodeHandle>(null);
  const [wrap, toggleWrap] = useFlag("alloco_files_wrap", true);
  const toggled = !useIsMobile();
  return {
    ref,
    wrap,
    toggleWrap,
    toggled,
    entries: [
      {
        key: "find",
        label: "Find in file",
        icon: "search",
        group: "view",
        onSelect: () => ref.current?.find(),
      },
      ...(toggled
        ? []
        : [
            {
              key: "wrap",
              label: "Wrap long lines",
              icon: "wrap",
              group: "view",
              checked: wrap,
              onSelect: toggleWrap,
            } satisfies MenuEntry,
          ]),
    ],
  };
};

/** The file's actions, with the wrap toggle in sight just before them while text is shown. */
export function FileMenu({
  entries,
  text = null,
}: {
  readonly entries: ReadonlyArray<MenuEntry>;
  readonly text?: CodeView | null;
}) {
  return (
    <>
      {text === null || !text.toggled ? null : (
        <ViewToggle pressed={text.wrap} label="Wrap long lines" onToggle={text.toggleWrap}>
          <Icon name="wrap" />
        </ViewToggle>
      )}
      {entries.length === 0 ? null : (
        <Menu label="More file actions" align="end" toolbar entries={entries} />
      )}
    </>
  );
}
