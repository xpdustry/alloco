import { Access } from "@alloco/contract";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Command, Component, Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { AccountOrgNodeClient, PreviewInvite } from "../access/accountOrgNodeApi.ts";
import {
  confirmError,
  MIN_PASSWORD,
  passwordError,
  USERNAME_HINT,
  usernameError,
} from "../access/accountRules.ts";
import { previewScopesOf } from "../access/inviteDetails.ts";
import { SignIn } from "../api/session.ts";
import { OpenPath } from "../navigation/Navigation.ts";
import { PageQuery, queryStream } from "../navigation/pageAddress.ts";
import { paths } from "../navigation/routes.ts";
import { Badge } from "../ui/Badge.ts";
import { Button, buttonLook, PlainButton } from "../ui/Button.ts";
import { Callout, ProblemBanner } from "../ui/Callout.ts";
import { Card } from "../ui/Card.ts";
import { FormField } from "../ui/FormField.ts";
import { Icon } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { notice, Notices } from "../ui/notices.ts";
import { Page } from "../ui/Page.ts";
import { PasswordField } from "../ui/PasswordField.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { ReadState } from "../ui/ReadState.ts";
import { formatDate } from "../ui/RelativeTime.ts";
import { Toaster } from "../ui/toasts.ts";
import { Viewport } from "../ui/Viewport.ts";
import { AcceptInvite, SignUpWithInvite } from "./accountCommands.ts";
import { keepRemember, keptRemember, RememberMe } from "./remember.ts";
import { SignedOutFrame } from "./SignedOutFrame.ts";

const Field = Schema.Literals(["username", "password", "confirm"]);

export const AcceptInviteMessage = UiSchema.TaggedEnum({
  LearnedQuery: { query: PageQuery },
  UpdatedField: { field: Field, value: Schema.String },
  ToggledRemember: { remember: Schema.Boolean },
  ClickedSwitch: {},
  Submitted: {},
  SucceededSignUp: { scope: Access.Scope, remember: Schema.Boolean },
  SucceededJoin: { scope: Access.Scope },
  SucceededSignIn: {},
  Failed: { problem: Problem },
  ClickedRetry: {},
});
const Message = AcceptInviteMessage;
type Message = typeof Message.Type;

const NewAccount = Schema.Struct({
  username: Schema.String,
  password: Schema.String,
  confirm: Schema.String,
});
type NewAccount = typeof NewAccount.Type;

const landingOf = (scope: Access.Scope) => {
  const place = Access.parseScope(scope);
  if (place.kind === "org") return paths.home(place.id);
  if (place.kind === "project") return paths.project(place.id);
  return place.kind === "unit" ? paths.server(place.id) : paths.fleet;
};

const EMPTY: NewAccount = { username: "", password: "", confirm: "" };

const errorsOf = ({ username, password, confirm }: NewAccount) => ({
  username: usernameError(username),
  password: passwordError(password),
  confirm: confirmError(password, confirm),
});

type H = Html.H<Message>;

const InviteFacts = (h: H, invite: Access.InvitePreview) => {
  const places = previewScopesOf(invite);
  const [first, ...rest] = places;
  return h.div
    .key("facts")
    .class("mb-4 border-b pb-4 text-sm wrap-anywhere")
    .children(
      h.p.children(
        "Join ",
        h.strong.class("font-medium").children(invite.organisationName ?? "this node"),
        " as ",
        h.strong.class("font-medium").children(invite.roleName),
        ".",
      ),
      h.p
        .class("mt-1 text-xs text-muted-foreground")
        .children(
          "Access to ",
          h.strong
            .class("font-medium text-foreground")
            .children(rest.length === 0 ? (first?.label ?? "") : `${places.length} scopes`),
          `. Expires ${formatDate(invite.expiresAt)}.`,
        ),
      rest.length === 0
        ? null
        : h.ul
            .class("mt-2 flex max-h-36 flex-wrap gap-1.5 overflow-y-auto")
            .attr("aria-label", "Invited scopes")
            .children(
              places.map(({ scope, kind, label }) =>
                h.li
                  .key(scope)
                  .class("max-w-full")
                  .children(
                    Badge(h, {
                      variant: "outline",
                      className: "h-auto max-w-full whitespace-normal wrap-anywhere",
                    }).children(Icon(h, kind === "unit" ? "box" : "folder"), label),
                  ),
              ),
            ),
    );
};

const PreviewAgain = Command.make("PreviewAgain", { args: { code: Schema.String } }, (query) =>
  PreviewInvite.invalidate({ query }),
);

class SayJoined extends Command.Service<SayJoined>()("panel/SayJoined", {}) {
  static readonly layer = SayJoined.toLayer(
    Notices.useSync(
      ({ post }) =>
        () =>
          post(notice("success", "You joined")),
    ),
  );
}

