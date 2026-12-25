import { BuiltInRoles } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { cn } from "./cn.ts";
import { Icon, type IconName } from "./Icons.ts";

const GLYPHS: ReadonlyMap<string, IconName | "gamepad" | "terminal"> = new Map([
  [BuiltInRoles.OWNER_ROLE_ID, "crown"],
  [BuiltInRoles.HOST_ROLE_ID, "gamepad"],
  [BuiltInRoles.MAINTAINER_ROLE_ID, "wrench"],
  [BuiltInRoles.OPERATOR_ROLE_ID, "terminal"],
  [BuiltInRoles.VIEWER_ROLE_ID, "eye"],
  [BuiltInRoles.NODE_ADMIN_ROLE_ID, "shieldCheck"],
  [BuiltInRoles.NODE_OPERATOR_ROLE_ID, "terminal"],
  [BuiltInRoles.NODE_VIEWER_ROLE_ID, "eye"],
]);

export const RoleGlyph = <M>(h: Html.H<M>, roleId: string, className?: string) => {
  const glyph = GLYPHS.get(roleId) ?? "shieldHalf";
  const look = cn(
    "size-3.5",
    roleId === BuiltInRoles.OWNER_ROLE_ID ? "text-chart-1" : "text-muted-foreground",
    className,
  );
  return glyph === "gamepad" || glyph === "terminal" ? Icon(h, glyph, look) : Icon(h, glyph, look);
};
