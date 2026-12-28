import { Builds, type Gateway, Ids } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { ListIntegrations } from "../api/sharedQueries.ts";
import { UnitTextField } from "../server/settings/unitFormFields.ts";
import { Advanced } from "../ui/Advanced.ts";
import { buttonLook } from "../ui/Button.ts";
import { InlineCallout, ProblemBanner } from "../ui/Callout.ts";
import { Icon } from "../ui/Icons.ts";
import { Menu } from "../ui/Menu.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { SelectField } from "../ui/SelectField.ts";
import { BuildArgsEditor } from "./BuildArgsEditor.ts";
import {
  BuildArgDraft,
  buildCreateOf,
  BuildSourceDraft,
  buildSourceProblems,
  dockerfileLabel,
  EMPTY_BUILD_SOURCE,
  isBuildable,
  isBuildSourceEdited,
  recentRepositories,
  repositoryLabel,
  SavedBuildSource,
} from "./buildSourceView.ts";

const TextFieldName = Schema.Literals(["repository", "ref", "context", "dockerfile"]);

export const BuildSourceMessage = UiSchema.TaggedEnum({
  UpdatedText: { field: TextFieldName, value: Schema.String },
  PickedIntegration: { integrationId: Schema.NullOr(Ids.IntegrationId) },
  PickedRecent: {
    repository: Schema.String,
    ref: Schema.String,
    context: Schema.String,
    dockerfile: Schema.String,
    integrationId: Schema.NullOr(Ids.IntegrationId),
  },
  ChangedArgs: { args: Schema.Array(BuildArgDraft) },
  ToggledAdvanced: { open: Schema.Boolean },
  SubmittedForm: {},
  ReceivedProblem: {},
});

const BuildCreate = Schema.Redacted(Schema.toType(Builds.BuildCreate));

export const BuildSourceEvents = UiSchema.TaggedEnum({
  /** Without a build while something in the form stops it. */
  Edited: { edited: Schema.Boolean, build: Schema.NullOr(BuildCreate) },
  Submitted: { build: BuildCreate },
});

const ProblemNotice = Html.ref("BuildSourceProblem", "div");

const NO_INTEGRATION = "none";
const REFUSED: ReadonlySet<number | null> = new Set([401, 403, 404]);
const isRefused = (cause: unknown) => REFUSED.has(problemOf(cause).status);
const isIntegrationId = Schema.is(Ids.IntegrationId);

const argsSummary = ({ args }: BuildSourceDraft) => {
  const named = args.filter(({ name }) => name.trim() !== "").length;
  return named === 0 ? "Build arguments" : `${named} build argument${named === 1 ? "" : "s"}`;
};

const RecentMenu = (
  h: Html.H<typeof BuildSourceMessage.Type>,
  recent: ReadonlyArray<Builds.Build>,
  current: string,
) => {
  const repositories = recentRepositories(recent);
  return repositories.length === 0
    ? null
    : h.div
        .key("recent")
        .class("justify-self-start sm:col-span-2")
        .children(
          Menu(h, {
            key: "recent",
            props: {
              label: "Recent repositories",
              look: buttonLook({ variant: "outline", size: "toolbar" }),
              align: "start",
              entries: repositories.map(({ repository }) => ({
                value: repository,
                label: repositoryLabel(repository),
                ...(repository === current ? { current: true } : {}),
              })),
            },
            onEmit: {
              Picked: ({ value }) => {
                const build = repositories.find(({ repository }) => repository === value);
                return build === undefined
                  ? undefined
                  : BuildSourceMessage.PickedRecent({
                      repository: build.repository,
                      ref: build.ref,
                      context: build.context,
                      dockerfile: build.dockerfile,
                      integrationId: build.integrationId,
                    });
              },
            },
            slots: { trigger: ["Recent repositories", Icon(h, "chevronDown", "size-4")] },
          }),
        );
};

const AccessField = (
  h: Html.H<typeof BuildSourceMessage.Type>,
  options: {
    readonly accounts: ReadonlyArray<Pick<Gateway.Integration, "id" | "name" | "address">>;
    readonly picked: Ids.IntegrationId | null;
    readonly missing: boolean;
    readonly disabled: boolean;
  },
) => {
  const { accounts, picked, missing, disabled } = options;
  return SelectField(h, {
    key: "integration",
    props: {
      labelLook: "plain",
      label: "Access",
      value: missing ? null : (picked ?? NO_INTEGRATION),
      placeholder: "Choose access",
      disabled,
      ...(missing ? { hint: "Choose an available Git integration." } : {}),
      options: [
        { value: NO_INTEGRATION, label: "Public repository" },
        ...accounts.map(({ id, name, address }) => ({
          value: id,
          label: `${name} (${address})`,
        })),
      ],
    },
    onEmit: {
      Picked: ({ value }) =>
        BuildSourceMessage.PickedIntegration({
          integrationId: isIntegrationId(value) ? value : null,
        }),
    },
  });
};

