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
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { createElement } from "react";

import { Disclosure } from "../ui/Disclosure.tsx";
import { FoldGlyph } from "../ui/FoldGlyph.tsx";
import { PermissionOutline } from "./PermissionOutline.tsx";
import { catalogOf, homeScope, NODE_HOME } from "./roles.ts";
import { ScopeName } from "./ScopeName.tsx";

const ICONS: ReadonlyMap<string, LucideIcon> = new Map([
  [BuiltInRoles.OWNER_ROLE_ID, Crown],
  [BuiltInRoles.HOST_ROLE_ID, Gamepad2],
  [BuiltInRoles.MAINTAINER_ROLE_ID, Wrench],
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

interface HeldRole {
  readonly id: string;
  readonly permissions: ReadonlyArray<Permissions.PermissionId>;
}

/**
 * What a role holds where it is held, read-only: each group with what of it the role gives, and
 * a line on what comes with any access. Only what can work there shows and counts: permissions of
 * the node on the node alone, creating servers on a project or above. An organisation's built-in
 * held on the node lists what an organisation's can, each as what it does on the node.
 */
export function RoleHolds({
  role,
  scope,
  flush = false,
}: {
  readonly role: HeldRole;
  readonly scope: string;
  /** Without a box of its own: see `PermissionOutline`. */
  readonly flush?: boolean;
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
      scope={scope}
      flush={flush}
    />
  );
}

/** What the role picked in a form would give on `scope`, folded until asked for. */
export function RolePreview({ role, scope }: { readonly role: HeldRole; readonly scope: string }) {
  return (
    <Disclosure.Root className="rounded-lg border px-3">
      <Disclosure.Trigger className="group flex w-full items-center justify-between gap-2 py-2.5 text-sm font-medium focus-ring pointer-coarse:min-h-11">
        Permissions
        <FoldGlyph />
      </Disclosure.Trigger>
      <Disclosure.Panel className="border-t py-2">
        <RoleHolds role={role} scope={scope} flush />
      </Disclosure.Panel>
    </Disclosure.Root>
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
