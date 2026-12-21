import { BuiltInRoles, Permissions, Places } from "@alloco/contract/pure";
import {
  Box,
  Folder,
  Crown,
  Eye,
  Gamepad2,
  ShieldCheck,
  ShieldHalf,
  Terminal,
  type LucideIcon,
} from "lucide-react";
import { createElement } from "react";

import { cn } from "../ui/cn.ts";
import { PermissionOutline } from "./PermissionOutline.tsx";
import { catalogOf, homeScope, NODE_HOME } from "./roles.ts";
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

/**
 * What a role holds where it is held, read-only: each group with what of it the role gives, and
 * a line on what comes with any access. Only what can work there shows and counts: permissions of
 * the node on the node alone, creating servers on a project or above. An organisation's built-in
 * held on the node gives nothing of the node itself, so it reads as it does in an organisation.
 */
export function RoleHolds({
  role,
  scope,
  className,
}: {
  readonly role: {
    readonly id: string;
    readonly permissions: ReadonlyArray<Permissions.PermissionId>;
  };
  readonly scope: string;
  readonly className?: string;
}) {
  const at = scope === NODE_HOME ? homeScope(catalogOf(role.id, NODE_HOME)) : scope;
  const works = (id: Permissions.PermissionId) => Places.reaches(id, Places.kindOfScope(at));
  return (
    <PermissionOutline
      label="Permissions this role gives"
      held={new Set(role.permissions.filter(works))}
      elsewhere
      floor="noted"
      listed={works}
      onServer={at.startsWith("unit:")}
      className={cn("border-0", className)}
    />
  );
}

interface GrantPlace {
  readonly org: string;
  readonly scope: string;
  readonly direct: boolean;
}

/** Where something is held, as a phrase: `in this organisation`, `on <project name>`. */
export function GrantScope({ org, scope, direct }: GrantPlace) {
  if (scope === NODE_HOME) return <span>on the node</span>;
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
