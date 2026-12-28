import { type Access, DnsResolvers, Gateway } from "@alloco/contract";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { gateOf } from "../account/shared/accessGates.ts";
import { GetDomainSettings } from "../account/shared/accountOrgNodeApi.ts";
import { ReadState } from "../account/shared/ReadState.ts";
import { settingsForm, thenRefetched } from "../account/shared/settingsForm.ts";
import { TitledGroup } from "../account/shared/TitledGroup.ts";
import { RetryReads } from "../api/refetch.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { ControlRow, ValueRow } from "../ui/FormRows.ts";
import { ValueList } from "../ui/ValueList.ts";
import { filled, firstOf, rowProblems } from "../ui/valueRows.ts";
import { UpdateDomainSettings } from "./nodeCommands.ts";

const COPY = {
  key: "resolvers",
  label: "Fallback DNS resolvers",
  description: "IP addresses asked in order when the zone’s nameservers are unreachable.",
};

const resolverProblem = (address: string) => {
  const problem = DnsResolvers.problem(address);
  if (problem !== undefined) return `${address} ${problem}.`;
  return address.length > DnsResolvers.MAX_LENGTH
    ? `Use at most ${DnsResolvers.MAX_LENGTH} characters.`
    : null;
};

const resolverProblems = (rows: ReadonlyArray<string>) =>
  filled(rows).length === 0
    ? ["Enter at least one resolver address."]
    : rowProblems(rows, resolverProblem, { noun: "resolver", max: DnsResolvers.MAX });

const DnsResolversForm = settingsForm({
  name: "DnsResolversForm",
  what: "Domain DNS checks",
  done: "DNS resolvers saved",
  saved: Gateway.DomainSettings,
  draft: Schema.Struct({ resolvers: Schema.Array(Schema.String) }),
  seed: ({ dnsResolvers }) => ({ resolvers: dnsResolvers }),
  words: { resolvers: "the resolvers" },
  blockedBy: ({ resolvers }) => firstOf(resolverProblems(resolvers)),
  changes: ({ resolvers }, { dnsResolvers }) => !Equal.equals(filled(resolvers), dnsResolvers),
  save: ({ revision }, { resolvers }) =>
    UpdateDomainSettings.make({
      payload: { revision, dnsResolvers: filled(resolvers) },
    }).pipe(thenRefetched),
  rows: (h, { draft, disabled, edit }) => [
    ControlRow(h, {
      ...COPY,
      tall: true,
      children: [
        ValueList(h, {
          key: "resolvers",
          props: {
            label: COPY.label,
            noun: "resolver",
            values: draft.resolvers,
            problems: resolverProblems(draft.resolvers),
            max: DnsResolvers.MAX,
            placeholder: "1.1.1.1",
            disabled,
            unlabelled: true,
          },
          onEmit: { Changed: ({ values }) => edit({ resolvers: values }) },
        }),
      ],
    }),
  ],
});

const Message = UiSchema.TaggedEnum({ ClickedRetry: {} });

const SAVE: Access.Check = { action: "node.settings.update", targets: {} };

export const DnsResolversSection = Html.component({
  name: "DnsResolversSection",
  model: Schema.Struct({}),
  message: Message,
  queries: {
    settings: { query: GetDomainSettings, args: () => ({}) },
    gates: { query: CheckAccess, args: () => ({ checks: [SAVE] }) },
  },
}).make({
  init: () => ({}),
  update: { ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)) },
  view: (h) => {
    const gate = gateOf(h.queries.gates, SAVE);
    return TitledGroup(h, {
      id: h.id("dns"),
      icon: "search",
      title: "Domain DNS checks",
      description: "Approve domains in organisation settings to skip TXT verification.",
      children: ReadState(h, {
        result: h.queries.settings,
        what: "the DNS resolvers",
        className: "p-4",
        onRetry: Message.ClickedRetry(),
        children: (settings) => [
          gate.state === "denied"
            ? ValueRow(h, {
                ...COPY,
                children: [
                  h.span.class("font-mono text-xs").children(settings.dnsResolvers.join(", ")),
                ],
              })
            : DnsResolversForm(h, {
                key: "form",
                props: { saved: settings, locked: !gate.allowed },
              }),
        ],
      }),
    });
  },
});
