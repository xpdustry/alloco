import { FolderTree, PanelLeftClose, PanelLeftOpen } from "lucide-react";

import { Button } from "../ui/shadcn/button.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";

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
        size="toolbar-icon"
        className="@xl/files:hidden"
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
              size="toolbar-icon"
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
