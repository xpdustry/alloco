import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Command, Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { SignIn } from "../api/session.ts";
import { AllocoLogo } from "../ui/AllocoLogo.ts";
import { Button } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Imprime } from "../ui/Imprime.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { TextField } from "../ui/TextField.ts";

const SignInMessage = UiSchema.TaggedEnum({
  UpdatedUsername: { username: Schema.String },
  UpdatedPassword: { password: Schema.String },
  SubmittedForm: {},
  SucceededSignIn: {},
  FailedSignIn: { problem: Problem },
});

export const SignInPage = Html.component({
  name: "SignInPage",
  props: Schema.Struct({}),
  model: Schema.Struct({
    username: Schema.String,
    password: Schema.String,
    pending: Schema.Boolean,
    problem: Schema.NullOr(Problem),
  }),
  message: SignInMessage,
}).make({
  init: () => ({ username: "", password: "", pending: false, problem: null }),
  update: {
    UpdatedUsername: ($, { username }) => $.evolve({ username }),
    UpdatedPassword: ($, { password }) => $.evolve({ password }),
    SubmittedForm: ($) =>
      $.model.pending || Str.isEmpty($.model.username.trim()) || Str.isEmpty($.model.password)
        ? $.model
        : $.evolve({ pending: true, problem: null }).run(
            SignIn.make({
              payload: { username: $.model.username.trim(), password: $.model.password },
            }).pipe(
              Command.match({
                onSuccess: () => SignInMessage.SucceededSignIn(),
                onFailure: (error) => SignInMessage.FailedSignIn({ problem: problemOf(error) }),
              }),
            ),
          ),
    SucceededSignIn: ($) => $.evolve({ password: "" }),
    FailedSignIn: ($, { problem }) => $.evolve({ pending: false, problem }),
  },
  head: () => [Head.title("Sign in - alloco")],
  view: (h, model) =>
    h.main
      .class(
        "visible-frame grid w-full place-items-center overflow-y-auto px-safe desk:px-4 desk:py-8",
      )
      .children(
        h.div
          .class(
            "w-full min-w-0 overflow-clip text-sm phone:self-start desk:max-w-sm desk:rounded-xl desk:bg-card desk:ring-1 desk:ring-foreground/10",
          )
          .children(
            Imprime(h, {
              children: [
                h.header
                  .class(
                    "flex min-h-26 flex-col justify-center gap-2 border-b px-5 pt-4 pb-3 phone:pt-safe-3 desk:px-6",
                  )
                  .children(
                    AllocoLogo(h, true),
                    h.h1.class("font-heading text-xl tracking-heading").children("Sign in"),
                  ),
              ],
            }),
            h.form
              .class("flex flex-col gap-4 p-5 desk:p-6")
              .on("submit", SignInMessage.SubmittedForm(), { preventDefault: true })
              .children(
                TextField(h, {
                  key: "username",
                  label: "Username",
                  value: model.username,
                  autocomplete: "username",
                  onUpdate: (username) => SignInMessage.UpdatedUsername({ username }),
                }),
                TextField(h, {
                  key: "password",
                  label: "Password",
                  type: "password",
                  value: model.password,
                  autocomplete: "current-password",
                  onUpdate: (password) => SignInMessage.UpdatedPassword({ password }),
                }),
                model.problem === null ? null : ProblemBanner(h, { error: model.problem }),
                Button(h, {
                  variant: "brand",
                  type: "submit",
                  loading: model.pending,
                  children: ["Sign in"],
                }),
              ),
          ),
      ),
});
