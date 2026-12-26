import { Access, Ids, Permissions } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { CheckAccess } from "../api/sharedQueries.ts";
import { Badge } from "../ui/Badge.ts";
import { Button, buttonLook, PlainButton } from "../ui/Button.ts";
import { Callout, InlineCallout, ProblemBanner } from "../ui/Callout.ts";
import { cn } from "../ui/cn.ts";
import { CopyValue } from "../ui/CopyValue.ts";
import { Dialog, DialogCancel, type DialogParts } from "../ui/Dialog.ts";
import { FoldGlyph } from "../ui/Disclosure.ts";
import { Fold } from "../ui/Fold.ts";
import { Pills } from "../ui/FormRows.ts";
import { Icon } from "../ui/Icons.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { formatDate, ReadClock, RelativeTime } from "../ui/RelativeTime.ts";
import { SelectField } from "../ui/SelectField.ts";
import { FIELD_LABEL, TextField } from "../ui/TextField.ts";
import { ApprovePairing, DenyPairing, MintToken, UpdateToken } from "./accountCommands.ts";
import {
  ACCESS_KINDS,
  editedOn,
  EverywhereRole,
  everywhereChecksOf,
  everywhereScopes,
  type GateOn,
  grantsOfForm,
  isRegranted,
  offerChecksOf,
  offeredOn,
  offersEverywhere,
  reachOf,
  shownDraftsOf,
  startChecksOf,
  startOf,
  statusOf,
  toEverywhere,
  TokenAccess,
  tokenCheck,
  TokenForm,
  type TokenFormStatus,
  tokenOf,
  TokenRequest,
  toScopes,
  wholeCheckOf,
  withEverywhereRole,
  withKind,
  withoutScope,
  withScope,
  withScopeAdded,
} from "./agentTokenForm.ts";
import { type AccessAnswers, CHECKING, gateOf } from "./shared/accessGates.ts";
import { BUILT_IN_ROLES, roleOptions, roleSummaryOf } from "./shared/accessRoles.ts";
import { AccountOrgNodeClient } from "./shared/accountOrgNodeApi.ts";
import { GrantDirectory, roleNameOn, rolesOn } from "./shared/grantDirectory.ts";
import { NODE_SCOPE, placeLabel, scopeOptions } from "./shared/grantPlaces.ts";
import { LockedBecause, rowReason } from "./shared/LockedBecause.ts";
import { panelOrigin } from "./shared/panelOrigin.ts";
import { PermissionOutline } from "./shared/PermissionOutline.ts";
import {
  EXPIRIES,
  Expiry,
  expiresAtOf,
  isBuiltInRole,
  keptOn,
  MAX_TOKEN_NAME,
  refilledWith,
  type ScopeDraft,
  type ShownScope,
  topmostOf,
  withPermissions,
} from "./shared/tokenGrantDraft.ts";

const PermissionIds = Schema.Array(Access.Permission);

export const AgentTokenDialogMessage = UiSchema.TaggedEnum({
  Opened: { request: TokenRequest },
  LearnedStart: {},
  LearnedTime: { now: Schema.DateTimeUtc },
  UpdatedName: { name: Schema.String },
  PickedExpiry: { expiry: Expiry },
  PickedKind: { account: Schema.Boolean },
  PickedEverywhere: {},
  PickedEverywhereRole: { role: EverywhereRole },
  ClickedSplit: { custom: Schema.Boolean },
  PickedScope: { from: Schema.NullOr(Access.Scope), scope: Access.Scope },
  AddedScope: { scope: Access.Scope },
  RemovedScope: { scope: Access.Scope },
  PickedRole: { scope: Access.Scope, role: Ids.RoleId },
  ToggledCustom: { scope: Access.Scope, open: Schema.Boolean },
  ChangedPermissions: { scope: Access.Scope, held: PermissionIds, along: PermissionIds },
  ClickedSave: {},
  ReadTime: { now: Schema.DateTimeUtc, grants: Schema.Array(Access.TokenGrant) },
  ClickedDeny: {},
  SucceededMint: { secret: Schema.Redacted(Schema.String) },
  SucceededSave: {},
  SucceededPairing: { token: Access.AgentToken },
  SucceededDenial: {},
  FailedSave: { problem: Problem },
  ClickedClose: {},
});
const Message = AgentTokenDialogMessage;

const NameField = Html.ref("TokenName", "input");
type Message = typeof Message.Type;

