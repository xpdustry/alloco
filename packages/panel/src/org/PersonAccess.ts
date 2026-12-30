import { Access, Ids, Permissions, PermissionScopes } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { RemoveMembership } from "../access/accessCommands.ts";
import { NODE_HOME, rolePath } from "../access/accessRoles.ts";
import { PermissionOutline } from "../access/PermissionOutline.ts";
import { gateOf } from "../api/accessGates.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { Button } from "../ui/Button.ts";
import { Icon } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { makeConfirmAction } from "../ui/makeConfirmAction.ts";
import { RoleGlyph } from "../ui/RoleGlyph.ts";
import { RowMenu } from "../ui/RowMenu.ts";
import {
  AccessPlace,
  grantLabel,
  grantsBringing,
  grantsOfPerson,
  grantsReaching,
  heldMoreInside,
  heldThrough,
  peopleAt,
  PLACE_KINDS,
  type PlacedGrant,
  type PlaceNames,
  placeNamesOf,
  placesHeldBy,
  type PersonWithAccess,
  roleLabel,
  scopeOfPlace,
} from "./accessByPlace.ts";
import { roleListCheck } from "./assignableRoles.ts";
import { MembershipDialog, MembershipRequest } from "./MembershipDialog.ts";

type Permission = Permissions.PermissionId;

const { definition: RemoveAccessDialog } = makeConfirmAction({
  name: "RemoveAccessDialog",
  target: Schema.Struct({
    membershipId: Ids.MembershipId,
    username: Schema.String,
    place: Schema.String,
    self: Schema.Boolean,
  }),
  describe: ({ self, username, place }) => ({
    title: self ? "Remove your access?" : `Remove ${username}?`,
    description: self
      ? `You will lose your role on ${place}.`
      : `They will lose their role on ${place}. Their account will remain active, and you can invite them again later.`,
    confirmLabel: self ? "Leave" : "Remove",
  }),
  run: ({ membershipId }) => RemoveMembership.make({ params: { membershipId } }),
  done: ({ username }) => `Access removed for ${username}`,
});

const PersonAccessMessage = UiSchema.TaggedEnum({
  ToggledWhole: { scope: Access.Scope },
  PickedAction: { membership: Access.Membership, action: Schema.String },
  ClosedDialog: {},
});
const Message = PersonAccessMessage;
type Message = typeof Message.Type;

const NOTE = "text-xs text-pretty text-muted-foreground";

const NAMED_PLACES = 3;

const placesPhrase = (places: ReadonlyArray<string>) => {
  if (places.length > NAMED_PLACES + 1)
    return `${places.slice(0, NAMED_PLACES).join(", ")} and ${places.length - NAMED_PLACES} more places`;
  return places.length < 2
    ? places.join("")
    : `${places.slice(0, -1).join(", ")} and ${places.at(-1) ?? ""}`;
};

const homeOf = (place: AccessPlace) => (place.kind === "node" ? NODE_HOME : place.org);

const editCheck = ({ membership }: PlacedGrant): Access.Check => ({
  action: "member.update",
  targets: { resource: membership.id },
});

const removeCheck = ({ membership }: PlacedGrant): Access.Check => ({
  action: "member.remove",
  targets: { resource: membership.id },
});

const isFloor = (id: Permission) => Permissions.FLOOR.includes(id);

const placeGlyph = (h: Html.H<Message>, place: AccessPlace) => {
  const look = "size-4 text-muted-foreground";
  if (place.kind === "org") return Icon(h, "building", look);
  return Icon(h, ({ node: "server", project: "folder", unit: "box" } as const)[place.kind], look);
};

const RoleName = (h: Html.H<Message>, grant: PlacedGrant, readable: boolean) => {
  const { roleId } = grant.membership;
  const name = roleLabel(grant);
  if (grant.role === null || !readable)
    return [RoleGlyph(h, roleId, "shrink-0"), h.span.class("min-w-0 wrap-anywhere").children(name)];
  return [
    Link(h, rolePath(homeOf(grant.place), roleId))
      .class(
        "group/role touch-target relative flex min-w-0 items-center gap-1.5 rounded-sm focus-ring",
      )
      .children(
        RoleGlyph(h, roleId, "shrink-0"),
        h.span
          .class("min-w-0 wrap-anywhere underline-offset-2 group-hover/role:underline")
          .children(name),
      ),
  ];
};