export const AcceptInviteScreenNoDeps = Html.component({
  name: "AcceptInviteScreen",
  props: Schema.Struct({ signedIn: Schema.Boolean }),
  model: Schema.Struct({
    code: Schema.NullOr(Schema.String),
    existing: Schema.Boolean,
    account: NewAccount,
    remember: Schema.Boolean,
    tried: Schema.Boolean,
    pending: Schema.Boolean,
    problem: Schema.NullOr(Problem),
  }),
  message: Message,
  restore: false,
  reads: { viewport: Viewport },
  queries: {
    invite: {
      query: PreviewInvite,
      args: ({ model: { code } }) =>
        code === null || Str.isEmpty(code) ? undefined : { query: { code } },
    },
  },
}).make({
  init: () => ({
    code: null,
    existing: false,
    account: EMPTY,
    remember: keptRemember(),
    tried: false,
    pending: false,
    problem: null,
  }),
  update: {
    LearnedQuery: ($, { query }) => {
      const code = new URLSearchParams(query.search).get("code") ?? "";
      return $.model.code === null || Str.isNonEmpty(code) ? $.evolve({ code }) : $.model;
    },
    UpdatedField: ($, { field, value }) =>
      $.model.pending
        ? $.model
        : $.evolve({ account: (account) => ({ ...account, [field]: value }), problem: null }),
    ToggledRemember: ($, { remember }) =>
      $.model.pending
        ? $.model
        : $.evolve({ remember }).run(keepRemember(remember).pipe(Command.asNoop)),
    ClickedSwitch: ($) =>
      $.model.pending
        ? $.model
        : $.evolve({
            existing: (existing) => !existing,
            account: (account) => ({ ...account, password: "", confirm: "" }),
            tried: false,
            problem: null,
          }),
    Submitted: ($) => {
      const { code, account, existing, remember, pending } = $.model;
      if (pending || code === null || Str.isEmpty(code)) return $.model;
      const onFailure = (error: unknown) => Message.Failed({ problem: problemOf(error) });
      const sending = $.evolve({ pending: true, problem: null });
      if ($.props.signedIn)
        return sending.run(
          AcceptInvite.make({ payload: { code } }).pipe(
            Command.match({
              onSuccess: ({ scope }) => Message.SucceededJoin({ scope }),
              onFailure,
            }),
          ),
        );
      const username = account.username.trim();
      if (existing)
        return Str.isEmpty(username) || Str.isEmpty(account.password)
          ? $.model
          : sending.run(
              SignIn.make({ payload: { username, password: account.password, remember } }).pipe(
                Command.match({ onSuccess: () => Message.SucceededSignIn(), onFailure }),
              ),
            );
      if (Object.values(errorsOf(account)).some((error) => error !== null))
        return $.evolve({ tried: true });
      return sending.run(
        SignUpWithInvite.make({ payload: { code, username, password: account.password } }).pipe(
          Command.match({
            onSuccess: ({ scope }) => Message.SucceededSignUp({ scope, remember }),
            onFailure,
          }),
        ),
      );
    },
    SucceededSignUp: ($, { scope, remember }) =>
      $.evolve({ existing: true }).run(
        SignIn.make({
          payload: {
            username: $.model.account.username.trim(),
            password: $.model.account.password,
            remember,
          },
        }).pipe(
          Command.match({
            onSuccess: () => Message.SucceededJoin({ scope }),
            onFailure: (error) => Message.Failed({ problem: problemOf(error) }),
          }),
        ),
      ),
    SucceededJoin: ($, { scope }) =>
      $.evolve({ pending: false, account: EMPTY })
        .run(SayJoined.make().pipe(Command.asNoop))
        .run(OpenPath.make({ to: landingOf(scope), replace: true }).pipe(Command.asNoop)),
    SucceededSignIn: ($) => $.evolve({ pending: false, account: EMPTY }),
    Failed: ($, { problem }) => $.evolve({ pending: false, problem }),
    ClickedRetry: ($) => {
      const { code } = $.model;
      return code === null ? $.model : $.run(PreviewAgain.make({ code }).pipe(Command.asNoop));
    },
  },
  subscriptions: () => [queryStream((query) => Message.LearnedQuery({ query }))],
  head: () => [Head.title("You are invited - Alloco")],
  view: (h, model) => {
    const { code, existing, account, remember, tried, pending, problem } = model;
    const { signedIn } = h.props;
    const errors = errorsOf(account);
    const shown = (error: string | null) => (tried ? error : null);
    const gone =
      h.queries.invite._tag === "Failure" && problemOf(h.queries.invite.cause).status === 404;
    const username = FormField(h, {
      key: "username",
      label: "Username",
      value: account.username,
      autocomplete: "username",
      hint: existing ? undefined : USERNAME_HINT,
      error: existing ? null : shown(errors.username),
      disabled: pending,
      onUpdate: (value) => Message.UpdatedField({ field: "username", value }),
    });
    const failed = problem === null ? null : ProblemBanner(h, { error: problem });
    const form = (invite: Access.InvitePreview) => {
      if (signedIn)
        return [
          h.p
            .class("text-xs text-muted-foreground")
            .children(
              previewScopesOf(invite).length > 1
                ? "If you already have a role on any of these scopes, accepting replaces it."
                : "If you already have a role at this scope, accepting replaces it.",
            ),
          failed,
          Button(h, {
            variant: "brand",
            type: "submit",
            loading: pending,
            children: ["Accept invite"],
          }),
        ];
      return [
        username,
        PasswordField(h, {
          key: existing ? "current-password" : "new-password",
          props: {
            label: "Password",
            value: account.password,
            autocomplete: existing ? "current-password" : "new-password",
            strength: !existing,
            hint:
              existing || Str.isNonEmpty(account.password)
                ? undefined
                : `At least ${MIN_PASSWORD} characters.`,
            error: existing ? null : shown(errors.password),
            disabled: pending,
          },
          onEmit: {
            Updated: ({ value }) => Message.UpdatedField({ field: "password", value }),
          },
        }),
        existing
          ? null
          : PasswordField(h, {
              key: "confirm",
              props: {
                label: "Confirm password",
                subject: "confirmation",
                value: account.confirm,
                autocomplete: "new-password",
                error: shown(errors.confirm),
                disabled: pending,
              },
              onEmit: {
                Updated: ({ value }) => Message.UpdatedField({ field: "confirm", value }),
              },
            }),
        RememberMe(h, {
          checked: remember,
          disabled: pending,
          onToggle: (next) => Message.ToggledRemember({ remember: next }),
        }),
        failed,
        Button(h, {
          variant: "brand",
          type: "submit",
          loading: pending,
          children: [existing ? "Sign in" : "Create account and join"],
        }),
        h.p.class("text-center text-xs text-muted-foreground").children(
          existing ? "No account yet? " : "Already have an account? ",
          PlainButton(h)
            .class("touch-target relative rounded-sm text-foreground underline focus-ring")
            .on("click", Message.ClickedSwitch())
            .children(existing ? "Create an account" : "Sign in to accept"),
        ),
      ];
    };
    const body = h.div
      .key("invite")
      .class("contents")
      .children(
        code !== null && Str.isEmpty(code)
          ? Callout(h, {
              tone: "danger",
              title: "This invite link is missing a code",
              children: [h.p("Ask for a new invite link.")],
            })
          : gone
            ? Callout(h, {
                tone: "danger",
                title: "This invite link no longer works",
                children: [
                  h.p(
                    "It has expired, was already used, or was revoked. Ask the person who invited you for a new link.",
                  ),
                ],
              })
            : h.div.class("contents").children(
                ReadState(h, {
                  result: h.queries.invite,
                  what: "this invite",
                  onRetry: Message.ClickedRetry(),
                  children: (invite) => [
                    InviteFacts(h, invite),
                    h.form
                      .key("form")
                      .class("flex flex-col gap-4")
                      .attr("novalidate", "")
                      .on("submit", Message.Submitted(), { preventDefault: true })
                      .children(form(invite)),
                  ],
                }),
              ),
      );
    return signedIn
      ? Page(h, {
          shell: h.reads.viewport.shell,
          title: "You are invited",
          up: { to: paths.fleet, label: "Fleet" },
          width: "form",
          children: [Card(h).children(h.div.class("p-4 desk:p-6").children(body))],
        })
      : SignedOutFrame(h, {
          title: "You are invited",
          children: [
            body,
            h.queries.invite._tag === "Failure" ||
            problem?.status === 404 ||
            (code !== null && Str.isEmpty(code))
              ? Link(h, paths.fleet, "up")
                  .key("home")
                  .class(buttonLook({ variant: "secondary", className: "mt-4" }))
                  .children(Icon(h, "arrowLeft"), "Go home")
              : null,
          ],
        });
  },
});

export const AcceptInviteScreen = AcceptInviteScreenNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      PreviewInvite.layer,
      AcceptInvite.layerLasting,
      SignUpWithInvite.layerLasting,
      OpenPath.layer,
      SayJoined.layer,
    ).pipe(Layer.provide(AccountOrgNodeClient.layer)),
  ),
);

/** The invite before sign-in, which stands outside the shell and its toasts. */
export const SignedOutInvite = Html.component({
  name: "SignedOutInvite",
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => Toaster(h, [AcceptInviteScreen(h, { key: "invite", props: { signedIn: false } })]),
});