const AgentTokenDialogEvents = UiSchema.TaggedEnum({
  Closed: {},
  Paired: { token: Access.AgentToken },
});

type H = Html.H<Message>;

const TONES = {
  hint: "text-foreground",
  denied: "text-destructive",
  quiet: "text-muted-foreground",
} as const satisfies Record<TokenFormStatus["tone"], string>;

const roleText = (directory: GrantDirectory, { scope, role, extras, permissions }: ShownScope) => {
  if (role === null) return permissions.size === 0 ? "Choose a role" : "Custom permissions";
  const name = roleNameOn(directory, scope, role);
  const [first, ...rest] = extras;
  if (first === undefined) return name;
  const more = rest.length === 0 ? "" : ` +${rest.length}`;
  return `${name} + ${Permissions.labelOn(first, scope)}${more}`;
};

const EVERYWHERE = "everywhere";

const MOST_NAMED = 3;

const listed = (names: ReadonlyArray<string>) =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;

const Allows = (h: H, { scope, role, rolePermissions, permissions, extras }: ShownScope) => {
  const summary = role === null ? null : roleSummaryOf(role, scope);
  const named =
    summary === null ? topmostOf(role === null ? permissions : (rolePermissions ?? [])) : [];
  const added = topmostOf(extras);
  const labels = [...named, ...added].map((id) => Permissions.labelOn(id, scope));
  const more = labels.length - MOST_NAMED;
  return [
    summary === null
      ? null
      : h.p.class("text-xs text-pretty text-muted-foreground").children(summary),
    labels.length === 0
      ? null
      : h.div.class("flex flex-wrap items-center gap-1 text-xs text-muted-foreground").children(
          summary === null ? null : h.span.children("Also"),
          [...labels.slice(0, MOST_NAMED), ...(more > 0 ? [`${more} more`] : [])].map((label) =>
            Badge(h, {
              variant: "outline",
              className: "h-auto max-w-full whitespace-normal wrap-anywhere",
            })
              .key(label)
              .children(label),
          ),
        ),
  ];
};

const everywhereText = (
  directory: GrantDirectory,
  scopes: ReadonlyArray<Access.Scope> | undefined,
) => {
  if (scopes === undefined) return "Checking where you can give this role…";
  if (scopes.length === 0) return "You can’t give this role anywhere.";
  const { on, partly, missed } = reachOf(directory, scopes);
  return [
    `On ${listed(on)}.`,
    ...(partly.length === 0 ? [] : [`Only part of ${listed(partly)} is covered.`]),
    ...(missed.length === 0 ? [] : [`Not on ${listed(missed)}, where you can’t give this role.`]),
  ].join(" ");
};

const reachesOrgs = ({ scope, permissions }: ShownScope) =>
  scope === NODE_SCOPE && topmostOf(permissions).some((id) => !Permissions.NODE_ONLY.has(id));

const roleNoteOf = (
  request: TokenRequest,
  form: TokenForm,
  directory: GrantDirectory,
  { scope, role, rolePermissions }: ShownScope,
) => {
  const was =
    request._tag === "Edit"
      ? (form.origin.find((draft) => draft.scope === scope)?.role ?? null)
      : null;
  if (role !== null) {
    if (rolePermissions !== undefined) return null;
    const name = roleNameOn(directory, scope, role);
    return was === role
      ? `${name} permissions are unavailable. The token keeps the role and any permissions you add here.`
      : `${name} permissions are unavailable.`;
  }
  if (was === null) return null;
  const name = roleNameOn(directory, scope, was);
  return isBuiltInRole(was)
    ? `No longer following ${name}.`
    : `Changes to ${name} no longer affect this scope.`;
};

interface FormView {
  readonly request: TokenRequest;
  readonly form: TokenForm;
  readonly directory: GrantDirectory;
  readonly offers: AccessAnswers;
  readonly gateOn: GateOn;
  readonly arrived: Access.Scope | null;
  readonly now: DateTime.Utc | null;
  readonly saving: boolean;
  readonly problem: Problem | null;
}

