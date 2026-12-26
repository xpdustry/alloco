import { Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { restoreTargetOf } from "../navigation/routes.ts";
import { ChoiceField } from "../operations/ChoiceField.ts";
import { placeQueries, placesOf } from "../operations/placeChoices.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { Page } from "../ui/Page.ts";
import { Viewport } from "../ui/Viewport.ts";
import { BackupPoliciesTab } from "./BackupPoliciesTab.ts";
import { VolumeBackupsPanel } from "./VolumeBackupsPanel.ts";

const isOrgId = Schema.is(Ids.OrgId);
const isProjectId = Schema.is(Ids.ProjectId);

const BackupsScreenMessage = UiSchema.TaggedEnum({
  PickedProject: { projectId: Schema.String },
});

export const BackupsScreen = Html.component({
  name: "BackupsScreen",
  props: Schema.Struct({ search: Schema.String }),
  model: Schema.Struct({ projectId: Schema.String }),
  message: BackupsScreenMessage,
  reads: { viewport: Viewport },
  queries: { me: placeQueries.me, orgs: placeQueries.orgs, projects: placeQueries.projects },
}).make({
  init: () => ({ projectId: "" }),
  update: { PickedProject: (_, { projectId }) => ({ projectId }) },
  view: (h, model) => {
    const { known } = placesOf({
      me: h.queries.me,
      orgs: h.queries.orgs,
      projects: h.queries.projects,
      units: [],
    });
    const projects = known.flatMap(({ kind, id, name, org }) =>
      kind === "Project" && isProjectId(id) && isOrgId(org)
        ? [{ id, organisationId: org, name }]
        : [],
    );
    const target = restoreTargetOf(h.props.search);
    const picked = model.projectId === "" ? target?.projectId : model.projectId;
    const project = projects.find(({ id }) => id === picked) ?? projects[0] ?? null;
    return Page(h, {
      shell: h.reads.viewport.shell,
      title: "Backups",
      children: [
        project === null
          ? EmptyState(h, {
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
