import { MoreHorizontal, Palette, Pin, PinOff, Plus } from "lucide-react";
import type { ReactElement } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { navigate, paths } from "../navigation/router.ts";
import { useShell } from "../navigation/shell.ts";
import { useShellDialog } from "../navigation/ShellDialogs.tsx";
import { Button } from "../ui/Button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/shadcn/dropdown-menu.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";

/** Pinning puts a project first in Fleet, and in the desktop's sidebar. */
const pinLabel = (pinned: boolean, phone: boolean) => {
  if (phone) return pinned ? "Unpin" : "Pin to top";
  return pinned ? "Unpin from sidebar" : "Pin to sidebar";
};

/** The menu's actions as buttons on a sidebar row; an action the person may not take is `null`. */
function SidebarShortcuts({
  project,
  pinned,
  onTogglePin,
  onCustomize,
  onNewServer,
}: {
  readonly project: Schemas["Project"];
  readonly pinned: boolean;
  readonly onTogglePin: () => void;
  readonly onCustomize: (() => void) | null;
  readonly onNewServer: (() => void) | null;
}) {
  const PinIcon = pinned ? PinOff : Pin;
  return (
    <div
      data-project-shortcuts=""
      className="absolute inset-y-0 right-1 hidden items-center gap-0.5 text-muted-foreground group-data-[collapsible=icon]:hidden"
    >
      <Tooltip content={pinLabel(pinned, false)}>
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
      {onCustomize ? (
        <Tooltip content="Customize project">
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={`Customize ${project.name}`}
            aria-haspopup="dialog"
            onClick={onCustomize}
          >
            <Palette />
          </Button>
        </Tooltip>
      ) : null}
      {onNewServer ? (
        <Tooltip content="New server">
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={`New server in ${project.name}`}
            onClick={onNewServer}
          >
            <Plus />
          </Button>
        </Tooltip>
      ) : null}
    </div>
  );
}

export function ProjectMenu({
  org,
  project,
  pinned,
  onTogglePin,
  trigger,
  side,
  align = "end",
  includeNewServer = true,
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
  readonly sidebar?: boolean;
}) {
  const create = useCapability({ action: "unit.create", targets: { project: project.id } });
  const update = useCapability({ action: "project.update", targets: { project: project.id } });
  const openDialog = useShellDialog();
  const phone = useShell() === "phone";
  const customize = update.allowed
    ? () => openDialog({ kind: "customize-project", org, project })
    : null;
  const newServer =
    includeNewServer && create.allowed ? () => navigate(paths.newServer(org, project.id)) : null;
  const PinIcon = pinned ? PinOff : Pin;
  return (
    <>
      {sidebar ? (
        <SidebarShortcuts
          project={project}
          pinned={pinned}
          onTogglePin={onTogglePin}
          onCustomize={customize}
          onNewServer={newServer}
        />
      ) : null}
      <DropdownMenu>
        <DropdownMenuTrigger render={trigger}>
          <MoreHorizontal />
        </DropdownMenuTrigger>
        <DropdownMenuContent side={side} align={align} className="w-auto min-w-44">
          <DropdownMenuItem onClick={onTogglePin}>
            <PinIcon />
            {pinLabel(pinned, phone)}
          </DropdownMenuItem>
          {newServer ? (
            <DropdownMenuItem onClick={newServer}>
              <Plus />
              New server
            </DropdownMenuItem>
          ) : null}
          {customize ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={customize}>
                <Palette />
                Customize…
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}
