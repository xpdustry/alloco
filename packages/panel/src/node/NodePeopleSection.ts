import { Access, Ids, System } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { NODE_HOME, type NamedRole, roleNameOf, roleOf } from "../account/shared/accessRoles.ts";
import { ListPeople, ListRoles } from "../account/shared/accountOrgNodeApi.ts";
import { Face } from "../account/shared/Face.ts";
import { ListGroup } from "../account/shared/ListGroup.ts";
import { PermissionOutline } from "../account/shared/PermissionOutline.ts";
import { ReadState } from "../account/shared/ReadState.ts";
import { roleOutlineProps } from "../account/shared/RolePreview.ts";
import { RowMenu } from "../account/shared/RowMenu.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { ListMemberships } from "../api/sharedQueries.ts";
import { peopleAt } from "../org/accessByPlace.ts";
import { InviteDialog } from "../org/InviteDialog.ts";
import { PersonAccess } from "../org/PersonAccess.ts";
import { Badge } from "../ui/Badge.ts";
import { Button, PlainButton } from "../ui/Button.ts";
import { FilterField } from "../ui/FilterField.ts";
import { FoldContent, Folding } from "../ui/Fold.ts";
import { FoldSection } from "../ui/FoldSection.ts";
import { Icon, type IconName } from "../ui/Icons.ts";
import { INFO_POPUP, INFO_POSITIONER, InfoPopover } from "../ui/InfoPopover.ts";
import { NoMatch } from "../ui/NoMatch.ts";
import { failureNotice, notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { RelativeTime } from "../ui/RelativeTime.ts";
import { RoleGlyph } from "../ui/RoleGlyph.ts";
import { nextSort, Sort, SortedTable, sortedRows } from "../ui/SortedTable.ts";
import { Viewport } from "../ui/Viewport.ts";
import { ConfirmPersonDialog } from "./ConfirmPersonDialog.ts";
import { UpdatePerson, ViewAsPerson } from "./nodeCommands.ts";
import { NodeRoleDialog } from "./NodeRoleDialog.ts";
import { CreatePersonDialog, ResetPasswordDialog } from "./PersonPasswordDialogs.ts";

type Person = System.Person;

const Fold = Schema.Struct({ id: Schema.String, open: Schema.Boolean });

const Asking = Schema.Struct({
  kind: Schema.Literals(["role", "reset", "revoke", "disable"]),
  person: System.Person,
});

const NodePeopleMessage = UiSchema.TaggedEnum({
  UpdatedText: { text: Schema.String },
  ToggledSection: { id: Schema.String, open: Schema.Boolean },
  ToggledPerson: { personId: Ids.PersonId, open: Schema.Boolean },
  ClickedSort: { by: Schema.String },
  ClickedAdd: {},
  ClickedInvite: {},
  PickedAction: { person: System.Person, action: Schema.String },
  SucceededEnable: { username: Schema.String },
  FailedEnable: { problem: Problem },
  SucceededView: {},
  FailedView: { problem: Problem },
  ClosedDialog: {},
  ClickedRetry: {},
});
const Message = NodePeopleMessage;
type Message = typeof Message.Type;

const SORTS = {
  person: (person: Person) => person.username,
  sessions: (person: Person) => person.activeSessionCount,
  added: (person: Person) => DateTime.toEpochMillis(person.createdAt),
};

const SECTIONS = [
  { id: "node", label: "Node access", has: (person: Person) => person.nodeMembership !== null },
  {
    id: "others",
    label: "Other accounts",
    has: (person: Person) => person.nodeMembership === null,
  },
] as const;

interface PeoplePowers {
  readonly manage: boolean;
  readonly impersonate: boolean;
  readonly entrust: boolean;
}

const peoplePowersOf = ({ node }: typeof Access.Me.Type): PeoplePowers => ({
  manage: node.includes("people.manage"),
  impersonate: node.includes("people.impersonate"),
  entrust: node.includes("node.access"),
});

const matchesPerson = (person: Person, roles: ReadonlyArray<NamedRole>, needle: string) =>
  [
    person.username,
    person.nodeMembership === null ? "" : roleNameOf(roles, person.nodeMembership.roleId),
    person.disabled ? "disabled" : "active",
  ].some((value) => value.toLowerCase().includes(needle));

interface PersonAction {
  readonly value: "view" | "enable" | (typeof Asking.Type)["kind"];
  readonly label: string;
  readonly icon: IconName;
  readonly disabled: boolean;
  readonly danger?: boolean;
}

const personActions = (
  person: Person,
  meId: Ids.PersonId,
  { manage, impersonate, entrust }: PeoplePowers,
): ReadonlyArray<PersonAction> => [
  {
    value: "view",
    label: `View as ${person.username}`,
    icon: "user",
    disabled: !impersonate || person.id === meId || person.disabled,
  },
  {
    value: "role",
    label: person.nodeMembership === null ? "Give node role" : "Change node role",
    icon: "shield",
    disabled: !entrust,
  },
  { value: "reset", label: "Reset password", icon: "key", disabled: !impersonate },
  {
    value: "revoke",
    label: "Sign out everywhere",
    icon: "logout",
    disabled: !manage || person.activeSessionCount === 0,
  },
  person.disabled
    ? { value: "enable", label: "Enable", icon: "check", disabled: !manage }
    : { value: "disable", label: "Disable", icon: "close", disabled: !manage, danger: true },
];

const NodeRole = (h: Html.H<Message>, person: Person, roles: ReadonlyArray<NamedRole>) => {
  const { nodeMembership } = person;
  if (nodeMembership === null)
    return h.span.class("text-muted-foreground").children("No node role");
  const role = roleOf(roles, nodeMembership.roleId);
  if (role === undefined) return h.span("Custom role");
  return InfoPopover(h, {
    key: `role:${person.id}`,
    props: { align: "start" },
    view: (popover) =>
      h.span.class("contents").children(
        popover
          .trigger({ element: PlainButton(h) })
          .class(
            "touch-target relative z-2 inline-flex min-h-7 max-w-full items-center gap-1.5 rounded-lg border border-border/60 bg-muted/35 px-2 py-1 text-left text-xs focus-ring hover:bg-muted",
          )
          .children(
            RoleGlyph(h, role.id, "shrink-0"),
            h.span
              .class("min-w-0 wrap-anywhere")
              .children(
                h.span.class("sr-only").children("View "),
                role.name,
                h.span.class("sr-only").children(" permissions"),
              ),
          ),
        popover.portal(h.div)?.children(
          popover.positioner(h.div.class(INFO_POSITIONER)).children(
            popover
              .popup(
                h.div.class(INFO_POPUP.note, "w-80 max-w-(--available-width) gap-0 p-0 text-sm"),
              )
              .children(
                popover
                  .title(h.h2.class("border-b px-3 py-2 font-medium wrap-anywhere"))
                  .children(`${role.name} permissions`),
                h.div.class("min-h-0 overflow-y-auto px-3 py-1").children(
                  PermissionOutline(h, {
                    key: `permissions:${person.id}`,
                    props: roleOutlineProps(role, NODE_HOME),
                  }),
                ),
              ),
          ),
        ) ?? null,
      ),
  });
};

const PersonName = (h: Html.H<Message>, person: Person, isMe: boolean) =>
  h.span
    .class("flex min-w-0 items-start gap-3 @xs:@max-sm:gap-1.5")
    .children(
      Face(h, person.username),
      h.span
        .class("flex min-h-6 min-w-0 flex-wrap items-center gap-x-3 gap-y-1 @xs:@max-sm:gap-x-1.5")
        .children(
          h.span.class("min-w-0 font-medium wrap-anywhere").children(person.username),
          isMe ? Badge(h, { variant: "outline" }).children("You") : null,
          person.disabled ? Badge(h, { variant: "destructive" }).children("Disabled") : null,
        ),
    );

const CELL = "h-10 cell-inset align-middle wrap-anywhere pointer-coarse:h-11 first:pl-4 last:pr-4";

export const NodePeopleSection = Html.component({
  name: "NodePeopleSection",
  props: Schema.Struct({ me: Access.Me }),
  model: Schema.Struct({
    text: Schema.String,
    resting: Schema.Array(Fold),
    filtered: Schema.Array(Fold),
    sort: Sort,
    opened: Schema.Array(Ids.PersonId),
    /** Goes on reading what a row shows while it folds. */
    asked: Schema.Boolean,
    saving: Schema.NullOr(Ids.PersonId),
    adding: Schema.Boolean,
    inviting: Schema.Boolean,
    asking: Schema.NullOr(Asking),
  }),
  message: Message,
  reads: { viewport: Viewport },
  queries: {
    people: { query: ListPeople, args: () => ({}) },
    roles: { query: ListRoles, args: () => ({ home: NODE_HOME }) },
    memberships: {
      query: ListMemberships,
      args: ({ model }) => (model.asked ? { query: { scope: NODE_HOME } } : undefined),
    },
  },
}).make({
  init: () => ({
    text: "",
    resting: [],
    filtered: [],
    sort: null,
    opened: [],
    asked: false,
    saving: null,
    adding: false,
    inviting: false,
    asking: null,
  }),
  update: {
    UpdatedText: ($, { text }) => $.evolve({ text, filtered: [] }),
    ToggledSection: ($, { id, open }) => {
      const folded = (folds: ReadonlyArray<typeof Fold.Type>) => [
        ...folds.filter((each) => each.id !== id),
        { id, open },
      ];
      return Str.isEmpty($.model.text.trim())
        ? $.evolve({ resting: folded })
        : $.evolve({ filtered: folded });
    },
    ToggledPerson: ($, { personId, open }) =>
      $.evolve({
        asked: true,
        opened: (opened) =>
          open ? [...opened, personId] : opened.filter((each) => each !== personId),
      }),
    ClickedSort: ($, { by }) => $.evolve({ sort: (sort) => nextSort(sort, by) }),
    ClickedAdd: ($) => $.evolve({ adding: true }),
    ClickedInvite: ($) => $.evolve({ inviting: true }),
    PickedAction: ($, { person, action }) => {
      const { id: personId, username } = person;
      const known = personActions(person, $.props.me.person.id, peoplePowersOf($.props.me)).find(
        ({ value }) => value === action,
      );
      if (known === undefined || known.disabled || $.model.saving !== null) return $.model;
      if (known.value === "view")
        return $.evolve({ saving: personId }).run(
          ViewAsPerson.make({ personId }).pipe(
            Command.match({
              onSuccess: () => Message.SucceededView(),
              onFailure: (problem) => Message.FailedView({ problem }),
            }),
          ),
        );
      if (known.value === "enable")
        return $.evolve({ saving: personId }).run(
          UpdatePerson.make({ params: { personId }, payload: { disabled: false } }).pipe(
            Command.match({
              onSuccess: () => Message.SucceededEnable({ username }),
              onFailure: (error) => Message.FailedEnable({ problem: problemOf(error) }),
            }),
          ),
        );
      return $.evolve({ asking: { kind: known.value, person } });
    },
    SucceededEnable: ($, { username }) =>
      $.evolve({ saving: null }).send(ToastProvider, notice("success", `${username} enabled`)),
    FailedEnable: ($, { problem }) =>
      $.evolve({ saving: null }).send(
        ToastProvider,
        failureNotice("Could not enable the account", problem),
      ),
    SucceededView: ($) => $.evolve({ saving: null }),
    FailedView: ($, { problem }) =>
      $.evolve({ saving: null }).send(
        ToastProvider,
        failureNotice("Could not view as this person", problem),
      ),
    ClosedDialog: ($) => $.evolve({ adding: false, inviting: false, asking: null }),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h, model) => {
    const { me } = h.props;
    const { opened, saving, sort, asking } = model;
    const phone = h.reads.viewport.shell === "phone";
    const powers = peoplePowersOf(me);
    const acts = powers.manage || powers.impersonate || powers.entrust;
    const roles = retainedQueryValue(h.queries.roles)?.roles ?? [];
    const everyone = retainedQueryValue(h.queries.people)?.people ?? null;
    const needle = model.text.trim().toLowerCase();
    const filtering = Str.isNonEmpty(needle);
    const matching = (people: ReadonlyArray<Person>) =>
      people.filter((person) => matchesPerson(person, roles, needle));

    const grantsOf = (person: Person) =>
      h.div.class("contents").children(
        ReadState(h, {
          result: h.queries.memberships,
          what: "where they were added",
          onRetry: Message.ClickedRetry(),
          children: (list) => {
            const target = { kind: "node" } as const;
            return peopleAt(list, target).some((each) => each.person.id === person.id)
              ? [
                  PersonAccess(h, {
                    key: `access:${person.id}`,
                    props: {
                      list,
                      personId: person.id,
                      target,
                      meId: me.person.id,
                      can: null,
                      recipesOnly: false,
                    },
                  }),
                ]
              : [
                  h.p
                    .class("py-1 text-xs text-muted-foreground")
                    .children("Not added anywhere yet."),
                ];
          },
        }),
      );

    const actionsOf = (person: Person) => {
      if (saving === person.id)
        return Button(h, {
          variant: "ghost",
          size: "icon-sm",
          loading: true,
          label: `Saving changes to ${person.username}`,
          onPress: Message.ClickedRetry(),
          children: [],
        });
      const entries = personActions(person, me.person.id, powers);
      return entries.every(({ disabled }) => disabled)
        ? null
        : RowMenu(h, {
            key: `actions:${person.id}`,
            label: `Actions for ${person.username}`,
            entries,
            onPick: (action) => Message.PickedAction({ person, action }),
          });
    };

    const rowOf = (person: Person) => {
      const open = opened.includes(person.id);
      return Folding(h, {
        key: `person:${person.id}`,
        open,
        onToggle: (next) => Message.ToggledPerson({ personId: person.id, open: next }),
        view: (fold) =>
          fold.root(h.tbody.class("isolate border-t border-border/60")).children(
            h.tr
              .class("group relative hover:bg-accent/40 motion-safe:transition-colors")
              .attr("data-panel-open", open ? "" : undefined)
              .children(
                h.td.class(CELL, "py-2 pointer-coarse:py-0").children(
                  fold
                    .trigger(
                      PlainButton(h).class(
                        "flex w-full items-center text-left outline-none after:absolute after:inset-0 after:z-1 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset pointer-coarse:min-h-11 pointer-coarse:py-1.5",
                      ),
                    )
                    .attr("aria-label", `Where ${person.username} was added`)
                    .children(PersonName(h, person, person.id === me.person.id)),
                  phone
                    ? h.div
                        .class("mt-1 pl-7.5 text-xs pointer-coarse:my-2")
                        .children(NodeRole(h, person, roles))
                    : null,
                ),
                phone ? null : h.td.class(CELL, "text-xs").children(NodeRole(h, person, roles)),
                h.td
                  .class(CELL, "text-xs whitespace-nowrap text-muted-foreground max-lg:hidden")
                  .children(
                    h.span.class("relative z-2").children(
                      RelativeTime(h, {
                        key: `added:${person.id}`,
                        props: { at: person.createdAt },
                      }),
                    ),
                  ),
                h.td
                  .class(CELL, "text-right text-xs text-muted-foreground tabular-nums")
                  .children(`${person.activeSessionCount}`),
                h.td
                  .class("w-8 pl-2 last:pr-4")
                  .children(
                    Icon(
                      h,
                      "chevronDown",
                      "block text-muted-foreground duration-200 ease-panel group-data-[panel-open]:rotate-180 motion-safe:transition-transform",
                    ),
                  ),
                acts
                  ? h.td
                      .class("w-12 pr-4 pl-2 text-right")
                      .children(
                        h.span.class("relative z-2 inline-flex").children(actionsOf(person)),
                      )
                  : null,
              ),
            h.tr.children(
              h.td
                .class("p-0")
                .attr("colspan", "6")
                .children(
                  h.div
                    .class("contain-inline-size")
                    .children(
                      FoldContent(
                        h,
                        fold,
                        [grantsOf(person)],
                        "border-t border-border/60 bg-background/40 px-4 py-4 whitespace-normal desk:pl-13",
                      ) ?? null,
                    ),
                ),
            ),
          ),
      });
    };

    const sectionsOf = (people: ReadonlyArray<Person>) => {
      const sections = SECTIONS.map(({ id, label, has }) => {
        const all = people.filter(has);
        return { id, label, total: all.length, kept: matching(all) };
      });
      const first = sections.find(({ total }) => total > 0)?.id;
      const folds = filtering ? model.filtered : model.resting;
      const shown = sections.filter(({ kept }) => kept.length > 0);
      if (shown.length === 0)
        return [
          NoMatch(h, { title: "Nobody matches", onClear: Message.UpdatedText({ text: "" }) }),
        ];
      return shown.map(({ id, label, total, kept }) =>
        FoldSection(h, {
          key: `section:${id}`,
          label,
          unit: ["person", "people"],
          kept: kept.length,
          total,
          open: folds.find((each) => each.id === id)?.open ?? (filtering || id === first),
          onToggle: (open) => Message.ToggledSection({ id, open }),
          beside: [],
          children: [
            SortedTable(h, {
              label,
              layout: "bodies",
              sort,
              onSort: (by) => Message.ClickedSort({ by }),
              columns: [
                { id: "person", label: "Person", sorts: true },
                ...(phone ? [] : [{ id: "role", label: "Node role", className: "w-1/4" }]),
                { id: "added", label: "Added", sorts: true, className: "w-1/6 max-lg:hidden" },
                {
                  id: "sessions",
                  label: "Sessions",
                  sorts: true,
                  end: true,
                  className: "w-28 phone:w-20",
                },
                { id: "details", label: "Details", hidden: true, className: "w-8 px-0" },
                ...(acts
                  ? [{ id: "actions", label: "Actions", hidden: true, className: "w-12 px-0" }]
                  : []),
              ],
              rows: sortedRows(kept, sort, SORTS).map(rowOf),
            }),
          ],
        }),
      );
    };

    const askingFor = (kind: (typeof Asking.Type)["kind"]) =>
      asking?.kind === kind ? asking.person : null;

    return h.div.class("contents").children(
      ListGroup(h, {
        label: "People",
        count:
          everyone === null
            ? null
            : {
                shown: matching(everyone).length,
                total: everyone.length,
                one: "person",
                many: "people",
              },
        toolbar: [
          FilterField(h, {
            label: "Filter by name, role or status",
            placeholder: "Name, role or status",
            className: "min-w-0 flex-1",
            value: model.text,
            onUpdate: (text) => Message.UpdatedText({ text }),
          }),
        ],
        actions: [
          powers.manage
            ? Button(h, {
                variant: powers.entrust ? "outline" : "default",
                onPress: Message.ClickedAdd(),
                children: [
                  Icon(h, "plus", "@max-md/group:hidden"),
                  h.span("Add", h.span.class("@max-md/group:sr-only").children(" person")),
                ],
              })
            : null,
          powers.entrust
            ? Button(h, {
                variant: "default",
                onPress: Message.ClickedInvite(),
                children: [Icon(h, "link", "@max-md/group:hidden"), "Invite"],
              })
            : null,
        ],
        children: ReadState(h, {
          result: h.queries.people,
          what: "the people on this node",
          className: "p-4",
          onRetry: Message.ClickedRetry(),
          children: ({ people }) => sectionsOf(people),
        }),
      }),
      CreatePersonDialog(h, {
        key: "create",
        props: { open: model.adding },
        onEmit: { Closed: () => Message.ClosedDialog() },
      }),
      InviteDialog(h, {
        key: "invite",
        props: { open: model.inviting, home: NODE_HOME, fixedScope: NODE_HOME },
        onEmit: { Closed: () => Message.ClosedDialog() },
      }),
      NodeRoleDialog(h, {
        key: "role",
        props: { person: askingFor("role"), meId: me.person.id },
        onEmit: { Closed: () => Message.ClosedDialog() },
      }),
      ResetPasswordDialog(h, {
        key: "reset",
        props: { person: askingFor("reset") },
        onEmit: { Closed: () => Message.ClosedDialog() },
      }),
      ConfirmPersonDialog(h, {
        key: "confirm",
        props: {
          request:
            asking?.kind === "disable" || asking?.kind === "revoke"
              ? { kind: asking.kind, person: asking.person }
              : null,
        },
        onEmit: { Closed: () => Message.ClosedDialog() },
      }),
    );
  },
});
