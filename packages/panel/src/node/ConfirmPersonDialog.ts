import { System } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { RevokePersonSessions, UpdatePerson } from "./nodeCommands.ts";

const PersonRequest = Schema.Struct({
  kind: Schema.Literals(["disable", "revoke"]),
  person: System.Person,
});
type PersonRequest = typeof PersonRequest.Type;

const ConfirmPersonMessage = UiSchema.TaggedEnum({
  Opened: { request: PersonRequest },
  Confirmed: {},
  Succeeded: {},
  Failed: { problem: Problem },
  ClickedClose: {},
});
const Message = ConfirmPersonMessage;

const Closed = UiSchema.TaggedEnum({ Closed: {} });

const wordsOf = ({ kind, person }: PersonRequest) =>
  kind === "disable"
    ? {
        title: `Disable ${person.username}?`,
        description:
          "They will no longer be able to sign in, and all active sessions and agent tokens will be revoked. Their account and organisation memberships remain intact if you re-enable them later.",
        confirmLabel: "Disable",
        done: `${person.username} disabled`,
      }
    : {
        title: `Sign ${person.username} out everywhere?`,
        description: `Their active ${person.activeSessionCount === 1 ? "session" : "sessions"} will be ended immediately. They can sign in again with their password.`,
        confirmLabel: "Sign out",
        done: `${person.username} signed out everywhere`,
      };

const NO_WORDS = { title: "", description: "", confirmLabel: "Confirm", done: "" };

export const ConfirmPersonDialog = Html.component({
  name: "ConfirmPersonDialog",
  props: Schema.Struct({ request: Schema.NullOr(PersonRequest) }),
  model: Schema.Struct({
    request: Schema.NullOr(PersonRequest),
    pending: Schema.Boolean,
    problem: Schema.NullOr(Problem),
  }),
  message: Message,
  events: Closed,
}).make({
  init: () => ({ request: null, pending: false, problem: null }),
  onPropsChange: ({ request }, previous) =>
    request !== null && previous.request === null ? Message.Opened({ request }) : undefined,
  update: {
    Opened: ($, { request }) => $.set({ request, pending: false, problem: null }),
    Confirmed: ($) => {
      const { request, pending } = $.model;
      if (request === null || pending) return $.model;
      const params = { personId: request.person.id };
      const settled = {
        onSuccess: () => Message.Succeeded(),
        onFailure: (error: unknown) => Message.Failed({ problem: problemOf(error) }),
      };
      const sending = $.evolve({ pending: true, problem: null });
      return request.kind === "disable"
        ? sending.run(
            UpdatePerson.make({ params, payload: { disabled: true } }).pipe(Command.match(settled)),
          )
        : sending.run(RevokePersonSessions.make({ params }).pipe(Command.match(settled)));
    },
    Succeeded: ($) =>
      $.evolve({ pending: false })
        .send(
          ToastProvider,
          notice("success", $.model.request === null ? "Done" : wordsOf($.model.request).done),
        )
        .emit(Closed.Closed()),
    Failed: ($, { problem }) => $.evolve({ pending: false, problem }),
    ClickedClose: ($) => $.emit(Closed.Closed()),
  },
  view: (h, { request, pending, problem }) => {
    const { title, description, confirmLabel } = request === null ? NO_WORDS : wordsOf(request);
    return ConfirmDialog(h, {
      key: "confirm",
      props: {
        open: h.props.request !== null,
        title,
        description,
        confirmLabel,
        pending,
        problem,
      },
      onEmit: {
        Confirmed: () => Message.Confirmed(),
        Closed: () => Message.ClickedClose(),
      },
    });
  },
});