const ScopeSelect = (h: H, view: FormView, scope: Access.Scope | null, alone: boolean) => {
  const { request, form, directory, saving } = view;
  const { access } = form;
  const taken = new Set(
    access._tag === "Scopes"
      ? access.drafts.flatMap((draft) => (draft.scope === scope ? [] : [draft.scope]))
      : [],
  );
  const everywhere = alone && offersEverywhere(request, form);
  return SelectField(h, {
    key: "scope",
    props: {
      label: "Scope",
      labelLook: alone ? "quiet" : "hidden",
      value: scope ?? EVERYWHERE,
      ...(scope === null
        ? {}
        : { placeholder: placeLabel(directory.places, scope), focused: view.arrived === scope }),
      disabled: saving,
      options: [
        ...(everywhere ? [{ value: EVERYWHERE, label: "Everywhere you have access" }] : []),
        ...scopeOptions(directory.places, taken),
      ],
    },
    onEmit: {
      Picked: ({ value }) => {
        if (value === EVERYWHERE) return Message.PickedEverywhere();
        const place = directory.places.find((each) => each.scope === value);
        return place === undefined
          ? undefined
          : Message.PickedScope({ from: scope, scope: place.scope });
      },
    },
  });
};

const EverywhereRoleSelect = (h: H, view: FormView, role: EverywhereRole | null) =>
  SelectField(h, {
    key: "role",
    props: {
      label: "Role",
      labelLook: "quiet",
      placeholder: "Choose a role",
      value: role,
      disabled: view.saving,
      options: roleOptions(BUILT_IN_ROLES).map((option) => ({
        ...option,
        disabled: !EverywhereRole.literals.some(
          (each) =>
            each === option.value &&
            (everywhereScopes(view.directory, each, view.gateOn)?.length ?? 0) > 0,
        ),
      })),
    },
    onEmit: {
      Picked: ({ value }) => {
        const picked = EverywhereRole.literals.find((each) => each === value);
        return picked === undefined ? undefined : Message.PickedEverywhereRole({ role: picked });
      },
    },
  });

const RoleSelect = (h: H, view: FormView, shown: ShownScope, alone: boolean) => {
  const { directory, request } = view;
  const { scope } = shown;
  const roles = rolesOn(directory, scope);
  const plain = shown.extras.length === 0 && roles.some(({ id }) => id === shown.role);
  return SelectField(h, {
    key: "role",
    props: {
      label: alone ? "Role" : `Role on ${placeLabel(directory.places, scope)}`,
      labelLook: alone ? "quiet" : "hidden",
      placeholder: roleText(directory, shown),
      value: plain ? shown.role : null,
      disabled: view.saving,
      options: roleOptions(roles, scope === NODE_SCOPE ? "node" : "org").map((option) => ({
        ...option,
        disabled: !roles.some(
          ({ id }) =>
            id === option.value &&
            gateOf(view.offers, tokenCheck(request, [{ scope, roleId: id }])).allowed,
        ),
      })),
    },
    onEmit: {
      Picked: ({ value }) => {
        const found = roles.find(({ id }) => id === value);
        return found === undefined ? undefined : Message.PickedRole({ scope, role: found.id });
      },
    },
  });
};

const CustomPermissions = (h: H, view: FormView, shown: ShownScope) => {
  const { request, directory } = view;
  const { scope } = shown;
  const kept = keptOn(shown);
  const offered = offeredOn(scope);
  const gates = new Map(
    offered.map((permission) => [
      permission,
      gateOf(view.offers, tokenCheck(request, [{ scope, permission }])),
    ]),
  );
  const held =
    shown.role !== null && shown.rolePermissions === undefined
      ? Permissions.closed(shown.beside)
      : shown.permissions;
  return h.div.class("flex min-w-0 flex-col gap-2 pt-2").children(
    LockedBecause(h, {
      lead: "A token can only be given what you hold yourself.",
      gates: [...gates].flatMap(([id, gate]) => (kept.has(id) ? [] : [gate])),
      name: (at) => (at === NODE_SCOPE ? "on the node" : `on ${placeLabel(directory.places, at)}`),
    }),
    PermissionOutline(h, {
      key: `outline-${scope}`,
      props: {
        label: `Permissions on ${placeLabel(directory.places, scope)}`,
        held: [...held],
        along: [...shown.along],
        elsewhere: shown.role !== null,
        listed: offered,
        blocked: [...gates].flatMap(([id, gate]) => {
          const reason = kept.has(id) ? null : rowReason(gate);
          return reason === null ? [] : [{ id, reason }];
        }),
        scope,
        editable: true,
        disabled: view.saving,
      },
      onEmit: {
        Changed: (change) => Message.ChangedPermissions({ ...change, scope }),
      },
    }),
  );
};

