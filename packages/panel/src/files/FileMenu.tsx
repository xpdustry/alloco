import { use, useRef, type ReactNode, type RefObject } from "react";

import { ViewToggle } from "../console/LogView.tsx";
import { useShell } from "../navigation/shell.ts";
import type { CodeHandle } from "../ui/CodeMirrorEditor.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Menu, type MenuEntry } from "../ui/Menu.tsx";
import { ROUND } from "../ui/ScreenHeader.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import { useFlag } from "../ui/useFlag.ts";
import { FileScreen } from "./fileScreen.ts";

export interface CodeView {
  readonly ref: RefObject<CodeHandle | null>;
  readonly wrap: boolean;
  readonly toggleWrap: () => void;
}

/** Whether this browser pinned the file, saved per browser. */
export interface Pin {
  readonly pinned: boolean;
  readonly onToggle: () => void;
}

/**
 * How this browser shows a file's text, remembered for every file. Until someone chooses, a phone
 * wraps long lines, which it shows a third of, and the desktop does not.
 */
export const useCodeView = (): CodeView => {
  const ref = useRef<CodeHandle>(null);
  const [wrap, toggleWrap] = useFlag("alloco_files_wrap", useShell() === "phone");
  return { ref, wrap, toggleWrap };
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

interface FileMenuProps {
  readonly entries: ReadonlyArray<MenuEntry>;
  readonly text?: CodeView | null;
  /** What Find looks through. */
  readonly find?: string;
  readonly pin?: Pin | null | undefined;
}

const findEntry = (text: CodeView, label: string): MenuEntry => ({
  key: "find",
  label,
  icon: "search",
  group: "view",
  onSelect: () => text.ref.current?.find(),
});

function DeskMenu({ entries, text = null, find = "Find in file", pin = null }: FileMenuProps) {
  const all = [...(text === null ? [] : [findEntry(text, find)]), ...entries];
  return (
    <>
      {pin === null ? null : <PinButton {...pin} />}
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

/** Two round buttons at most: the one that matters more, Find in a text, and a menu of the rest. */
function PhoneMenu({
  entries,
  text = null,
  find = "Find in file",
  pin = null,
  first,
}: FileMenuProps & { readonly first?: ReactNode }) {
  const screen = use(FileScreen);
  const all: ReadonlyArray<MenuEntry> = [
    ...(text === null || first === undefined ? [] : [findEntry(text, find)]),
    ...(text === null
      ? []
      : [
          {
            key: "wrap",
            label: "Wrap long lines",
            icon: "wrap",
            group: "view",
            checked: text.wrap,
            onSelect: text.toggleWrap,
          } as const,
        ]),
    ...entries,
    ...(pin === null
      ? []
      : [
          {
            key: "pin",
            label: pinLabel(pin.pinned),
            icon: pin.pinned ? "pinOff" : "pin",
            group: "place",
            onSelect: pin.onToggle,
          } as const,
        ]),
    ...(screen === null
      ? []
      : [
          {
            key: "tree",
            label: "Show file tree",
            icon: "tree",
            group: "place",
            onSelect: screen.onTree,
          } as const,
        ]),
  ];
  return (
    <>
      {first === undefined && text !== null ? (
        <Button
          size="icon"
          variant="outline"
          className={ROUND}
          aria-label={find}
          onClick={() => text.ref.current?.find()}
        >
          <Icon name="search" />
        </Button>
      ) : (
        first
      )}
      <Menu
        label="More file actions"
        align="end"
        trigger={<Icon name="more" />}
        className={ROUND}
        entries={all}
      />
    </>
  );
}

/** The file's actions, in its header. */
export function FileMenu({
  first,
  ...props
}: FileMenuProps & {
  /** What stands beside a phone's menu in place of Find, which then is in it. `null`: nothing does. */
  readonly first?: ReactNode;
}) {
  return useShell() === "phone" ? <PhoneMenu first={first} {...props} /> : <DeskMenu {...props} />;
}