export const BuildSourceForm = Html.component({
  name: "BuildSourceForm",
  props: Schema.Struct({
    orgId: Ids.OrgId,
    formId: Schema.String,
    recent: Schema.Array(Schema.toType(Builds.Build)),
    pending: Schema.Boolean,
    problem: Schema.NullOr(Problem),
    /** The source to start from. The caller then has the form around the fields and submits it. */
    saved: Schema.optionalKey(SavedBuildSource),
  }),
  model: Schema.Struct({
    draft: BuildSourceDraft,
    /** What the draft started from. A saved source that arrives later is another one to start from. */
    saved: Schema.NullOr(SavedBuildSource),
    advanced: Schema.Boolean,
  }),
  message: BuildSourceMessage,
  events: BuildSourceEvents,
  queries: {
    integrations: {
      query: ListIntegrations,
      args: ({ props }) => ({ params: { orgId: props.orgId } }),
    },
  },
}).make({
  init: ({ props: { saved = null } }) => ({
    draft: saved?.draft ?? EMPTY_BUILD_SOURCE,
    saved,
    advanced: false,
  }),
  onPropsChange: ({ problem }, previous) =>
    problem !== null && previous.problem === null
      ? BuildSourceMessage.ReceivedProblem()
      : undefined,
  update: ($, message) => {
    const edit = (fields: Partial<BuildSourceDraft>) => {
      const { saved } = $.model;
      const draft = { ...$.model.draft, ...fields };
      return $.evolve({ draft }).emit(
        BuildSourceEvents.Edited({
          edited: isBuildSourceEdited(draft, saved?.draft),
          build: isBuildable(draft) ? Redacted.make(buildCreateOf(draft, saved)) : null,
        }),
      );
    };
    return BuildSourceMessage.match(message, {
      UpdatedText: ({ field, value }) => edit({ [field]: value }),
      PickedIntegration: ({ integrationId }) => edit({ integrationId }),
      PickedRecent: ({ _tag, ...source }) => edit({ ...EMPTY_BUILD_SOURCE, ...source }),
      ChangedArgs: ({ args }) => edit({ args }),
      ToggledAdvanced: ({ open }) => $.evolve({ advanced: open }),
      ReceivedProblem: () =>
        $.run(
          HtmlCommand.ScrollIntoView.make({
            ref: ProblemNotice,
            options: { block: "nearest" },
          }).pipe(Command.asNoop),
        ),
      SubmittedForm: () => {
        const { draft } = $.model;
        if ($.props.pending) return $.model;
        return isBuildable(draft)
          ? $.emit(BuildSourceEvents.Submitted({ build: Redacted.make(buildCreateOf(draft)) }))
          : $.model;
      },
    });
  },
  view: (h, { draft, advanced, saved }) => {
    const { formId, recent, pending, problem } = h.props;
    const problems = buildSourceProblems(draft);
    const integrations = h.queries.integrations;
    const accounts =
      retainedQueryValue(integrations)?.integrations.filter(({ kind }) => kind === "git") ?? [];
    const missing =
      draft.integrationId !== null && !accounts.some(({ id }) => id === draft.integrationId);
    const showAccess = accounts.length > 0 || missing;
    const text = (field: typeof TextFieldName.Type) => ({
      mono: true,
      value: draft[field],
      disabled: pending,
      onUpdate: (value: string) => BuildSourceMessage.UpdatedText({ field, value }),
    });
    const frame =
      saved === null
        ? h.form
            .id(formId)
            .on("submit", BuildSourceMessage.SubmittedForm(), { preventDefault: true })
        : h.div.id(formId);
    return frame
      .class("grid min-w-0 gap-4 sm:grid-cols-2")
      .attrs({ autocapitalize: "none", autocorrect: "off" })
      .children(
        RecentMenu(h, recent, draft.repository),
        UnitTextField(h, {
          key: "repository",
          className: "sm:col-span-2",
          label: showAccess ? "Repository" : "Public repository",
          placeholder: "https://host/org/repo",
          error: draft.repository.trim() === "" ? null : problems.repository,
          decorate: (input) => input.attr("inputmode", "url"),
          ...text("repository"),
        }),
        UnitTextField(h, {
          key: "ref",
          className: showAccess ? "" : "sm:col-span-2",
          label: "Branch, tag, or commit",
          placeholder: "main",
          error: problems.ref,
          ...text("ref"),
        }),
        showAccess
          ? AccessField(h, { accounts, picked: draft.integrationId, missing, disabled: pending })
          : null,
        AsyncResult.isFailure(integrations) &&
          retainedQueryValue(integrations) === null &&
          !isRefused(integrations.cause)
          ? h.div
              .key("integrations-failed")
              .class("sm:col-span-2")
              .children(
                InlineCallout(h, {
                  tone: "warning",
                  text: "Couldn’t load Git integrations for private repositories.",
                }),
              )
          : null,
        UnitTextField(h, {
          key: "context",
          label: "Build folder",
          placeholder: "Whole repository",
          hint: "The part of the repository that Docker gets, its build context. Leave it empty for the whole repository.",
          error: problems.context,
          ...text("context"),
        }),
        UnitTextField(h, {
          key: "dockerfile",
          label: "Dockerfile",
          placeholder: "Dockerfile",
          hint: `Builds ${dockerfileLabel(draft)}. The path starts in the build folder.`,
          error: problems.dockerfile,
          ...text("dockerfile"),
        }),
        saved?.knowsArgs === false
          ? h.p
              .key("args-unread")
              .class("text-xs text-muted-foreground sm:col-span-2")
              .children("The build arguments could not be read. A deploy keeps them as they are.")
          : Advanced(h, {
              key: "advanced",
              className: "sm:col-span-2",
              summary: argsSummary(draft),
              open: advanced,
              invalid: problems.args.some((each) => each !== null),
              onToggle: (open) => BuildSourceMessage.ToggledAdvanced({ open }),
              children: [
                BuildArgsEditor(h, {
                  key: "args",
                  props: { args: draft.args, disabled: pending },
                  onEmit: { Changed: ({ args }) => BuildSourceMessage.ChangedArgs({ args }) },
                }),
              ],
            }),
        problem === null
          ? null
          : h.div
              .key("problem")
              .ref(ProblemNotice)
              .class("sm:col-span-2")
              .children(ProblemBanner(h, { title: "Could not start the build", error: problem })),
      );
  },
});
