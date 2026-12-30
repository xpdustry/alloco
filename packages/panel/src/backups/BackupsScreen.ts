import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { GetFleet } from "../api/queries.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GetMe } from "../api/session.ts";
import { restoreTargetOf } from "../navigation/routes.ts";
import { ChoiceField } from "../operations/ChoiceField.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { Spinner } from "../ui/Icons.ts";
import { Page } from "../ui/Page.ts";
import { Viewport } from "../ui/Viewport.ts";
import { BackupPoliciesTab } from "./BackupPoliciesTab.ts";
import { VolumeBackupsPanel } from "./VolumeBackupsPanel.ts";

const BackupsScreenMessage = UiSchema.TaggedEnum({
  PickedProject: { projectId: Schema.String },
});

export const BackupsScreen = Html.component({
  name: "BackupsScreen",
  props: Schema.Struct({ search: Schema.String }),
  model: Schema.Struct({ projectId: Schema.String }),
  message: BackupsScreenMessage,
  reads: { viewport: Viewport },
  queries: {
    orgs: { query: GetMe, args: () => ({}) },
    fleets: {
      queryMany: GetFleet,
      args: ({ queries }) =>
        retainedQueryValue(queries.orgs)?.organisations.map(({ id }) => ({
          params: { orgId: id },
        })) ?? [],
    },
  },
}).make({
  init: () => ({ projectId: "" }),
  update: { PickedProject: (_, { projectId }) => ({ projectId }) },
  view: (h, model) => {
    const projects = h.queries.fleets.flatMap(({ result }) =>
      (retainedQueryValue(result)?.projects ?? []).map(({ project }) => project),
    );
    const loading =
      AsyncResult.isInitial(h.queries.orgs) ||
      h.queries.fleets.some(({ result }) => AsyncResult.isInitial(result));
    const failed = h.queries.fleets
      .map(({ result }) => result)
      .find((result) => AsyncResult.isFailure(result));
    const target = restoreTargetOf(h.props.search);
    const picked = model.projectId === "" ? target?.projectId : model.projectId;
    /** Another project's backups do not stand in for the one a link asks for. */
    const missing = picked !== undefined && (loading || failed !== undefined);
    const project =
      projects.find(({ id }) => id === picked) ?? (missing ? null : (projects[0] ?? null));
    return Page(h, {
      shell: h.reads.viewport.shell,
      title: "Backups",
      children: [
        project === null
          ? loading
            ? h.div
                .class("grid place-items-center py-10")
                .attrs({ role: "status", "aria-label": "Loading backups", "data-awaited": "" })
                .children(Spinner(h, "text-muted-foreground"))
            : failed !== undefined
              ? ProblemBanner(h, {
                  title: "Could not load the projects",
                  error: failed.cause,
                  retry: { pending: failed.waiting },
                })
              : EmptyState(h, {
                  icon: "save",
                  title: "No projects",
                  description: "Backups belong to a project. Create one to back up its volumes.",
                })
          : h.div.class("flex min-w-0 flex-col gap-6").children(
              projects.length < 2
                ? null
                : ChoiceField(h, {
                    key: "project",
                    label: "Project",
                    labelShown: true,
                    className: "sm:w-64",
                    value: project.id,
                    choices: projects.map(({ id, name }) => ({ value: id, label: name })),
                    onPick: (projectId) => BackupsScreenMessage.PickedProject({ projectId }),
                  }),
              VolumeBackupsPanel(h, {
                key: project.id,
                props: {
                  organisationId: project.organisationId,
                  projectId: project.id,
                  unitId: null,
                  into: project.id === target?.projectId ? target.volumeId : null,
                },
              }),
              BackupPoliciesTab(h, {
                key: project.organisationId,
                props: { organisationId: project.organisationId },
              }),
            ),
      ],
    });
  },
});
