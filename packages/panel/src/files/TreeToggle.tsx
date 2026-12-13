import { FolderTree, PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { useState } from "react";

import { Button } from "../ui/shadcn/button.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";

const KEY = "alloco:files:tree";

const storedShown = () => {
  try {
    return globalThis.localStorage.getItem(KEY) !== "hidden";
  } catch {
    return true;
  }
};

const storeShown = (shown: boolean) => {
  try {
    globalThis.localStorage.setItem(KEY, shown ? "shown" : "hidden");
  } catch {}
};

export const useTreeShown = () => {
  const [shown, setShown] = useState(storedShown);
  return {
    shown,
    toggle: () => {
      storeShown(!shown);
      setShown(!shown);
    },
  };
};

export function TreeToggle({
  shown,
  onBack,
  onToggle,
}: {
  readonly shown: boolean;
  readonly onBack: () => void;
  readonly onToggle: () => void;
}) {
  const label = shown ? "Hide file tree" : "Show file tree";
  return (
    <>
      <Button
        variant="ghost"
        size="icon-sm"
        className="max-md:size-10 @xl/files:hidden"
        aria-label="Show file tree"
        onClick={onBack}
      >
        <FolderTree />
      </Button>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              className="@max-xl/files:hidden"
              aria-label={label}
              onClick={onToggle}
            />
          }
        >
          {shown ? <PanelLeftClose /> : <PanelLeftOpen />}
        </TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
    </>
  );
}
