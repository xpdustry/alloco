import { Catalog, Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Command, Component } from "effect/ui";

import { GetProject } from "../api/sharedQueries.ts";
import { leaveDeleted } from "../navigation/leaveDeleted.ts";
import { makeConfirmAction } from "../ui/makeConfirmAction.ts";
import { DeleteProject, projectsRecipesLayer } from "./projectsRecipesApi.ts";

export class LeaveProject extends Command.Service<LeaveProject>()("panel/LeaveProject", {
  args: { projectId: Ids.ProjectId, home: Schema.String },
  success: Schema.Void,
  error: Schema.Never,
}) {
  static readonly layer = LeaveProject.toLayer(
    Effect.map(
      leaveDeleted,
      (leave) =>
        ({ projectId, home }) =>
          leave(projectId, home, GetProject.peek({ params: { projectId } })),
    ),
  );
}

const { definition } = makeConfirmAction({
  name: "DeleteProjectDialog",
  target: Schema.toType(Catalog.Project),
  describe: ({ name }) => ({
    title: `Delete ${name}?`,
    description:
      "Everyone loses access to it, and its variables are deleted. This cannot be undone.",
    confirmLabel: `Delete ${name}`,
  }),
  run: ({ id, organisationId, name }) =>
    DeleteProject.make({ projectId: id, orgId: organisationId, name }),
  done: ({ name }) => `${name} deleted`,
});

export const DeleteProjectDialog = definition.pipe(Component.provide(projectsRecipesLayer));
