import { MoreHorizontal, Palette, Pin, PinOff, Plus } from "lucide-react";
import { useState, type ReactElement } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { navigate, paths } from "../navigation/router.ts";
import { Button } from "../ui/Button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/shadcn/dropdown-menu.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { CustomizeProjectDialog } from "./CustomizeProjectDialog.tsx";

export function ProjectMenu({
  org,
  project,
  pinned,
  onTogglePin,
  trigger,
  side,
  align = "end",
  includeNewServer = true,
  onNavigate,
  onCustomize,
  sidebar = false,
}: {
  readonly org: string;
  readonly project: Schemas["Project"];
  readonly pinned: boolean;
  readonly onTogglePin: () => void;
  readonly trigger: ReactElement;
  readonly side?: "top" | "right" | "bottom" | "left";
  readonly align?: "start" | "center" | "end";
  readonly includeNewServer?: boolean;
  readonly onNavigate?: () => void;
  readonly onCustomize?: () => void;
  readonly sidebar?: boolean;
}) {
  const create = useCapability({ action: "unit.create", targets: { project: project.id } });
  const [customizing, setCustomizing] = useState(false);
  const addServer = includeNewServer && create.allowed;
  const customize = onCustomize ?? (() => setCustomizing(true));
  const newServer = () => {
    onNavigate?.();
    navigate(paths.newServer(org, project.id));
  };
  const pin = pinned ? "Unpin from sidebar" : "Pin to sidebar";
  const PinIcon = pinned ? PinOff : Pin;
  return (
    <>
      {sidebar ? (
        <div
          data-project-shortcuts=""
          className="absolute inset-y-0 right-1 hidden items-center gap-0.5 text-muted-foreground group-data-[collapsible=icon]:hidden"
        >
          <Tooltip content={pin}>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={
                pinned ? `Unpin ${project.name} from sidebar` : `Pin ${project.name} to sidebar`
              }
              onClick={onTogglePin}
            >
              <PinIcon />
            </Button>
          </Tooltip>
          <Tooltip content="Customize project">
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={`Customize ${project.name}`}
              aria-haspopup="dialog"
              onClick={customize}
            >
              <Palette />
            </Button>
          </Tooltip>
          {addServer ? (
            <Tooltip content="New server">
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={`New server in ${project.name}`}
                onClick={newServer}
              >
                <Plus />
              </Button>
            </Tooltip>
          ) : null}
        </div>
      ) : null}
      <DropdownMenu>
        <DropdownMenuTrigger render={trigger}>
          <MoreHorizontal />
        </DropdownMenuTrigger>
        <DropdownMenuContent side={side} align={align} className="w-auto min-w-44">
          <DropdownMenuItem onClick={onTogglePin}>
            <PinIcon />
            {pin}
          </DropdownMenuItem>
          {addServer ? (
            <DropdownMenuItem onClick={newServer}>
              <Plus />
              New server
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={customize}>
            <Palette />
            Customize…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {customizing ? (
        <CustomizeProjectDialog project={project} onClose={() => setCustomizing(false)} />
      ) : null}
    </>
  );
}
