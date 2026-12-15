import { BuiltInRoles } from "@alloco/contract/pure";
import {
  Box,
  Folder,
  Info,
  Crown,
  Eye,
  Gamepad2,
  ShieldCheck,
  ShieldHalf,
  Terminal,
  type LucideIcon,
} from "lucide-react";
import { createElement } from "react";

import type { Schemas } from "../api/client.ts";
import { cn } from "../ui/cn.ts";
import { Icon } from "../ui/Icons.tsx";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "../ui/shadcn/popover.tsx";
import { categoriesOf, LEVEL_LABELS, roleOf, permissionDetail } from "./grid.ts";
import { ScopeName } from "./ScopeName.tsx";

const ICONS: ReadonlyMap<string, LucideIcon> = new Map([
  [BuiltInRoles.OWNER_ROLE_ID, Crown],
  [BuiltInRoles.HOST_ROLE_ID, Gamepad2],
  [BuiltInRoles.OPERATOR_ROLE_ID, Terminal],
  [BuiltInRoles.VIEWER_ROLE_ID, Eye],
  [BuiltInRoles.NODE_ADMIN_ROLE_ID, ShieldCheck],
  [BuiltInRoles.NODE_OPERATOR_ROLE_ID, Terminal],
  [BuiltInRoles.NODE_VIEWER_ROLE_ID, Eye],
]);

export const roleIcon = (id: string) => ICONS.get(id) ?? ShieldHalf;

export function RoleIcon({ id, className }: { readonly id: string; readonly className: string }) {
  return createElement(roleIcon(id), { "aria-hidden": true, className });
}

export function RoleDetails({
  levels,
  scope,
}: {
  readonly levels: Schemas["Levels"];
  readonly scope: string;
}) {
  const categories = categoriesOf(scope);
  return (
    <>
      <dl className="divide-y divide-border/60 text-xs">
        {categories.map(({ id, icon, label }) => {
          const level = levels[id];
          return (
            <div key={id} className="grid gap-0.5 py-2">
              <dt className="flex items-center gap-1.5 font-medium">
                <Icon name={icon} className="size-3.5 text-muted-foreground" />
                {label}
                <span
                  className={cn(
                    "ml-auto text-2xs",
                    level === "none" || level === "read"
                      ? "text-muted-foreground"
                      : "text-foreground",
                    level === "full" && "font-semibold",
                  )}
                >
                  {LEVEL_LABELS[level]}
                </span>
              </dt>
              {level === "none" ? null : (
                <dd className="pl-5 text-pretty text-muted-foreground">
                  {permissionDetail(scope, id, level)}
                </dd>
              )}
            </div>
          );
        })}
      </dl>
      {(levels.config === "none" || levels.config === "read") &&
      (levels.console === "write" || levels.data === "write" || levels.data === "full") ? (
        <p className="border-t py-2 text-xs text-pretty text-warning">
          {levels.console === "write" ? "Console commands" : "File edits"} can expose server
          secrets.
        </p>
      ) : null}
    </>
  );
}

interface GrantPlace {
  readonly org: string;
  readonly scope: string;
  readonly direct: boolean;
}

function GrantScope({ org, scope, direct }: GrantPlace) {
  const server = scope.startsWith("unit:");
  if (direct) return <span>on this {server ? "server" : "project"}</span>;
  if (scope === `org:${org}`) return <span>in this organisation</span>;
  const Glyph = server ? Box : Folder;
  return (
    <span className="inline-flex min-w-0 items-center gap-1">
      on <Glyph aria-hidden className="size-3.5 shrink-0" />
      <span className="sr-only">{server ? "server" : "project"} </span>
      <ScopeName org={org} scope={scope} plain />
    </span>
  );
}

export function RoleBadge({
  org,
  roleId,
  roles,
  scope,
  direct,
}: GrantPlace & {
  readonly roleId: string;
  readonly roles: ReadonlyArray<Schemas["Role"]> | undefined;
}) {
  const role = roleOf(roles, roleId);
  const label = (
    <>
      <RoleIcon
        id={roleId}
        className={cn(
          "size-3.5 shrink-0",
          roleId === BuiltInRoles.OWNER_ROLE_ID ? "text-chart-1" : "text-muted-foreground",
        )}
      />
      <span className="relative max-w-2/5 min-w-0 shrink-0 truncate font-medium text-foreground">
        {role && <span className="sr-only">View </span>}
        {role?.name ?? "Custom role"}
        {role && <span className="sr-only"> permissions </span>}
      </span>
      <GrantScope org={org} scope={scope} direct={direct} />
    </>
  );
  const chip =
    "inline-flex min-h-7 min-w-0 max-w-full items-center gap-1 rounded-lg border border-border/60 bg-muted/35 px-2 py-1 text-left text-xs text-muted-foreground @sm:gap-1.5";
  if (!role) return <span className={chip}>{label}</span>;
  return (
    <Popover>
      <PopoverTrigger
        className={cn(
          chip,
          "touch-target focus-ring hover:bg-muted aria-expanded:bg-muted pointer-coarse:min-h-10",
        )}
      >
        {label}
        <Info aria-hidden className="hidden size-3 shrink-0 @sm:block" />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 max-w-(--available-width)">
        <PopoverTitle className="px-3 pt-2.5 text-sm wrap-anywhere">
          {role.name} permissions
        </PopoverTitle>
        <div className="border-b px-3 pt-0.5 pb-2 text-xs text-muted-foreground">
          <ScopeName scope={scope} org={org} wrap />
        </div>
        <div className="min-h-0 overflow-y-auto px-3 py-0.5">
          <RoleDetails levels={role.levels} scope={scope} />
        </div>
      </PopoverContent>
    </Popover>
  );
}
