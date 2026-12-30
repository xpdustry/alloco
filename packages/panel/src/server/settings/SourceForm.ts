import { Builds, Catalog, Ids, Sources } from "@alloco/contract";
import * as Equal from "effect/Equal";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { BuildSourceForm } from "../../projects/BuildSourceForm.ts";
import { savedBuildSource } from "../../projects/buildSourceView.ts";
import { TextRow, WideRow } from "../../ui/FormRows.ts";
import { Problem, problemOf } from "../../ui/problem.ts";
import { thenRefetched, UnsavedForm } from "../../ui/settingsForm.ts";
import {
  FormOrder,
  holdUnsaved,
  SaveUnsaved,
  SettleUnsaved,
  SOURCE_FORM as NAME,
} from "../../ui/UnsavedForms.ts";
import { DeployUnit } from "./unitSourceApi.ts";
import { imageProblem } from "./unitSourceView.ts";

const settled = SettleUnsaved.make({ name: NAME }).pipe(Command.asNoop);

const Base = Schema.Struct({
  source: Schema.toType(Sources.UnitSource),
  /** The arguments of the build that runs, or null while they cannot be read. */
  args: Schema.NullOr(Schema.toType(Builds.Build.fields.args)),
});

const Edit = Schema.Struct({
  base: Base,
  image: Schema.NullOr(Schema.String),
  /** Null while something in the form stops it. */
  next: Schema.NullOr(Schema.Redacted(Schema.toType(Sources.DeploySource))),
});
type Edit = typeof Edit.Type;

const Message = UiSchema.TaggedEnum({
  EditedImage: { image: Schema.String },
  EditedGit: {
    edited: Schema.Boolean,
    build: Schema.NullOr(Schema.Redacted(Schema.toType(Builds.BuildCreate))),
  },
  Submitted: {},
  Ordered: { order: FormOrder },
  StartedDeploy: { operationId: Ids.OperationId },
  FailedDeploy: { problem: Problem },
  SawChange: { landed: Schema.NullOr(Ids.OperationId) },
});

const Model = Schema.Struct({
  edit: Schema.NullOr(Edit),
  /** The deploy that carries the edit, and the one shown when it was asked for. */
  sent: Schema.NullOr(
    Schema.Struct({ operationId: Ids.OperationId, after: Schema.NullOr(Ids.OperationId) }),
  ),
  frozen: Schema.Boolean,
  problem: Schema.NullOr(Problem),
  /** Each round starts the fields again from the saved source. */
  round: Schema.Int,
});

const Props = Schema.Struct({
  unit: Catalog.Unit,
  orgId: Ids.OrgId,
  ...Base.fields,
  deploy: Schema.NullOr(Schema.toType(Sources.UnitDeploy)),
});
type Props = typeof Props.Type;

const stateOf = ({ edit, sent }: typeof Model.Type, { source, args, deploy }: Props) => {
  const shown = deploy?.operationId ?? null;
  const carried =
    sent !== null &&
    (shown === sent.after ||
      (shown === sent.operationId && deploy?.state !== "failed" && deploy?.state !== "cancelled"));
  const dirty = edit !== null && !carried;
  const moved =
    dirty &&
    !(
      Equal.equals(edit.base.source, source) &&
      (edit.base.args === null || Equal.equals(edit.base.args, args))
    );
  return { dirty, moved };
};

const landedIn = ({ deploy }: Props) => (deploy?.state === "done" ? deploy.operationId : null);