const AddScope = (h: H, { form: { access }, directory, saving }: FormView) => {
  const taken = new Set(access._tag === "Scopes" ? access.drafts.map(({ scope }) => scope) : []);
  const free = directory.places.some(({ scope }) => !taken.has(scope));
  return free
    ? SelectField(h, {
        key: "add-scope",
        props: {
          label: "Add scope",
          look: "quiet",
          className: "w-auto",
          align: "end",
          options: scopeOptions(directory.places, taken),
          value: null,
          placeholder: "Add a scope…",
          disabled: saving,
        },
        onEmit: {
          Picked: ({ value }) => {
            const place = directory.places.find(({ scope }) => scope === value);
            return place === undefined ? undefined : Message.AddedScope({ scope: place.scope });
          },
        },
      })
    : null;
};

const ROW_NOTE = "text-xs text-pretty wrap-anywhere text-muted-foreground";
const QUIET_BUTTON = { size: "sm", variant: "ghost" } as const;

const EverywhereAccess = (h: H, view: FormView, role: EverywhereRole | null) => {
  const { directory, saving } = view;
  const scopes = role === null ? undefined : everywhereScopes(directory, role, view.gateOn);
  const stuck = saving || (role !== null && (scopes?.length ?? 0) === 0);
  return h.div
    .key(EVERYWHERE)
    .class("flex min-w-0 flex-col gap-2")
    .attrs({ role: "group", "aria-label": "Access everywhere" })
    .children(
      h.div
        .class("grid gap-x-4 gap-y-2 sm:grid-cols-2")
        .children(ScopeSelect(h, view, null, true), EverywhereRoleSelect(h, view, role)),
      role === null
        ? null
        : [
            h.p.class(ROW_NOTE).children(roleSummaryOf(role)),
            h.p.class(ROW_NOTE).children(everywhereText(directory, scopes)),
          ],
      h.div.class("flex flex-wrap items-center justify-between gap-2").children(
        Button(h, {
          ...QUIET_BUTTON,
          className: "-ml-2.5 text-muted-foreground",
          disabled: stuck,
          onPress: Message.ClickedSplit({ custom: true }),
          children: ["Custom permissions", Icon(h, "chevronDown")],
        }),
        Button(h, {
          ...QUIET_BUTTON,
          className: "-mr-2.5 text-muted-foreground",
          disabled: stuck,
          onPress: Message.ClickedSplit({ custom: false }),
          children: ["Set each scope separately"],
        }),
      ),
    );
};

const ScopeAccess = (h: H, view: FormView, shown: ShownScope, alone: boolean) => {
  const { request, form, directory, saving } = view;
  const { scope } = shown;
  const label = placeLabel(directory.places, scope);
  const note = roleNoteOf(request, form, directory, shown);
  const custom = form.custom?.scope === scope;
  return Fold(h, {
    key: scope,
    open: custom && form.custom?.open === true,
    onToggle: (open) => Message.ToggledCustom({ scope, open }),
    root: h.div
      .class("flex min-w-0 flex-col not-first:border-t not-first:pt-3")
      .attrs({ role: "group", "aria-label": `Access on ${label}` }),
    head: (trigger) => [
      h.div
        .key("head")
        .class("flex min-w-0 flex-col gap-2")
        .children(
          h.div.class("flex items-center gap-2").children(
            h.div
              .class("grid min-w-0 flex-1 gap-x-4 gap-y-2 sm:grid-cols-2")
              .children(ScopeSelect(h, view, scope, alone), RoleSelect(h, view, shown, alone)),
            alone && request._tag !== "Edit"
              ? null
              : Button(h, {
                  variant: "ghost",
                  size: "icon-sm",
                  className: cn("touch-target relative", alone && "self-end sm:mb-0.5"),
                  label: `Remove ${label}`,
                  disabled: saving,
                  onPress: Message.RemovedScope({ scope }),
                  children: [Icon(h, "trash")],
                }),
          ),
          Allows(h, shown),
          reachesOrgs(shown)
            ? h.p.class(ROW_NOTE).children("Includes every organisation, also ones created later.")
            : null,
          note === null
            ? null
            : h.p
                .class("flex items-start gap-1.5 text-xs text-pretty text-muted-foreground")
                .attr("role", "note")
                .children(Icon(h, "info", "mt-0.5 size-3.5"), note),
          h.div.class("flex flex-wrap items-center justify-between gap-2").children(
            trigger(
              PlainButton(h)
                .class(
                  buttonLook({
                    ...QUIET_BUTTON,
                    className: "group -ml-2.5 text-muted-foreground",
                  }),
                )
                .attr("data-slot", "button"),
            ).children("Custom permissions", FoldGlyph(h)),
            alone ? AddScope(h, view) : null,
          ),
        ),
    ],
    children: [custom ? CustomPermissions(h, view, shown) : null],
  });
};

