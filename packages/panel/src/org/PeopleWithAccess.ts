import { Access, Ids, Permissions } from "@alloco/contract";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { Command, Component, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";

import { ALLOWED, type Gate, gateOf } from "../account/shared/accessGates.ts";
import { roleNameOf } from "../account/shared/accessRoles.ts";
import { AccountOrgNodeClient } from "../account/shared/accountOrgNodeApi.ts";
import { Face } from "../account/shared/Face.ts";
import { ListGroup } from "../account/shared/ListGroup.ts";
import { ReadState } from "../account/shared/ReadState.ts";
import { TitledGroup } from "../account/shared/TitledGroup.ts";
import { ListOrganisations, ListProjects, ListUnits } from "../api/queries.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GetMe } from "../api/session.ts";
import { CheckAccess, ListMemberships } from "../api/sharedQueries.ts";
import { nodeTabsOf, paths } from "../navigation/routes.ts";
import { Badge } from "../ui/Badge.ts";
import { Button } from "../ui/Button.ts";
import { Disclosure } from "../ui/Disclosure.ts";
import { FilterField } from "../ui/FilterField.ts";
import { SectionBand, FoldSection } from "../ui/FoldSection.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Icon } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { NoMatch } from "../ui/NoMatch.ts";
import { RoleGlyph } from "../ui/RoleGlyph.ts";
import { SelectField } from "../ui/SelectField.ts";
import {
  type AccessFilter,
  AccessPlace,
  type AccessSection,
  accessSectionsOf,
  askableOn,
  grantLabel,
  grantsGiving,
  grantsOfPerson,
  isFiltering,
  matchesFilter,
  peopleAt,
  type PersonWithAccess,
  PLACE_KINDS,
  type PlaceNames,
  placeNamesOf,
  roleLabel,
  scopeOfPlace,
} from "./accessByPlace.ts";
import { InviteDialog } from "./InviteDialog.ts";
import { MembershipDialog, MembershipRequest } from "./MembershipDialog.ts";
import { PersonAccess } from "./PersonAccess.ts";
import { scopeChoicesOf, unitArgsIn } from "./scopeChoices.ts";

const BATCH = 20;
const ANYTHING = "any";

const Fold = Schema.Struct({ id: Schema.String, open: Schema.Boolean });

const PeopleWithAccessMessage = UiSchema.TaggedEnum({
  UpdatedText: { text: Schema.String },
  PickedPermission: { value: Schema.String },
  ClickedClearRole: {},
  ClickedClearFilters: {},
  ToggledSection: { id: Schema.String, open: Schema.Boolean },
  ToggledPerson: { personId: Ids.PersonId, open: Schema.Boolean },
  ClickedMore: { id: Schema.String },
  ClickedAdd: {},
  ClickedInvite: {},
  ClosedDialog: {},
  ClickedRetry: {},
});
const Message = PeopleWithAccessMessage;
type Message = typeof Message.Type;

const PeopleWithAccessEvents = UiSchema.TaggedEnum({ ClearedRole: {} });

const OrgAccessPlace = Schema.Union([
  AccessPlace.members[1],
  AccessPlace.members[2],
  AccessPlace.members[3],
]);

const grantCheck = (scope: Access.Scope): Access.Check => ({
  action: "member.grant",
  targets: { scope },
});

const inviteCheck = (scope: Access.Scope): Access.Check => ({
  action: "invite.create",
  targets: { scope },
});

const memberListCheck = (orgId: Ids.OrgId): Access.Check => ({
  action: "member.list",
  targets: { scope: Access.orgScope(orgId) },
});

const widestOf = (whole: Gate, parts: ReadonlyArray<Gate>): Gate => {
  if (whole.state !== "denied") return whole;
  if (parts.some(({ allowed }) => allowed)) return ALLOWED;
  return parts.find(({ state }) => state !== "denied") ?? whole;
};

const talliesOf = (
  section: AccessSection,
  people: ReadonlyArray<PersonWithAccess>,
  names: PlaceNames,
) => {
  const counted = new Map<string, { readonly label: string; readonly count: number }>();
  const add = (key: string, label: string) =>
    counted.set(key, { label, count: (counted.get(key)?.count ?? 0) + 1 });
  for (const person of people) {
    if (section.kind === "part")
      for (const scope of new Set(person.inside.map((grant) => grant.scope)))
        add(scope, names(scope));
    else {
      const [nearest] = person.reaching;
      if (nearest !== undefined) add(nearest.membership.roleId, roleLabel(nearest));
    }
  }
  return [...counted]
    .map(([key, { label, count }]) => ({
      key,
      text: section.kind === "part" ? `${label} ${count}` : `${count} ${label}`,
    }))
    .toSorted((a, b) => a.text.localeCompare(b.text));
};

const sectionLabel = ({ kind, place, id }: AccessSection, names: PlaceNames) => {
  if (kind === "here") return "Added here";
  return kind === "part" || place === null ? "Only part of it" : `From ${names(id)}`;
};

const PersonSummary = (
  h: Html.H<Message>,
  person: PersonWithAccess,
  filter: AccessFilter,
  here: Access.Scope,
  names: PlaceNames,
) => {
  if (filter.can !== null)
    return [
      Icon(h, "check", "size-3.5 text-success"),
      h.span.class("min-w-0 truncate text-foreground").children(
        grantsGiving(person, filter.can)
          .map((grant) => grantLabel(grant, here, names))
          .join(", "),
      ),
    ];
  const all = grantsOfPerson(person);
  const lead = all.find(({ membership }) => membership.roleId === filter.roleId) ?? all[0];
  if (lead === undefined) return [];
  const others = all.length - 1;
  return [
    RoleGlyph(h, lead.membership.roleId, "shrink-0"),
    h.span
      .class("min-w-0 truncate text-foreground")
      .children(person.reaching.includes(lead) ? roleLabel(lead) : grantLabel(lead, here, names)),
    others === 0
      ? null
      : h.span
          .class("shrink-0")
          .children(
            `+${others}`,
            h.span.class("sr-only").children(` more ${others === 1 ? "place" : "places"}`),
          ),
  ];
};

const RoleFilter = (h: Html.H<Message>, roleId: Ids.RoleId, name: string) =>
  Button(h, {
    label: `Show every role, not only ${name}`,
    onPress: Message.ClickedClearRole(),
    children: [
      RoleGlyph(h, roleId, "size-4"),
      h.span.class("max-w-40 truncate").children(name),
      Icon(h, "close"),
    ],
  });

const More = (h: Html.H<Message>, id: string, shown: number, total: number) =>
  h.div
    .class("flex min-h-12 items-center justify-between gap-3 border-t border-border/60 px-4 py-2")
    .children(
      h.span
        .class("text-xs text-muted-foreground tabular-nums")
        .children(`Showing ${shown} of ${total}`),
      Button(h, {
        size: "sm",
        onPress: Message.ClickedMore({ id: id }),
        children: [`Show ${Math.min(BATCH, total - shown)} more`],
      }),
    );

const WhoCan = (h: Html.H<Message>, can: string | null, target: Parameters<typeof askableOn>[0]) =>
  SelectField(h, {
    key: "can",
    props: {
      label: "Who can",
      value: can ?? ANYTHING,
      options: [
        { value: ANYTHING, label: "Any permission" },
        ...Permissions.GROUPS.flatMap((group) =>
          askableOn(target)
            .filter((each) => each.group === group.id)
            .map(({ id }) => ({
              value: id,
              label: Permissions.labelOn(id, scopeOfPlace(target)),
              group: group.label,
            })),
        ),
      ],
    },
    onEmit: { Picked: ({ value }) => Message.PickedPermission({ value }) },
  });

const PeopleWithAccessNoDeps = Html.component({
  name: "PeopleWithAccess",
  props: Schema.Struct({
    target: OrgAccessPlace,
    title: Schema.NullOr(Schema.String),
    roleId: Schema.NullOr(Ids.RoleId),
  }),
  model: Schema.Struct({
    text: Schema.String,
    can: Schema.NullOr(Access.Permission),
    resting: Schema.Array(Fold),
    filtered: Schema.Array(Fold),
    limits: Schema.Array(Schema.Struct({ id: Schema.String, count: Schema.Finite })),
    opened: Schema.Array(Ids.PersonId),
    adding: Schema.NullOr(MembershipRequest),
    inviting: Schema.Boolean,
  }),
  message: Message,
  events: PeopleWithAccessEvents,
  queries: {
    me: { query: GetMe, args: () => ({}) },
    orgs: { query: ListOrganisations, args: () => ({}) },
    list: {
      query: ListMemberships,
      args: ({ props: { target } }) => ({ query: { scope: scopeOfPlace(target) } }),
    },
    gates: {
      query: CheckAccess,
      args: ({ props: { target } }) => {
        const scope = scopeOfPlace(target);
        return { checks: [grantCheck(scope), inviteCheck(scope), memberListCheck(target.org)] };
      },
    },
    projects: {
      query: ListProjects,
      args: ({ props: { target }, queries }) =>
        target.kind === "org" &&
        gateOf(queries.gates, inviteCheck(scopeOfPlace(target))).state === "denied"
          ? { params: { orgId: target.org } }
          : undefined,
    },
    units: { queryMany: ListUnits, args: ({ queries }) => unitArgsIn(queries.projects) },
    parts: {
      query: CheckAccess,
      args: ({ queries }) => {
        const { choices } = scopeChoicesOf(queries.projects, queries.units);
        return choices.length === 0
          ? undefined
          : { checks: choices.map(({ scope }) => inviteCheck(scope)) };
      },
    },
  },
}).make({
  init: () => ({
    text: "",
    can: null,
    resting: [],
    filtered: [],
    limits: [],
    opened: [],
    adding: null,
    inviting: false,
  }),
  update: {
    UpdatedText: ($, { text }) => $.evolve({ text, filtered: [] }),
    PickedPermission: ($, { value }) =>
      $.evolve({ can: Permissions.isPermissionId(value) ? value : null, filtered: [] }),
    ClickedClearRole: ($) => $.evolve({ filtered: [] }).emit(PeopleWithAccessEvents.ClearedRole()),
    ClickedClearFilters: ($) => {
      const cleared = $.evolve({ text: "", can: null, filtered: [] });
      return $.props.roleId === null ? cleared : cleared.emit(PeopleWithAccessEvents.ClearedRole());
    },
    ToggledSection: ($, { id, open }) => {
      const { text, can } = $.model;
      const folded = (folds: ReadonlyArray<typeof Fold.Type>) => [
        ...folds.filter((each) => each.id !== id),
        { id, open },
      ];
      return isFiltering({ text, can, roleId: $.props.roleId })
        ? $.evolve({ filtered: folded })
        : $.evolve({ resting: folded });
    },
    ToggledPerson: ($, { personId, open }) =>
      $.evolve({
        opened: (opened) =>
          open ? [...opened, personId] : opened.filter((each) => each !== personId),
      }),
    ClickedMore: ($, { id }) =>
      $.evolve({
        limits: (limits) => [
          ...limits.filter((each) => each.id !== id),
          { id, count: (limits.find((each) => each.id === id)?.count ?? BATCH) + BATCH },
        ],
      }),
    ClickedAdd: ($) =>
      $.evolve({ adding: MembershipRequest.Add({ scope: scopeOfPlace($.props.target) }) }),
    ClickedInvite: ($) => $.evolve({ inviting: true }),
    ClosedDialog: ($) => $.evolve({ adding: null, inviting: false }),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h, model) => {
    const { target, title, roleId } = h.props;
    const { queries } = h;
    const here = scopeOfPlace(target);
    const filter: AccessFilter = { ...Struct.pick(model, ["text", "can"]), roleId };
    const filtering = isFiltering(filter);
    const list = retainedQueryValue(queries.list);
    const me = retainedQueryValue(queries.me);
    const people = list === null ? [] : peopleAt(list, target);
    const sections = accessSectionsOf(people, target);
    const nearest = sections.find((section) => section.people.length > 0)?.id;
    const folds = filtering ? model.filtered : model.resting;
    const recipesOnly =
      retainedQueryValue(queries.orgs)?.organisations.find(({ id }) => id === target.org)
        ?.recipePolicy.recipesOnly === true;
    const groups = sections
      .map((section) => ({
        section,
        kept: section.people.filter((person) => matchesFilter(person, filter)),
        open:
          folds.find(({ id }) => id === section.id)?.open ?? (filtering || section.id === nearest),
        limit: model.limits.find(({ id }) => id === section.id)?.count ?? BATCH,
      }))
      .filter(({ kept }) => !filtering || kept.length > 0);
    const matched = groups.reduce((sum, { kept }) => sum + kept.length, 0);
    const grant = gateOf(queries.gates, grantCheck(here));
    const invite = widestOf(
      gateOf(queries.gates, inviteCheck(here)),
      retainedQueryValue(queries.parts)?.answers.map(({ check }) => gateOf(queries.parts, check)) ??
        [],
    );
    const manages =
      target.kind !== "org" && gateOf(queries.gates, memberListCheck(target.org)).allowed;

    const person = (
      each: PersonWithAccess,
      names: PlaceNames,
      listed: typeof Access.MembershipList.Type,
    ) => {
      const { id, username, disabled } = each.person;
      return h.li.key(id).children(
        Disclosure(h, {
          key: `person:${id}`,
          open: model.opened.includes(id),
          onToggle: (open) => Message.ToggledPerson({ personId: id, open }),
          summary: [
            h.span
              .class("flex min-h-8 items-center gap-3 font-normal")
              .children(
                Face(h, username),
                h.span
                  .class("flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5")
                  .children(
                    h.span.class("min-w-0 font-medium wrap-anywhere").children(username),
                    id === me?.person.id ? Badge(h, { variant: "outline" }).children("You") : null,
                    disabled ? Badge(h, { variant: "destructive" }).children("Disabled") : null,
                    h.span
                      .class(
                        "flex min-w-0 basis-full items-center gap-1.5 text-xs text-muted-foreground @md/group:ml-auto @md/group:basis-auto @md/group:justify-end",
                      )
                      .children(PersonSummary(h, each, filter, here, names)),
                  ),
              ),
          ],
          className: "border-t border-border/60 bg-background/40 px-4 py-4 @xl/group:pl-13",
          children: [
            PersonAccess(h, {
              key: `access:${id}`,
              props: {
                list: listed,
                personId: id,
                target,
                meId: me?.person.id ?? null,
                can: model.can,
                recipesOnly,
              },
            }),
          ],
        }),
      );
    };

    const frame = <
      const T extends View.Children<Message>,
      const A extends View.Children<Message>,
      const C extends View.Children<Message>,
    >(parts: {
      readonly toolbar: T;
      readonly actions: A;
      readonly children: C;
    }) =>
      title === null
        ? ListGroup(h, {
            label: "Members",
            count:
              list === null
                ? null
                : { shown: matched, total: people.length, one: "person", many: "people" },
            ...parts,
          })
        : TitledGroup(h, {
            id: h.id("people"),
            title,
            icon: "users",
            count: list === null ? undefined : { shown: matched, total: people.length },
            ...parts,
          });

    return h.div.class("contents").children(
      frame({
        toolbar: [
          h.div.class("flex min-w-0 flex-1 flex-wrap items-center gap-2").children(
            FilterField(h, {
              label: "Find a person or role",
              placeholder: "Person or role",
              className: "min-w-32 flex-1 basis-32",
              value: model.text,
              onUpdate: (text) => Message.UpdatedText({ text }),
            }),
            h.div
              .class(title === null ? "w-40" : "w-40 @3xl/group:w-64")
              .children(WhoCan(h, model.can, target)),
            roleId === null ? null : RoleFilter(h, roleId, roleNameOf(list?.roles ?? [], roleId)),
          ),
        ],
        actions: [
          me?.node.includes("members.read") === true && grant.state !== "denied"
            ? GatedButton(h, {
                key: "add",
                props: {
                  label: "Add",
                  rest: "member",
                  icon: "userPlus",
                  iconClass: "@max-md/group:hidden",
                  variant: invite.state === "denied" ? "default" : "outline",
                  gate: grant,
                },
                onEmit: { Pressed: () => Message.ClickedAdd() },
              })
            : null,
          invite.state === "denied"
            ? null
            : GatedButton(h, {
                key: "invite",
                props: {
                  label: "Invite",
                  icon: "link",
                  iconClass: "@max-md/group:hidden",
                  variant: title === null ? "default" : "outline",
                  gate: invite,
                },
                onEmit: { Pressed: () => Message.ClickedInvite() },
              }),
        ],
        children: [
          recipesOnly && model.can !== null && Permissions.RECIPES_ONLY_REFUSED.has(model.can)
            ? h.p
                .class("border-b px-4 py-2.5 text-xs text-pretty text-muted-foreground")
                .attr("role", "status")
                .children("This organisation runs recipes only, so nobody can do this here yet.")
            : null,
          h.div.class("contents").children(
            ReadState(h, {
              result: queries.list,
              what: "who has access",
              className: "p-4",
              onRetry: Message.ClickedRetry(),
              children: (listed) => {
                const names = placeNamesOf(listed);
                if (filtering && matched === 0)
                  return [
                    NoMatch(h, {
                      icon: "user",
                      title: "Nobody matches",
                      clear: "Clear filters",
                      onClear: Message.ClickedClearFilters(),
                    }),
                  ];
                return groups.map(({ section, kept, open, limit }) => {
                  const label = sectionLabel(section, names);
                  if (section.people.length === 0)
                    return h.div.key(section.id).children(
                      SectionBand(h, {
                        label,
                        kept: 0,
                        total: 0,
                        amongFolds: true,
                        text: `Nobody was added here.${matched > 0 ? " Everyone below has access from above." : ""}`,
                      }),
                    );
                  const shown = kept.slice(0, limit);
                  return FoldSection(h, {
                    key: `section:${section.id}`,
                    label,
                    unit: ["person", "people"],
                    kept: kept.length,
                    total: section.people.length,
                    open,
                    onToggle: (next) => Message.ToggledSection({ id: section.id, open: next }),
                    beside: [
                      section.kind === "above" && section.place !== null
                        ? h.span
                            .class("text-xs text-muted-foreground")
                            .children(PLACE_KINDS[section.place.kind])
                        : null,
                      h.span
                        .class(
                          "flex min-w-0 flex-wrap items-baseline gap-x-2.5 text-xs text-muted-foreground @max-md/group:basis-full",
                        )
                        .children(
                          talliesOf(section, kept, names).map(({ key, text }) =>
                            h.span.key(key).class("min-w-0 wrap-anywhere").children(text),
                          ),
                        ),
                    ],
                    children: [
                      h.ul
                        .class("divide-y divide-border/60")
                        .attr("aria-label", label)
                        .children(shown.map((each) => person(each, names, listed))),
                      kept.length > shown.length
                        ? More(h, section.id, shown.length, kept.length)
                        : null,
                    ],
                  });
                });
              },
            }),
          ),
          h.p
            .class(
              "flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t px-4 py-3 text-xs text-muted-foreground pointer-coarse:py-3.5",
            )
            .children(
              h.span.class("mr-auto").children("Access given through the node is not listed here."),
              h.span
                .class("flex flex-wrap gap-x-4 gap-y-1.5 empty:hidden pointer-coarse:gap-y-7")
                .children(
                  me !== null && nodeTabsOf(me).includes("people")
                    ? Link(h, paths.node("people")).class(NOTE_LINK).children("See node access")
                    : null,
                  manages && grant.allowed
                    ? Link(h, paths.organisation(target.org, "members"))
                        .class(NOTE_LINK)
                        .children("Manage organisation members")
                    : null,
                ),
            ),
        ],
      }),
      MembershipDialog(h, {
        key: "add-member",
        props: { request: model.adding, orgId: target.org, named: list?.roles ?? [] },
        onEmit: { Closed: () => Message.ClosedDialog() },
      }),
      InviteDialog(h, {
        key: "invite",
        props: {
          open: model.inviting,
          home: target.org,
          fixedScope: target.kind === "org" ? null : here,
        },
        onEmit: { Closed: () => Message.ClosedDialog() },
      }),
    );
  },
});

const NOTE_LINK =
  "touch-target relative rounded-sm font-medium text-foreground underline underline-offset-2 focus-ring";

export const PeopleWithAccess = PeopleWithAccessNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(ListMemberships.layerLive, CheckAccess.layerLive).pipe(
      Layer.provide(AccountOrgNodeClient.layer),
    ),
  ),
);
