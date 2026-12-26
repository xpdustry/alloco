import type { Ids } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { paths } from "../navigation/routes.ts";
import { buttonLook } from "../ui/Button.ts";
import { Callout, ProblemBanner } from "../ui/Callout.ts";
import { Link } from "../ui/Link.ts";
import type { Problem } from "../ui/problem.ts";

/** Why a restore failed. After a lost answer it may be running, and a second one would replace the files again. */
export const RestoreProblem = <M>(h: Html.H<M>, problem: Problem, projectId: Ids.ProjectId) =>
  h.div.class("flex flex-col gap-4").children(
    problem.unconfirmed === true
      ? Callout(h, {
          tone: "warning",
          raised: true,
          title: problem.title,
          children: ["It may be running already. Look under Operations before you start another."],
          actions: [
            Link(h, paths.project(projectId, "history"))
              .class(buttonLook({ size: "sm" }))
              .children("Open activity"),
          ],
        })
      : ProblemBanner(h, { error: problem }),
  );