const emptyText = ({ request, form, directory }: FormView) => {
  if (request._tag === "Edit") return "This token has no permissions.";
  if (form.unsure)
    return "alloco couldn’t check your permissions. Reopen this dialog to retry, or add a scope yourself.";
  return directory.places.length === 0
    ? "You don’t have access to anything yet, so there is no role to give."
    : "You can’t give the Viewer role anywhere. Add a scope, then choose a role or its permissions.";
};

const ScopesAccess = (h: H, view: FormView, drafts: ReadonlyArray<ScopeDraft>) => {
  const alone = drafts.length === 1;
  return h.div.class("flex min-w-0 flex-col gap-3").children(
    drafts.length === 0
      ? h.p.class("text-sm text-pretty text-muted-foreground").children(emptyText(view))
      : null,
    shownDraftsOf(drafts, view.directory).map((shown) => ScopeAccess(h, view, shown, alone)),
    alone ? null : h.div.class("flex justify-end").children(AddScope(h, view)),
  );
};

const AccountAccess = (h: H, until: DateTime.Utc | null) =>
  h.p
    .class("flex items-start gap-1.5 text-sm text-pretty")
    .attr("role", "note")
    .children(
      Icon(h, "alert", "mt-0.5 text-warning-foreground"),
      h.span.children(
        `Anyone with this token can do nearly everything you can until ${until === null ? "you revoke it" : formatDate(until)}. Invitations and permissions granted with it survive ${until === null ? "revocation" : "expiry"}.`,
      ),
    );

const TITLES = {
  Mint: () => "New token",
  Edit: ({ token }) => `Edit ${token.name}`,
  Pair: ({ preview }) => `Connect ${preview.name}?`,
} as const satisfies {
  readonly [K in TokenRequest["_tag"]]: (
    request: Extract<TokenRequest, { readonly _tag: K }>,
  ) => string;
};

const titleOf = (request: TokenRequest) => TokenRequest.match(request, TITLES);

const SAVES = { Mint: "Create token", Edit: "Save changes", Pair: "Approve" } as const;

const FormBody = (h: H, dialog: DialogParts, view: FormView) => {
  const { request, form, directory, saving } = view;
  const token = tokenOf(request);
  const until =
    token === null
      ? view.now === null
        ? null
        : expiresAtOf(form.expiry, view.now)
      : token.expiresAt;
  return h.div.class("flex flex-col gap-4").children(
    request._tag === "Pair"
      ? Callout(h, {
          tone: "warning",
          title: "Only approve a setup you started",
          children: [
            h.p.children(
              "Requested ",
              RelativeTime(h, { key: "requested", props: { at: request.preview.requestedAt } }),
              request.preview.address === null ? "" : ` from ${request.preview.address}`,
              ". The requesting agent receives this token.",
            ),
          ],
        })
      : null,
    h.div.class("flex flex-col gap-4 sm:flex-row sm:items-start").children(
      TextField(h, {
        key: "name",
        className: "min-w-0 flex-1",
        label: "Name",
        value: form.name,
        disabled: saving,
        onUpdate: (name) => Message.UpdatedName({ name }),
        decorate: (input) =>
          (token === null ? dialog.initialFocus(input) : input).ref(NameField).attrs({
            maxlength: `${MAX_TOKEN_NAME}`,
            placeholder: "laptop",
          }),
      }),
      h.div.class("flex flex-col gap-1.5").children(
        h.span.class(FIELD_LABEL).children("Expires"),
        token === null
          ? Pills(h, {
              key: "expiry",
              label: "Expires",
              value: form.expiry,
              items: EXPIRIES,
              disabled: saving,
              onPick: (value) => {
                const picked = EXPIRIES.find((each) => each.value === value);
                return Message.PickedExpiry({ expiry: picked?.value ?? form.expiry });
              },
            })
          : h.span
              .class("flex h-8 items-center text-sm")
              .children(
                token.expiresAt === null
                  ? "Never"
                  : RelativeTime(h, { key: "expires", props: { at: token.expiresAt } }),
              ),
      ),
    ),
    token === null && form.expiry === "never"
      ? InlineCallout(h, {
          tone: "warning",
          text: "This token stays active until you revoke it.",
        })
      : null,
    request._tag === "Mint"
      ? h.div.class("flex flex-col gap-1.5").children(
          h.span.class(FIELD_LABEL).children("Access"),
          Pills(h, {
            key: "kind",
            label: "Access",
            value: form.access._tag === "Account" ? "account" : "role",
            items: ACCESS_KINDS,
            disabled: saving,
            onPick: (value) => Message.PickedKind({ account: value === "account" }),
          }),
        )
      : null,
    TokenAccess.match(form.access, {
      Account: () => AccountAccess(h, until),
      Everywhere: ({ role }) => EverywhereAccess(h, view, role),
      Scopes: ({ drafts }) => ScopesAccess(h, view, drafts),
    }),
    directory.problem === null
      ? null
      : ProblemBanner(h, {
          title: "Could not load every place",
          error: directory.problem,
          raised: false,
        }),
    view.problem === null ? null : ProblemBanner(h, { error: view.problem }),
  );
};

