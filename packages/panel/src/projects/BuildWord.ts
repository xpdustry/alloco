import { Builds } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GetOperation } from "../api/sharedQueries.ts";
import { formatDuration } from "../ui/clock.ts";
import { Icon } from "../ui/Icons.ts";
import { nowStream } from "../ui/RelativeTime.ts";
import { BUILD_STATES } from "./buildSourceView.ts";
import { STAGE_WORDS, stageOf } from "./buildStages.ts";

const BuildProp = Schema.toType(Builds.Build);

/** A build's state in a word. A running build says which step it is on. */
export const BuildWord = Html.component({
  name: "BuildWord",
  props: Schema.Struct({
    build: BuildProp,
    /** Keeps the room of the widest step, for a badge that must not change size. */
    steady: Schema.optionalKey(Schema.Boolean),
  }),
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({}),
  queries: {
    operation: {
      query: GetOperation,
      args: ({ props: { build } }) =>
        build.state === "running" ? { params: { operationId: build.operationId } } : undefined,
    },
  },
}).make({
  init: () => ({}),
  update: {},
  view: (h) => {
    const { build, steady = false } = h.props;
    if (build.state !== "running") return h.span(BUILD_STATES[build.state].label);
    const stage = h.span
      .attr("data-slot", "build-stage")
      .children(stageOf(retainedQueryValue(h.queries.operation)?.operation.steps));
    if (!steady) return stage;
    return h.span.class("inline-grid justify-items-center").children(
      STAGE_WORDS.map((word) =>
        h.span
          .key(word)
          .class("invisible col-start-1 row-start-1 select-none")
          .attr("aria-hidden", "true")
          .children(word),
      ),
      h.span.key("stage").class("col-start-1 row-start-1").children(stage),
    );
  },
});

const DurationMessage = UiSchema.TaggedEnum({ Ticked: { now: Schema.DateTimeUtc } });
const FIRST_TICK = 15_000;

/** The clock ticks every 15 seconds, so it may still be behind a new build. */
export const BuildDuration = Html.component({
  name: "BuildDuration",
  props: Schema.Struct({ build: BuildProp }),
  model: Schema.Struct({ now: Schema.NullOr(Schema.DateTimeUtc) }),
  message: DurationMessage,
}).make({
  init: () => ({ now: null }),
  update: { Ticked: ($, { now }) => $.set({ now }) },
  subscriptions: ({ props }) =>
    props.build.finishedAt === null ? [nowStream((now) => DurationMessage.Ticked({ now }))] : [],
  view: (h, { now }) => {
    const { createdAt, finishedAt } = h.props.build;
    const until = finishedAt ?? now ?? createdAt;
    const fresh =
      finishedAt === null &&
      DateTime.toEpochMillis(until) - DateTime.toEpochMillis(createdAt) < FIRST_TICK;
    return h.span
      .class("inline-flex items-center gap-1 whitespace-nowrap tabular-nums")
      .children(
        Icon(h, "timer", "size-3.5"),
        h.span.class("sr-only").children("Duration "),
        fresh ? "<15 s" : formatDuration(createdAt, until),
      );
  },
});