export const SourceForm = Html.component({
  name: "SourceForm",
  props: Props,
  model: Model,
  message: Message,
}).make({
  init: () => ({ edit: null, sent: null, frozen: false, problem: null, round: 0 }),
  onPropsChange: (props, previous) => {
    const landed = landedIn(props);
    return landed !== landedIn(previous) ||
      !Equal.equals(props.source, previous.source) ||
      !Equal.equals(props.args, previous.args)
      ? Message.SawChange({ landed })
      : undefined;
  },
  update: ($, message) => {
    const { unit, source, args, deploy } = $.props;
    const { edit, sent, frozen, round } = $.model;
    const restarted = { edit: null, sent: null, frozen: false, problem: null, round: round + 1 };
    const change = (fields: Omit<Edit, "base"> | null) =>
      $.evolve({
        edit: fields === null ? null : { base: edit?.base ?? { source, args }, ...fields },
        sent: null,
        problem: null,
      });
    return Message.match(message, {
      EditedImage: ({ image }) => {
        const named = image.trim();
        if (source.kind === "image" && named === source.image) return change(null);
        const isValid = imageProblem(image) === null;
        return change({
          image,
          next: isValid ? Redacted.make({ kind: "image", image: named }) : null,
        });
      },
      EditedGit: ({ edited, build }) => {
        if (!edited) return change(null);
        if (build === null) return change({ image: null, next: null });
        const { integrationId = null, argsFrom: _, ...fields } = Redacted.value(build);
        return change({
          image: null,
          next: Redacted.make({ kind: "git", ...fields, integrationId }),
        });
      },
      Submitted: () => {
        const { dirty, moved } = stateOf($.model, $.props);
        return !dirty || moved || edit?.next === null
          ? $.model
          : $.run(SaveUnsaved.make({ names: [NAME] }).pipe(Command.asNoop));
      },
      Ordered: ({ order }) => {
        if (order === "discard") return $.set(restarted);
        if (order === "freeze") return $.evolve({ frozen: true });
        if (order === "release") return $.evolve({ frozen: false });
        const { moved } = stateOf($.model, $.props);
        const next = edit?.next ?? null;
        if (next === null || moved) return $.evolve({ frozen: false }).run(settled);
        return $.evolve({ frozen: true, problem: null }).run(
          DeployUnit.make({
            unitId: unit.id,
            projectId: unit.projectId,
            name: unit.name,
            request: Redacted.make({ source: Redacted.value(next) }),
          }).pipe(
            thenRefetched,
            Command.match({
              onSuccess: ({ operationId }) => Message.StartedDeploy({ operationId }),
              onFailure: (error) => Message.FailedDeploy({ problem: problemOf(error) }),
            }),
          ),
        );
      },
      StartedDeploy: ({ operationId }) =>
        (landedIn($.props) === operationId
          ? $.set(restarted)
          : $.evolve({
              frozen: false,
              sent: {
                operationId,
                after: deploy?.operationId === operationId ? null : (deploy?.operationId ?? null),
              },
            })
        ).run(settled),
      FailedDeploy: ({ problem }) => $.evolve({ frozen: false, problem }).run(settled),
      SawChange: ({ landed }) =>
        frozen || (edit !== null && (landed === null || landed !== sent?.operationId))
          ? $.model
          : $.set(restarted),
    });
  },
  subscriptions: ({ model, props }) => {
    const { dirty, moved } = stateOf(model, props);
    return holdUnsaved({
      name: NAME,
      verb: props.source.kind === "git" ? "Build and deploy" : "Deploy",
      dirty,
      blocked: moved || model.edit?.next === null,
      onOrder: (order) => Message.Ordered({ order }),
    });
  },
  view: (h, model) => {
    const { source, args, orgId } = h.props;
    const { edit, frozen, problem, round } = model;
    const { moved } = stateOf(model, h.props);
    const image = edit?.image ?? (source.kind === "image" ? source.image : "");
    return UnsavedForm(h, {
      name: NAME,
      frozen,
      problem,
      onSubmit: Message.Submitted(),
      restart: moved ? Message.Ordered({ order: "discard" }) : null,
      children: [
        source.kind === "git"
          ? WideRow(h, {
              key: "git",
              children: [
                BuildSourceForm(h, {
                  key: `git-${round}`,
                  props: {
                    orgId,
                    formId: h.id("git"),
                    recent: [],
                    pending: frozen,
                    problem: null,
                    saved: savedBuildSource(source, args),
                  },
                  onEmit: {
                    Edited: (edited) => Message.EditedGit(edited),
                    Submitted: () => undefined,
                  },
                }),
              ],
            })
          : TextRow(h, {
              key: "image",
              label: "Image",
              mono: true,
              placeholder: "ghcr.io/acme/web:2",
              value: image,
              error: edit === null ? null : imageProblem(image),
              disabled: frozen,
              onUpdate: (value) => Message.EditedImage({ image: value }),
            }),
      ],
    });
  },
});
