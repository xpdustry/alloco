import { Sources } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { notice } from "../ui/notices.ts";
import { troubleOf } from "./settings/unitSourceView.ts";

const DeployNewsMessage = UiSchema.TaggedEnum({ SawEnd: {} });

/** Says on every tab that a deploy failed, was called off or found nothing new. */
export const DeployNews = Html.component({
  name: "DeployNews",
  props: Schema.Struct({ name: Schema.String, view: Schema.toType(Sources.UnitSourceView) }),
  model: Schema.Struct({}),
  message: DeployNewsMessage,
}).make({
  init: () => ({}),
  onPropsChange: ({ view: { deploy } }, { view: { deploy: before } }) =>
    deploy !== null &&
    deploy.finishedAt !== null &&
    (deploy.operationId !== before?.operationId || before.finishedAt === null)
      ? DeployNewsMessage.SawEnd()
      : undefined,
  update: {
    SawEnd: ($) => {
      const { name, view } = $.props;
      const next = $.set($.model);
      if (view.deploy?.upToDate === true)
        return next.send(ToastProvider, notice("info", `${name} already has the newest image`));
      if (view.deploy?.state === "cancelled")
        return next.send(
          ToastProvider,
          notice("info", `${name} was not deployed`, view.deploy.error ?? undefined),
        );
      const trouble = troubleOf(view, name);
      return trouble === null
        ? next
        : next.send(ToastProvider, notice("danger", `Could not deploy ${name}`, trouble.text));
    },
  },
  view: (h) => h.div.attr("hidden", ""),
});
