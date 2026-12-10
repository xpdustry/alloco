import { MoreHorizontal, Palette, Pencil, Pin, PinOff, Plus } from "lucide-react";
import { useState, type ReactElement } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { navigate, paths } from "../navigation/router.ts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/shadcn/dropdown-menu.tsx";
import { IconPicker } from "./IconPicker.tsx";
import type { Look } from "./look.ts";
import { RenameProjectDialog } from "./ProjectDialogs.tsx";

export function ProjectMenu({
  org,
  project,
  look,
  pinned,
  onTogglePin,
  trigger,
  side,
  align = "end",
  includeNewServer = true,
  onNavigate,
  onPickIcon,
}: {
  readonly org: string;
  readonly project: Schemas["Project"];
  readonly look: Look;
  readonly pinned: boolean;
  readonly onTogglePin: () => void;
  readonly trigger: ReactElement;
  readonly side?: "top" | "right" | "bottom" | "left";
  readonly align?: "start" | "center" | "end";
  readonly includeNewServer?: boolean;
  readonly onNavigate?: () => void;
  readonly onPickIcon?: () => void;
}) {
  const create = useCapability({ action: "unit.create", targets: { project: project.id } });
  const rename = useCapability({ action: "project.update", targets: { project: project.id } });
  const [renaming, setRenaming] = useState(false);
  const [picking, setPicking] = useState(false);
  const addServer = includeNewServer && create.allowed;
  const openIcon = onPickIcon ?? (() => setPicking(true));
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger render={trigger}>
          <MoreHorizontal />
        </DropdownMenuTrigger>
        <DropdownMenuContent side={side} align={align} className="w-auto min-w-44">
          <DropdownMenuItem onClick={onTogglePin}>
            {pinned ? <PinOff /> : <Pin />}
            {pinned ? "Unpin from sidebar" : "Pin to sidebar"}
          </DropdownMenuItem>
          {addServer ? (
            <DropdownMenuItem
              onClick={() => {
                onNavigate?.();
                navigate(paths.newServer(org, project.id));
              }}
            >
              <Plus />
              New server
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuSeparator />
          {rename.allowed ? (
            <DropdownMenuItem onClick={() => setRenaming(true)}>
              <Pencil />
              Rename
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem onClick={openIcon}>
            <Palette />
            Change icon…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {renaming ? (
        <RenameProjectDialog project={project} onClose={() => setRenaming(false)} />
      ) : null}
      {onPickIcon === undefined && picking ? (
        <IconPicker
          project={project.id}
          name={project.name}
          look={look}
          onClose={() => setPicking(false)}
        />
      ) : null}
    </>
  );
}
