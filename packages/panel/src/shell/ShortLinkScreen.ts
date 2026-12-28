import { Ids } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { ResolveLink } from "../api/sharedQueries.ts";
import { ExpandAddress } from "../navigation/Navigation.ts";
import { expandLink, LinkKind, paths } from "../navigation/routes.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Spinner } from "../ui/Icons.ts";
import { Gone } from "../ui/NotFound.ts";
import { problemOf } from "../ui/problem.ts";

const ShortLinkMessage = UiSchema.TaggedEnum({
  Resolved: { id: Schema.String, organisationId: Ids.OrgId },
  ClickedRetry: {},
});

const ResolveAgain = Command.make(
  "ResolveAgain",
  { args: { kind: LinkKind, code: Schema.String } },
  (params) => ResolveLink.invalidate({ params }),
);

/** Completes a pasted short link, then gives way to the screen it names. */
const ShortLinkScreenNoDeps = Html.component({
  name: "ShortLinkScreen",
  props: Schema.Struct({
    source: Schema.String,
    kind: LinkKind,
    code: Schema.String,
    rest: Schema.String,
  }),
  model: Schema.Struct({}),
  message: ShortLinkMessage,
  queries: {
    link: {
      query: ResolveLink,
      args: ({ props: { kind, code } }) => ({ params: { kind, code } }),
      onChange: (read) => {
        const target = retainedQueryValue(read);
        return target === null
          ? undefined
          : ShortLinkMessage.Resolved({ id: target.id, organisationId: target.organisationId });
      },
    },
  },
}).make({
  init: () => ({}),
  update: {
    Resolved: ($, target) =>
      $.run(
        ExpandAddress.make({ source: $.props.source, to: expandLink($.props, target) }).pipe(
          Command.asNoop,
        ),
      ),
    ClickedRetry: ($) => {
      const { kind, code } = $.props;
      return $.run(ResolveAgain.make({ kind, code }).pipe(Command.asNoop));
    },
  },
  view: (h) => {
    const { link } = h.queries;
    if (!AsyncResult.isFailure(link))
      return h.div
        .class("grid flex-1 place-items-center py-24")
        .children(Spinner(h, "text-muted-foreground"));
    return problemOf(link.cause).status === 404
      ? Gone(h, { what: "Page", back: { to: paths.fleet, label: "Go home" } })
      : h.div.class("mx-6 py-6").children(
          ProblemBanner(h, {
            error: link.cause,
            retry: { onPress: ShortLinkMessage.ClickedRetry(), pending: link.waiting },
          }),
        );
  },
});

export const ShortLinkScreen = ShortLinkScreenNoDeps.pipe(
  Component.provide(ResolveLink.layerShared),
);