const MintedBody = (h: H, secret: Redacted.Redacted) =>
  h.div.class("flex flex-col gap-3").children(
    h.p.class("text-sm").children("Copy it now. It is shown only once."),
    CopyValue(h, {
      key: "secret",
      props: { text: Redacted.value(secret), what: "Token", long: "wrap" },
    }),
    h.dl.class("flex flex-col gap-1 text-xs text-muted-foreground").children(
      h.dt("For MCP over HTTP, use this token at"),
      h.dd.children(
        CopyValue(h, {
          key: "address",
          props: { text: `${panelOrigin()}/v1/mcp`, what: "MCP address", long: "wrap" },
        }),
      ),
      h.dt.class("pt-1").children("For client settings, run"),
      h.dd.children(
        CopyValue(h, {
          key: "setup",
          props: {
            text: `alloco mcp setup --http --url ${panelOrigin()}`,
            what: "Setup command",
            long: "wrap",
          },
        }),
      ),
    ),
  );

const gateOnBy =
  (queries: { readonly views: AccessAnswers; readonly everywhere: AccessAnswers }): GateOn =>
  (check) => {
    const gate = gateOf(queries.everywhere, check);
    return gate.state === "checking" ? gateOf(queries.views, check) : gate;
  };

const decidedOf = (
  request: TokenRequest,
  form: TokenForm,
  directory: GrantDirectory,
  queries: {
    readonly views: AccessAnswers;
    readonly everywhere: AccessAnswers;
    readonly whole: AccessAnswers;
  },
) => {
  const grants = grantsOfForm(form, directory, gateOnBy(queries));
  const check = wholeCheckOf(request, form, grants);
  const whole = check === null ? CHECKING : gateOf(queries.whole, check);
  return { grants, status: statusOf(request, form, directory, grants, whole) };
};

