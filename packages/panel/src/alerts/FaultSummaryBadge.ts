import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { placesOf } from "../operations/placeChoices.ts";
import { Badge } from "../ui/Badge.ts";
import { faultsIn, openFaultQueries } from "./faultQueries.ts";
import { faultSummaryOf } from "./faultSummary.ts";

const MOST = 99;

export const FaultSummaryBadge = Html.component({
  name: "FaultSummaryBadge",
  props: Schema.Struct({}),
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({}),
  queries: openFaultQueries,
}).make({
  init: () => ({}),
  update: {},
  view: (h) => {
    const { unseen, tone, sentence } = faultSummaryOf(faultsIn(h.queries, placesOf(h.queries)));
    return h.span
      .class("inline-flex")
      .attr("role", "status")
      .children(
        tone === null
          ? null
          : Badge(h, { variant: tone, size: "sm", className: "tabular-nums" })
              .attr("aria-hidden", "true")
              .children(unseen > MOST ? `${MOST}+` : `${unseen}`),
        h.span.class("sr-only").children(sentence),
      );
  },
});
