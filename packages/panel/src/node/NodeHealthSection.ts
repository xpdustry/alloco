import { type Access, Bytes, type Catalog, type Ids } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Command, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { gateOf } from "../account/shared/accessGates.ts";
import { GetNodeHealth, GetSystemUpdate } from "../account/shared/accountOrgNodeApi.ts";
import { queryStream } from "../account/shared/pageAddress.ts";
import { ReadState } from "../account/shared/ReadState.ts";
import { ListOrganisations } from "../api/queries.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { ReplaceView } from "../navigation/Navigation.ts";
import { paths } from "../navigation/routes.ts";
import { PlainButton } from "../ui/Button.ts";
import { Card } from "../ui/Card.ts";
import { CopyValue } from "../ui/CopyValue.ts";
import { FoldContent, Folding } from "../ui/Fold.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { GroupHead } from "../ui/Group.ts";
import { Icon } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { failureNotice, notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { RelativeTime } from "../ui/RelativeTime.ts";
import { HealthStorage } from "./HealthStorage.ts";
import { HealthVolumes } from "./HealthVolumes.ts";
import { RecheckNodeHealth } from "./nodeCommands.ts";
import { countChecks, HEALTH_LOOKS, healthSummaryOf } from "./nodeHealthReport.ts";
import { SyncGatewayButton } from "./SyncGatewayButton.ts";

type Check = Catalog.NodeHealthCheck;

const NodeHealthMessage = UiSchema.TaggedEnum({
  ClickedRecheck: {},
  SucceededRecheck: {},
  FailedRecheck: { problem: Problem },
  Folded: { id: Schema.String, open: Schema.Boolean },
  LearnedAddress: { search: Schema.String },
  ClickedRetry: {},
});
const Message = NodeHealthMessage;
type Message = typeof Message.Type;

const RECHECK: Access.Check = { action: "node.settings.update", targets: {} };

const VIEW = "check";
const ALL_CLOSED = "none";

const inSystem = (section: string) => `${paths.node("system")}?section=${section}`;
const PLACES: Readonly<Record<string, { readonly to: string; readonly label: string }>> = {
  "last-update": { to: paths.node("system"), label: "Updates" },
  "master-key-backup": { to: inSystem("master-key"), label: "Master key" },
  "offsite-database-backup": { to: inSystem("off-site-copies"), label: "Off-site copies" },
  readiness: { to: paths.node("logs"), label: "Node logs" },
};

const SYNCED = new Set(["gateway-admin", "gateway-overlay", "gateway-ports"]);

const linksOf = ({ id, organisations = [], storage }: Check) => {
  const place =
    (storage?.buildCacheBytes ?? 0) > 0
      ? { to: inSystem("builds"), label: "Build disk limit" }
      : PLACES[id];
  return [
    ...organisations.map((org) => ({ to: paths.organisation(org.id, "budget"), label: org.name })),
    ...(place === undefined ? [] : [place]),
  ];
};

const FoldRow = <const T extends View.Children<Message>, const C extends View.Children<Message>>(
  h: Html.H<Message>,
  options: { readonly id: string; readonly open: boolean; readonly head: T; readonly children: C },
) =>
  Folding(h, {
    key: options.id,
    open: options.open,
    onToggle: (open) => Message.Folded({ id: options.id, open }),
    view: (fold) =>
      fold
        .root(h.div)
        .children(
          fold
            .trigger(
              PlainButton(h).class(
                "group/row flex min-h-11 w-full items-center gap-3 px-4 py-2.5 text-left text-sm focus-ring-inset transition-colors hover:bg-accent/40 focus-visible:bg-accent/40",
              ),
            )
            .children(
              options.head,
              Icon(
                h,
                "chevronRight",
                "shrink-0 text-muted-foreground transition-transform duration-200 ease-panel group-data-panel-open/row:rotate-90 motion-reduce:transition-none",
              ),
            ),
          FoldContent(h, fold, options.children),
        ),
  });

const MOMENT = /(?: (?:at|on))? (\d{4}-\d{2}-\d{2}T[\d:.]+Z)/u;

/** The node writes a moment in ISO 8601. What it quotes may only look like one. */
const withMoments = (h: Html.H<Message>, text: string) =>
  text.split(MOMENT).map((part, index) =>
    index % 2 === 0
      ? part
      : h.span.key(`${index}`).children(
          " ",
          Option.match(DateTime.make(part), {
            onNone: () => part,
            onSome: (at) => RelativeTime(h, { key: `${index}`, props: { at } }),
          }),
        ),
  );

const Step = (h: Html.H<Message>, step: Catalog.HealthStep, key: string) => {
  if ("command" in step)
    return CopyValue(h, { key, props: { text: step.command, what: "Command", long: "wrap" } });
  if ("heading" in step)
    return h.h4.key(key).class("font-medium not-first:mt-3").children(step.heading);
  if ("choices" in step)
    return h.ul
      .key(key)
      .class("flex list-disc flex-col gap-1 pl-4 marker:text-muted-foreground")
      .children(step.choices.map((text) => h.li.key(text).children(text)));
  if ("path" in step)
    return h.div
      .key(key)
      .class("flex max-w-full min-w-0 flex-wrap items-baseline gap-x-2")
      .children(
        h.span.children(step.name),
        CopyValue(h, {
          key: "path",
          props: {
            text: step.path,
            what: "Directory",
            label: `Copy the directory of ${step.name}`,
            long: "wrap",
          },
        }),
      );
  return h.p.key(key).children(step.text);
};

const Steps = (h: Html.H<Message>, steps: ReadonlyArray<Catalog.HealthStep>) =>
  h.div
    .class("copy-room flex flex-col items-start gap-1.5 text-sm")
    .children(steps.map((step, index) => Step(h, step, `${index}`)));

const ProblemRow = (
  h: Html.H<Message>,
  check: Check,
  open: boolean,
  nameOf: (id: Ids.OrgId) => string | null,
) => {
  const { id, status, title, found, effect, fix, ranAt, volumes = [], storage } = check;
  const { icon, tint } = HEALTH_LOOKS[status];
  const owners = [...new Set(volumes.map(({ organisationId }) => organisationId))];
  const links = linksOf(check);
  return FoldRow(h, {
    id,
    open,
    head: [
      Icon(h, icon, tint),
      h.span
        .class("flex min-w-0 flex-1 flex-col")
        .children(
          h.span.class("font-medium wrap-anywhere").children(title),
          h.span
            .class("text-xs wrap-anywhere text-muted-foreground", !open && "line-clamp-2")
            .children(withMoments(h, found)),
        ),
      storage === undefined
        ? null
        : h.span
            .class("shrink-0 text-xs text-muted-foreground tabular-nums @max-lg/group:hidden")
            .children(
              `${Bytes.format(storage.availableBytes)} of ${Bytes.format(storage.totalBytes)} free`,
            ),
    ],
    children: [
      h.div.class("flex min-w-0 flex-col gap-3 px-4 pt-1 pb-4 wrap-anywhere sm:pl-11").children(
        fix === null ? null : Steps(h, fix),
        SYNCED.has(id)
          ? h.div.children(SyncGatewayButton(h, { key: "sync", props: { size: "sm" } }))
          : null,
        storage === undefined ? null : HealthStorage(h, storage),
        ...owners.map((organisationId) =>
          HealthVolumes(h, {
            key: `volumes:${organisationId}`,
            props: {
              organisationId,
              heading:
                owners.length === 1 ? null : (nameOf(organisationId) ?? "Another organisation"),
              volumes: volumes.filter((volume) => volume.organisationId === organisationId),
            },
          }),
        ),
        links.length === 0
          ? null
          : h.div.class("flex flex-wrap gap-x-4").children(
              links.map(({ to, label }) =>
                Link(h, to)
                  .key(to)
                  .class(
                    "inline-flex min-h-7 items-center gap-1 rounded text-xs font-medium focus-ring hover:underline pointer-coarse:min-h-11",
                  )
                  .children(label, Icon(h, "chevronRight", "size-3.5")),
              ),
            ),
        h.p
          .class("text-xs text-muted-foreground")
          .children(`${effect} Checked `, RelativeTime(h, { key: "ran", props: { at: ranAt } })),
      ),
    ],
  });
};

const CheckList = (
  h: Html.H<Message>,
  options: {
    readonly id: string;
    readonly label: string;
    readonly checks: ReadonlyArray<Check>;
    readonly open: boolean;
  },
) =>
  options.checks.length === 0
    ? null
    : Card(h).children(
        FoldRow(h, {
          id: options.id,
          open: options.open,
          head: [
            Icon(
              h,
              options.id === "passed" ? "check" : "history",
              options.id === "passed" ? "text-success" : "text-muted-foreground",
            ),
            h.span.class("flex-1").children(options.label),
          ],
          children: [
            h.ul.class("divide-y divide-border/60 border-t border-border/60").children(
              options.checks.map(({ id, title, found }) =>
                h.li
                  .key(id)
                  .class("flex flex-col gap-0.5 px-4 py-2.5 text-xs wrap-anywhere sm:pl-11")
                  .children(
                    h.span.class("font-medium").children(title),
                    h.span.class("text-muted-foreground").children(withMoments(h, found)),
                  ),
              ),
            ),
          ],
        }),
      );

export const NodeHealthSection = Html.component({
  name: "NodeHealthSection",
  model: Schema.Struct({ checking: Schema.Boolean, asked: Schema.NullOr(Schema.String) }),
  message: Message,
  queries: {
    health: { query: GetNodeHealth, args: () => ({}) },
    update: { query: GetSystemUpdate, args: () => ({}) },
    gates: { query: CheckAccess, args: () => ({ checks: [RECHECK] }) },
    organisations: { query: ListOrganisations, args: () => ({}) },
  },
}).make({
  init: () => ({ checking: false, asked: null }),
  subscriptions: () => [queryStream(({ search }) => Message.LearnedAddress({ search }))],
  update: {
    ClickedRecheck: ($) =>
      $.model.checking
        ? $.model
        : $.evolve({ checking: true }).run(
            RecheckNodeHealth.make({}).pipe(
              Command.match({
                onSuccess: () => Message.SucceededRecheck(),
                onFailure: (error) => Message.FailedRecheck({ problem: problemOf(error) }),
              }),
            ),
          ),
    SucceededRecheck: ($) =>
      $.evolve({ checking: false }).send(ToastProvider, notice("success", "Health checks updated")),
    FailedRecheck: ($, { problem }) =>
      $.evolve({ checking: false }).send(
        ToastProvider,
        failureNotice("Could not run the checks", problem),
      ),
    Folded: ($, { id, open }) => {
      const asked = open ? id : ALL_CLOSED;
      return $.evolve({ asked }).run(
        ReplaceView.make({ name: VIEW, value: asked }).pipe(Command.asNoop),
      );
    },
    LearnedAddress: ($, { search }) => $.evolve({ asked: new URLSearchParams(search).get(VIEW) }),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h, { checking, asked }) => {
    const report = retainedQueryValue(h.queries.health)?.report;
    const update = retainedQueryValue(h.queries.update);
    const { broken, notes, unknown, passed, total, verdict, oldest } = healthSummaryOf(
      report?.checks ?? [],
      update,
    );
    const open = asked ?? broken[0]?.id;
    const organisations = retainedQueryValue(h.queries.organisations)?.organisations;
    const nameOf = (id: Ids.OrgId) => organisations?.find((each) => each.id === id)?.name ?? null;
    const group = (title: string, note: string, checks: ReadonlyArray<Check>) =>
      checks.length === 0
        ? null
        : h.div
            .key(title)
            .class("flex flex-col gap-2")
            .children(
              h.h3
                .id(h.id(title))
                .class("flex items-baseline gap-2 text-xs font-semibold")
                .children(title, h.span.class("font-normal text-muted-foreground").children(note)),
              Card(h).children(
                h.ul
                  .class("divide-y divide-border/60")
                  .attr("aria-labelledby", h.id(title))
                  .children(
                    checks.map((check) =>
                      h.li.key(check.id).children(ProblemRow(h, check, open === check.id, nameOf)),
                    ),
                  ),
              ),
            );
    return h.section
      .class("@container/group flex min-w-0 flex-col gap-3")
      .attrs({ "data-slot": "group", "aria-labelledby": h.id("health") })
      .children(
        GroupHead(h, {
          id: h.id("health"),
          icon: "pulse",
          title: report === undefined ? "Health" : verdict,
          ...(oldest === null
            ? {}
            : {
                about: [
                  `${passed.length} of ${total} checks passed, oldest result `,
                  RelativeTime(h, { key: "oldest", props: { at: oldest } }),
                ],
              }),
          actions: [
            GatedButton(h, {
              key: "recheck",
              props: {
                label: "Run checks",
                icon: "restart",
                gate: gateOf(h.queries.gates, RECHECK),
                loading: checking,
              },
              onEmit: { Pressed: () => Message.ClickedRecheck() },
            }),
          ],
        }),
        ReadState(h, {
          result: h.queries.health,
          what: "the health checks",
          onRetry: Message.ClickedRetry(),
          children: () => [
            group("Fix these", "", broken),
            group("Good to know", broken.length > 0 ? "nothing is broken" : "", notes),
            CheckList(h, {
              id: "unknown",
              label: `${countChecks(unknown.length)} to run again`,
              checks: unknown,
              open: open === "unknown",
            }),
            CheckList(h, {
              id: "passed",
              label: `${countChecks(passed.length)} passed`,
              checks: passed,
              open: open === "passed" || passed.some(({ id }) => id === open),
            }),
          ],
        }),
      );
  },
});
