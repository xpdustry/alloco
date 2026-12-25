import { Access } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { Badge } from "../ui/Badge.ts";
import { cn } from "../ui/cn.ts";
import { Icon } from "../ui/Icons.ts";
import { RoleGlyph } from "../ui/RoleGlyph.ts";
import { type ScopeChoices, scopePhrase } from "./scopeChoices.ts";

export const scopeIcon = (scope: Access.Scope) => {
  if (scope === Access.NODE_SCOPE) return "server";
  return scope.startsWith("unit:") ? "box" : "folder";
};

export const InviteScopeList = <M>(
  h: Html.H<M>,
  scopes: ReadonlyArray<Access.Scope>,
  choices: ScopeChoices,
  className?: string,
) =>
  h.ul
    .class(cn("flex flex-wrap gap-1.5", className))
    .attr("aria-label", "Affected scopes")
    .children(
      scopes.map((scope) =>
        h.li
          .key(scope)
          .class("max-w-full")
          .children(
            Badge(h, {
              variant: "outline",
              className:
                "h-auto max-w-full gap-1 py-0.5 font-normal wrap-anywhere whitespace-normal",
            }).children(
              Icon(h, scopeIcon(scope), "size-3 text-muted-foreground"),
              scopePhrase(scope, choices),
            ),
          ),
      ),
    );

export const InviteHeadline = <M>(
  h: Html.H<M>,
  options: {
    readonly roleId: string;
    readonly roleName: string;
    readonly scopes: ReadonlyArray<Access.Scope>;
    readonly choices: ScopeChoices;
  },
) => {
  const { roleId, roleName, scopes, choices } = options;
  const [first] = scopes;
  return h.div.class("flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-sm").children(
    RoleGlyph(h, roleId),
    h.span.class("min-w-0 truncate font-medium").children(roleName),
    scopes.length === 1 && first !== undefined
      ? [
          h.span.key("on").class("shrink-0 text-muted-foreground").children(" on "),
          h.span
            .key("scope")
            .class("min-w-0 truncate text-foreground/90")
            .children(
              choices.choices.find(({ scope }) => scope === first)?.name ??
                scopePhrase(first, choices),
            ),
        ]
      : h.span.class("shrink-0 text-muted-foreground").children(`on ${scopes.length} scopes`),
  );
};
