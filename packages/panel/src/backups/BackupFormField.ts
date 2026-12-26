import type { Ids } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { paths } from "../navigation/routes.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Icon } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import type { Problem } from "../ui/problem.ts";

export const WarningNote = <M>(h: Html.H<M>, text: string) =>
  h.p
    .class(
      "flex items-start gap-2 rounded-lg border border-warning-border bg-warning-surface px-3 py-2 text-sm wrap-anywhere text-warning-foreground",
    )
    .attr("role", "status")
    .children(Icon(h, "alert", "mt-0.5"), h.span.class("min-w-0").children(text));

/** Why a restore failed. After a lost answer it may be running, and a second one would replace the files again. */
export const RestoreProblem = <M>(h: Html.H<M>, problem: Problem, projectId: Ids.ProjectId) =>
  h.div
    .class("flex flex-col gap-4")
    .children(
      ProblemBanner(h, { error: problem }),
      problem.unconfirmed === true
        ? h.p
            .class("text-sm")
            .children(
              "It may be running already. Before you start another one, look under Operations in ",
              Link(h, paths.project(projectId, "history"))
                .class("font-medium underline underline-offset-4")
                .children("the project's activity"),
              ".",
            )
        : null,
    );
