import { useRef, type RefObject } from "react";

import { ViewToggle } from "../console/LogView.tsx";
import { useShell } from "../navigation/shell.ts";
import type { CodeHandle } from "../ui/CodeMirrorEditor.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Menu, type MenuEntry } from "../ui/Menu.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import { useFlag } from "../ui/useFlag.ts";

export interface CodeView {
  readonly ref: RefObject<CodeHandle | null>;
  readonly wrap: boolean;
  readonly toggleWrap: () => void;
  /** What the file's menu offers for the text on screen. */
  readonly entries: ReadonlyArray<MenuEntry>;
}

/** Whether this browser pinned the file, saved per browser. */
export interface Pin {
  readonly pinned: boolean;
  readonly onToggle: () => void;
}

/** How this browser shows a file's text: unwrapped unless turned on, remembered for every file. */
export const useCodeView = (): CodeView => {
  const ref = useRef<CodeHandle>(null);
  const [wrap, toggleWrap] = useFlag("alloco_files_wrap", false);
  return {
    ref,
    wrap,
    toggleWrap,
    entries: [
      {
        key: "find",
        label: "Find in file",
        icon: "search",
        group: "view",
        onSelect: () => ref.current?.find(),
      },
    ],
  };
};

const pinLabel = (pinned: boolean) => (pinned ? "Unpin file" : "Pin file");

function PinButton({ pinned, onToggle }: Pin) {
  const label = pinLabel(pinned);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="toolbar-icon"
            variant="ghost"
            aria-label={label}
            aria-pressed={pinned}
            className={pinned ? "text-foreground" : "text-muted-foreground"}
            onClick={onToggle}
          />
        }
      >
        <Icon name={pinned ? "pinOff" : "pin"} />
      </TooltipTrigger>
      <TooltipContent>{label}. Saved in this browser.</TooltipContent>
    </Tooltip>
  );
}

/**
 * The file's actions, with the wrap toggle in sight just before them while text is shown.
 * A phone keeps the filename's room: Pin moves into the menu, the wrap toggle stays.
 */
export function FileMenu({
  entries,
  text = null,
  pin = null,
}: {
  readonly entries: ReadonlyArray<MenuEntry>;
  readonly text?: CodeView | null;
  readonly pin?: Pin | null | undefined;
}) {
  const mobile = useShell() === "phone";
  const pinned: ReadonlyArray<MenuEntry> =
    pin === null || !mobile
      ? []
      : [
          {
            key: "pin",
            label: pinLabel(pin.pinned),
            icon: pin.pinned ? "pinOff" : "pin",
            group: "pin",
            onSelect: pin.onToggle,
          },
        ];
  const all = [...pinned, ...entries];
  return (
    <>
      {pin === null || mobile ? null : <PinButton {...pin} />}
      {text === null ? null : (
        <ViewToggle pressed={text.wrap} label="Wrap long lines" onToggle={text.toggleWrap}>
          <Icon name="wrap" />
        </ViewToggle>
      )}
      {all.length === 0 ? null : (
        <Menu label="More file actions" align="end" toolbar entries={all} />
      )}
    </>
  );
}
