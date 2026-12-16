import { FolderTree, PanelLeftClose, PanelLeftOpen } from "lucide-react";

import { Button } from "../ui/shadcn/button.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";

/** Hides the explorer beside the file on wide screens. Narrow screens go back to it instead. */
export function HideExplorer({ onHide }: { readonly onHide: () => void }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            className="@max-xl/files:hidden"
            aria-label="Hide explorer"
            data-explorer-toggle="hide"
            onClick={onHide}
          />
        }
      >
        <PanelLeftClose />
      </TooltipTrigger>
      <TooltipContent>Hide explorer</TooltipContent>
    </Tooltip>
  );
}

/** The way back to the explorer from the file or folder pane's header. */
export function TreeToggle({
  shown,
  onBack,
  onShow,
}: {
  readonly shown: boolean;
  readonly onBack: () => void;
  readonly onShow: () => void;
}) {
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
      {shown ? null : (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="toolbar-icon"
                className="@max-xl/files:hidden"
                aria-label="Show explorer"
                data-explorer-toggle="show"
                onClick={onShow}
              />
            }
          >
            <PanelLeftOpen />
          </TooltipTrigger>
          <TooltipContent>Show explorer</TooltipContent>
        </Tooltip>
      )}
    </>
  );
}