const PlaceHoldings = (
  h: Html.H<Message>,
  options: {
    readonly person: PersonWithAccess;
    readonly place: AccessPlace;
    readonly here: Access.Scope;
    readonly names: PlaceNames;
    readonly can: Permission | null;
    readonly last: boolean;
    readonly whole: boolean;
    readonly recipesOnly: boolean;
  },
) => {
  const { person, place, here, names, can, last, whole } = options;
  const scope = scopeOfPlace(place);
  const listed = Permissions.PERMISSION_IDS.filter(
    (id) => !isFloor(id) && PermissionScopes.reaches(id, place.kind),
  );
  const held = heldThrough(grantsOfPerson(person), place);
  const count = listed.filter((id) => held.has(id)).length;
  const sources = grantsReaching(person, place);
  const [single] = sources.length === 1 ? sources : [];
  const name = scope === here ? `this ${PLACE_KINDS[place.kind]}` : names(scope);
  const refused =
    options.recipesOnly && place.kind !== "node"
      ? [...held].filter((id) => Permissions.RECIPES_ONLY_REFUSED.has(id))
      : [];
  const more =
    scope === here
      ? heldMoreInside(person)
          .filter(
            (each) => !placesHeldBy(person, place, can).some((at) => scopeOfPlace(at) === each),
          )
          .map(names)
      : [];
  return h.div
    .key(scope)
    .class("flex flex-col gap-1.5")
    .children(
      h.div.class("flex min-h-8 items-center gap-2 text-sm text-muted-foreground").children(
        h.p
          .class("min-w-0 flex-1 text-pretty wrap-anywhere")
          .children(
            h.span
              .class("font-medium text-foreground tabular-nums")
              .children(`${count} of ${listed.length}`),
            ` on ${name}`,
            single === undefined
              ? null
              : [
                  ", all through ",
                  h.span.class("text-foreground").children(grantLabel(single, here, names)),
                ],
          ),
        count === listed.length
          ? null
          : Button(h, {
              size: "toolbar",
              onPress: Message.ToggledWhole({ scope }),
              children: [whole ? "Show held only" : "Show all"],
            }),
      ),
      more.length === 0
        ? null
        : h.p
            .class(NOTE, "wrap-anywhere")
            .children(
              `They hold more on ${placesPhrase(more)}, through their ${more.length === 1 ? "role" : "roles"} there.`,
            ),
      refused.length === 0
        ? null
        : h.p
            .class(NOTE)
            .children(
              "This organisation runs recipes only, so nobody can run commands, custom servers or builds here yet.",
            ),
      PermissionOutline(h, {
        key: `${scope}:${can ?? "any"}`,
        props: {
          label: `What ${person.person.username} holds on ${name}`,
          held: [...held],
          elsewhere: held.size > 0,
          floor: last ? "noted" : "hidden",
          heldOnly: !whole,
          listed,
          scope,
          blocked: refused.map((id) => ({ id, reason: "Recipes only" })),
          ...(single === undefined
            ? {
                through: [...held].map((id) => ({
                  id,
                  by: grantsBringing(person, id, place)
                    .map((grant) => grantLabel(grant, here, names))
                    .join(", "),
                })),
              }
            : {}),
          editable: false,
          flush: true,
        },
      }),
    );
};

const Props = Schema.Struct({
  list: Access.MembershipList,
  personId: Ids.PersonId,
  target: AccessPlace,
  meId: Schema.NullOr(Ids.PersonId),
  can: Schema.NullOr(Access.Permission),
  recipesOnly: Schema.Boolean,
});

const personIn = ({ list, personId, target }: typeof Props.Type) =>
  peopleAt(list, target).find(({ person }) => person.id === personId);