export const AgentTokenDialogNoDeps = Html.component({
  name: "AgentTokenDialog",
  props: Schema.Struct({
    request: Schema.NullOr(TokenRequest),
    directory: GrantDirectory,
  }),
  model: Schema.Struct({
    request: Schema.NullOr(TokenRequest),
    form: Schema.NullOr(TokenForm),
    arrived: Schema.NullOr(Access.Scope),
    now: Schema.NullOr(Schema.DateTimeUtc),
    saving: Schema.Boolean,
    secret: Schema.NullOr(Schema.Redacted(Schema.String)),
    problem: Schema.NullOr(Problem),
  }),
  message: Message,
  events: AgentTokenDialogEvents,
  restore: false,
  queries: {
    views: {
      query: CheckAccess,
      args: ({ props: { request, directory } }) =>
        request === null || directory.places.length === 0
          ? undefined
          : { checks: startChecksOf(directory) },
      onChange: () => Message.LearnedStart(),
    },
    offers: {
      query: CheckAccess,
      args: ({ props, model: { request, form } }) => {
        const { directory } = props;
        if (props.request === null || request === null || form === null) return undefined;
        const checks = offerChecksOf(request, form, directory);
        return checks.length === 0 ? undefined : { checks };
      },
    },
    everywhere: {
      query: CheckAccess,
      args: ({ props, model: { request, form } }) =>
        props.request === null ||
        request === null ||
        form === null ||
        !offersEverywhere(request, form)
          ? undefined
          : { checks: everywhereChecksOf(props.directory) },
    },
    whole: {
      query: CheckAccess,
      args: ({ props, model: { request, form }, queries }) => {
        if (props.request === null || request === null || form === null) return undefined;
        const grants = grantsOfForm(form, props.directory, gateOnBy(queries));
        const check = wholeCheckOf(request, form, grants);
        return check === null ? undefined : { checks: [check] };
      },
    },
  },
}).make({
  init: () => ({
    request: null,
    form: null,
    arrived: null,
    now: null,
    saving: false,
    secret: null,
    problem: null,
  }),
  onPropsChange: ({ request, directory }, previous) =>
    request !== null && previous.request === null
      ? Message.Opened({ request })
      : directory === previous.directory
        ? undefined
        : Message.LearnedStart(),
  update: ($, message) => {
    const { directory } = $.props;
    const { request, form } = $.model;
    const start = (asked: TokenRequest) =>
      startOf(asked, directory, (check) => gateOf($.queries.views, check));
    const edit = (change: (form: TokenForm) => TokenForm) =>
      form === null || $.model.saving
        ? $.model
        : $.evolve({ form: change(form), arrived: null, problem: null });
    const failed = (error: unknown) => Message.FailedSave({ problem: problemOf(error) });
    return Message.match(message, {
      Opened: ({ request: asked }) =>
        $.set({
          request: asked,
          form: start(asked),
          arrived: null,
          now: null,
          saving: false,
          secret: null,
          problem: null,
        }).run(ReadClock.make().pipe(Command.map((now) => Message.LearnedTime({ now })))),
      LearnedStart: () => {
        const late = request === null || form !== null ? null : start(request);
        return late === null
          ? $.model
          : $.evolve({ form: late }).run(
              HtmlCommand.Focus.make({ ref: NameField }).pipe(Command.asNoop),
            );
      },
      LearnedTime: ({ now }) => $.evolve({ now }),
      UpdatedName: ({ name }) => edit((was) => ({ ...was, name: name.slice(0, MAX_TOKEN_NAME) })),
      PickedExpiry: ({ expiry }) => edit((was) => ({ ...was, expiry })),
      PickedKind: ({ account }) => edit((was) => withKind(was, account)),
      PickedEverywhere: () => edit((was) => toEverywhere(was, directory)),
      PickedEverywhereRole: ({ role }) => edit((was) => withEverywhereRole(was, role)),
      ClickedSplit: ({ custom }) => {
        if (form === null || $.model.saving) return $.model;
        const split = toScopes(form, directory, gateOnBy($.queries));
        const first = split.access._tag === "Scopes" ? split.access.drafts[0]?.scope : undefined;
        return first === undefined
          ? $.model
          : $.evolve({
              form: { ...split, custom: custom ? { scope: first, open: true } : null },
              arrived: first,
              problem: null,
            });
      },
      PickedScope: ({ from, scope }) => edit((was) => withScope(was, directory, from, scope)),
      AddedScope: ({ scope }) => edit((was) => withScopeAdded(was, scope)),
      RemovedScope: ({ scope }) => edit((was) => withoutScope(was, scope)),
      PickedRole: ({ scope, role }) =>
        edit((was) => editedOn(was, directory, scope, (shown) => refilledWith(shown, role))),
      ToggledCustom: ({ scope, open }) =>
        form === null ? $.model : $.evolve({ form: { ...form, custom: { scope, open } } }),
      ChangedPermissions: ({ scope, held, along }) =>
        edit((was) =>
          editedOn(was, directory, scope, (shown) =>
            withPermissions(shown, new Set(held), new Set(along)),
          ),
        ),
      ClickedSave: () => {
        if (request === null || form === null || $.model.saving) return $.model;
        const { grants, status } = decidedOf(request, form, directory, $.queries);
        if (grants === undefined || !status.ready) return $.model;
        return $.evolve({ saving: true, problem: null }).run(
          ReadClock.make().pipe(Command.map((now) => Message.ReadTime({ now, grants }))),
        );
      },
      ReadTime: ({ now, grants }) => {
        if (request === null || form === null) return $.model;
        const name = form.name.trim();
        const expiresAt = expiresAtOf(form.expiry, now);
        return TokenRequest.match(request, {
          Mint: () =>
            $.run(
              MintToken.make({
                payload: {
                  name,
                  grants,
                  expiresAt,
                  ...(form.access._tag === "Account" ? { followsOwner: true } : {}),
                },
              }).pipe(
                Command.match({
                  onSuccess: ({ secret }) =>
                    Message.SucceededMint({ secret: Redacted.make(secret) }),
                  onFailure: failed,
                }),
              ),
            ),
          Edit: ({ token }) =>
            $.run(
              UpdateToken.make({
                params: { tokenId: token.id },
                payload: {
                  ...(name === token.name ? {} : { name }),
                  ...(isRegranted(form, grants) ? { grants } : {}),
                },
              }).pipe(
                Command.match({
                  onSuccess: () => Message.SucceededSave(),
                  onFailure: failed,
                }),
              ),
            ),
          Pair: ({ code }) =>
            $.run(
              ApprovePairing.make({ payload: { code, token: { name, grants, expiresAt } } }).pipe(
                Command.match({
                  onSuccess: (token) => Message.SucceededPairing({ token }),
                  onFailure: failed,
                }),
              ),
            ),
        });
      },
      ClickedDeny: () =>
        request?._tag === "Pair" && !$.model.saving
          ? $.evolve({ saving: true, problem: null }).run(
              DenyPairing.make({ payload: { code: request.code } }).pipe(
                Command.match({
                  onSuccess: () => Message.SucceededDenial(),
                  onFailure: failed,
                }),
              ),
            )
          : $.model,
      SucceededMint: ({ secret }) => $.evolve({ saving: false, secret }),
      SucceededSave: () =>
        $.evolve({ saving: false })
          .send(ToastProvider, notice("success", "Token saved"))
          .emit(AgentTokenDialogEvents.Closed()),
      SucceededPairing: ({ token }) =>
        $.evolve({ saving: false }).emit(AgentTokenDialogEvents.Paired({ token })),
      SucceededDenial: () => $.evolve({ saving: false }).emit(AgentTokenDialogEvents.Closed()),
      FailedSave: ({ problem }) => $.evolve({ saving: false, problem }),
      ClickedClose: () => $.emit(AgentTokenDialogEvents.Closed()),
    });
  },
  view: (h, model) => {
    const { request, form, saving, secret } = model;
    const { directory } = h.props;
    const status =
      request === null || form === null
        ? null
        : decidedOf(request, form, directory, h.queries).status;
    return Dialog(h, {
      key: "token",
      open: h.props.request !== null,
      title: secret !== null ? "Token created" : request === null ? "Token" : titleOf(request),
      dismissible: !saving && secret === null,
      onClose: Message.ClickedClose(),
      body: (dialog) => [
        secret !== null
          ? MintedBody(h, secret)
          : request === null || form === null
            ? h.p
                .class("text-sm text-muted-foreground")
                .attr("role", "status")
                .children("Loading permissions…")
            : FormBody(h, dialog, {
                request,
                form,
                directory,
                offers: h.queries.offers,
                gateOn: gateOnBy(h.queries),
                arrived: model.arrived,
                now: model.now,
                saving,
                problem: model.problem,
              }),
      ],
      footer: (dialog) =>
        secret !== null
          ? [
              Button(h, {
                variant: "default",
                onPress: Message.ClickedClose(),
                children: ["Done"],
              }),
            ]
          : [
              status === null
                ? null
                : h.div
                    .class("mr-auto flex min-w-0 flex-col gap-0.5 text-xs phone:basis-full")
                    .children(
                      h.span
                        .class("hidden items-center gap-1.5 text-muted-foreground sm:flex")
                        .children(
                          Icon(h, "shield", "size-3.5 shrink-0"),
                          "Bounded by your own access.",
                        ),
                      h.span
                        .class("wrap-anywhere sm:pl-5", TONES[status.tone])
                        .attr("role", "status")
                        .children(status.text),
                    ),
              request?._tag === "Pair"
                ? Button(h, {
                    variant: "ghost",
                    disabled: saving,
                    onPress: Message.ClickedDeny(),
                    children: ["Deny"],
                  })
                : DialogCancel(h, dialog, { disabled: saving }),
              Button(h, {
                variant: "default",
                loading: saving,
                disabled: status?.ready !== true,
                onPress: Message.ClickedSave(),
                children: [request === null ? "Save" : SAVES[request._tag]],
              }),
            ],
    });
  },
});

export const AgentTokenDialog = AgentTokenDialogNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      MintToken.layerLasting,
      UpdateToken.layerLasting,
      ApprovePairing.layerLasting,
      DenyPairing.layerLasting,
      CheckAccess.layerLive,
    ).pipe(Layer.provide(AccountOrgNodeClient.layer)),
  ),
);