export const PersonAccess = Html.component({
  name: "PersonAccess",
  props: Props,
  model: Schema.Struct({
    whole: Schema.Array(Access.Scope),
    editing: Schema.NullOr(MembershipRequest),
    removing: Schema.NullOr(Access.Membership),
  }),
  message: Message,
  queries: {
    gates: {
      query: CheckAccess,
      args: ({ props }) => {
        const person = personIn(props);
        const grants = person === undefined ? [] : grantsOfPerson(person);
        const homes = new Set(grants.map(({ place }) => homeOf(place)));
        return grants.length === 0
          ? undefined
          : {
              checks: [
                ...[...homes].map(roleListCheck),
                ...grants.flatMap((grant) => [editCheck(grant), removeCheck(grant)]),
              ],
            };
      },
    },
  },
}).make({
  init: () => ({ whole: [], editing: null, removing: null }),
  update: {
    ToggledWhole: ($, { scope }) =>
      $.evolve({
        whole: (whole) =>
          whole.includes(scope) ? whole.filter((each) => each !== scope) : [...whole, scope],
      }),
    PickedAction: ($, { membership, action }) =>
      action === "edit"
        ? $.evolve({ editing: MembershipRequest.Edit({ membership }) })
        : $.evolve({ removing: membership }),
    ClosedDialog: ($) => $.evolve({ editing: null, removing: null }),
  },
  view: (h, { whole, editing, removing }) => {
    const { list, target, meId, can, recipesOnly } = h.props;
    const { gates } = h.queries;
    const person = personIn(h.props);
    if (person === undefined) return h.div;
    const here = scopeOfPlace(target);
    const names = placeNamesOf(list);
    const grants = grantsOfPerson(person);
    const { username, disabled } = person.person;
    const shown = placesHeldBy(person, target, can);
    const self = removing?.person.id === meId;
    const orgId = target.kind === "node" ? null : target.org;
    return h.div.class("@container/person flex min-w-0 flex-col gap-5").children(
      h.div.class("text-sm").children(
        h.p
          .class(NOTE)
          .children(`Added in ${grants.length} ${grants.length === 1 ? "place" : "places"}`),
        h.ul
          .class("mt-1 divide-y divide-border/60")
          .attr("aria-label", `Where ${username} was added`)
          .children(
            grants.map((grant) => {
              const { membership, place, scope } = grant;
              const edit = gateOf(gates, editCheck(grant));
              const remove = gateOf(gates, removeCheck(grant));
              return h.li
                .key(membership.id)
                .class("flex min-h-9 items-center gap-2 pointer-coarse:min-h-11")
                .children(
                  placeGlyph(h, place),
                  h.span
                    .class("flex min-w-0 flex-1 items-center gap-x-4 py-1")
                    .attr("data-one-line", "")
                    .children(
                      h.span
                        .class("flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2")
                        .children(
                          h.span
                            .class("min-w-0 font-medium wrap-anywhere")
                            .children(place.kind === "node" ? "This node" : names(scope)),
                          h.span
                            .class("text-xs text-muted-foreground")
                            .children(scope === here ? "here" : PLACE_KINDS[place.kind]),
                        ),
                      h.span
                        .class("flex max-w-1/2 min-w-0 items-center gap-1.5 text-xs")
                        .children(
                          RoleName(h, grant, gateOf(gates, roleListCheck(homeOf(place))).allowed),
                        ),
                    ),
                  edit.allowed || remove.allowed
                    ? RowMenu(h, {
                        key: `manage:${membership.id}`,
                        label: `Manage ${username}'s access here`,
                        entries: [
                          {
                            value: "edit",
                            label: "Edit access…",
                            icon: "edit",
                            disabled: !edit.allowed || orgId === null || place.kind === "node",
                          },
                          {
                            value: "remove",
                            label: "Remove access…",
                            icon: "trash",
                            disabled: !remove.allowed,
                            danger: true,
                          },
                        ],
                        onPick: (value) => Message.PickedAction({ membership, action: value }),
                      })
                    : null,
                );
            }),
          ),
      ),
      disabled
        ? h.p
            .class(NOTE)
            .children(
              `${username}'s account is disabled. They can do nothing until it is enabled again.`,
            )
        : shown.length === 0
          ? h.p
              .class(NOTE)
              .children(
                "Nothing on the node itself: all their access is in the places listed above.",
              )
          : shown.map((place, index) =>
              PlaceHoldings(h, {
                person,
                place,
                here,
                names,
                can,
                last: index === shown.length - 1,
                whole: whole.includes(scopeOfPlace(place)),
                recipesOnly,
              }),
            ),
      orgId === null
        ? null
        : MembershipDialog(h, {
            key: "edit",
            props: { request: editing, orgId, named: list.roles },
            onEmit: { Closed: () => Message.ClosedDialog() },
          }),
      RemoveAccessDialog(h, {
        key: "remove",
        props: {
          target:
            removing === null
              ? null
              : {
                  membershipId: removing.id,
                  username,
                  place: names(removing.scope),
                  self,
                },
        },
        onEmit: { Closed: () => Message.ClosedDialog() },
      }),
    );
  },
});
