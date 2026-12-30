import { Builds, Catalog, Ids, Sources } from "@alloco/contract";
import * as Equal from "effect/Equal";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { BuildSourceForm } from "../../projects/BuildSourceForm.ts";
import {
  argDraftsOf,
  EMPTY_BUILD_SOURCE,
  savedBuildSource,
} from "../../projects/buildSourceView.ts";
import { ControlRow, Pills, TextRow, WideRow } from "../../ui/FormRows.ts";
import { Problem, problemOf } from "../../ui/problem.ts";
import { thenRefetched, UnsavedForm } from "../../ui/settingsForm.ts";
import {
  FormOrder,
  holdUnsaved,
  SaveUnsaved,
  SettleUnsaved,
  SOURCE_FORM as NAME,
} from "../../ui/UnsavedForms.ts";
import { DockerfileForm } from "./DockerfileForm.ts";
import { DeployUnit } from "./unitSourceApi.ts";
import { imageProblem } from "./unitSourceView.ts";

const settled = SettleUnsaved.make({ name: NAME }).pipe(Command.asNoop);

const Base = Schema.Struct({
  source: Schema.toType(Sources.UnitSource),
  /** The arguments of the build that runs, or null while they cannot be read. */
  args: Schema.NullOr(Schema.toType(Builds.Build.fields.args)),
});

const Kind = Schema.Literals(["image", "git", "dockerfile"]);
type Kind = typeof Kind.Type;
const isKind = Schema.is(Kind);

const KINDS: ReadonlyArray<{ readonly value: Kind; readonly label: string }> = [
  { value: "image", label: "Image" },
  { value: "git", label: "Git repository" },
  { value: "dockerfile", label: "Dockerfile" },
];

const Edit = Schema.Struct({
  base: Base,
  /** What the server is to come from, which can be another kind than it has. */
  kind: Kind,
  image: Schema.NullOr(Schema.String),
  /** Null while something in the form stops it. */
  next: Schema.NullOr(Schema.Redacted(Schema.toType(Sources.DeploySource))),
  /** False for a kind that was only looked at. */
  touched: Schema.Boolean,
  /** The deploy that carries the edit, and the one shown when it was asked for. */
  sent: Schema.NullOr(
    Schema.Struct({ operationId: Ids.OperationId, after: Schema.NullOr(Ids.OperationId) }),
  ),
});
type Edit = typeof Edit.Type;

const Kept = Schema.Struct({
  image: Schema.NullOr(Edit),
  git: Schema.NullOr(Edit),
  dockerfile: Schema.NullOr(Edit),
});
const NONE_KEPT: typeof Kept.Type = { image: null, git: null, dockerfile: null };

const Rounds = Schema.Struct({ image: Schema.Int, git: Schema.Int, dockerfile: Schema.Int });

const Message = UiSchema.TaggedEnum({
  PickedKind: { kind: Kind },
  EditedImage: { image: Schema.String },
  EditedGit: {
    edited: Schema.Boolean,
    build: Schema.NullOr(Schema.Redacted(Schema.toType(Builds.BuildCreate))),
  },
  EditedDockerfile: {
    edited: Schema.Boolean,
    source: Schema.NullOr(Schema.Redacted(Schema.toType(Sources.DeploySource))),
  },
  Submitted: {},
  Ordered: { order: FormOrder },
  StartedDeploy: { operationId: Ids.OperationId },
  FailedDeploy: { problem: Problem },
  SawChange: { landed: Schema.NullOr(Ids.OperationId) },
});

const Model = Schema.Struct({
  edit: Schema.NullOr(Edit),
  /** The edits of the kinds that are out of sight, for when they are picked again. */
  kept: Kept,
  frozen: Schema.Boolean,
  problem: Schema.NullOr(Problem),
  /** Each round starts the fields of a kind again from the saved source. */
  rounds: Rounds,
});

const Props = Schema.Struct({
  unit: Catalog.Unit,
  orgId: Ids.OrgId,
  ...Base.fields,
  /** While the build is read. The fields start from its arguments, so they wait for it. */
  isReading: Schema.Boolean,
  deploy: Schema.NullOr(Schema.toType(Sources.UnitDeploy)),
});
type Props = typeof Props.Type;

const stateOf = ({ edit }: typeof Model.Type, { source, args, deploy }: Props) => {
  const shown = deploy?.operationId ?? null;
  const sent = edit?.sent ?? null;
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

const kindOf = ({ edit }: Pick<typeof Model.Type, "edit">, { source }: Pick<Props, "source">) =>
  edit?.kind ?? (isKind(source.kind) ? source.kind : "image");

const landedIn = ({ deploy }: Props) => (deploy?.state === "done" ? deploy.operationId : null);

export const SourceForm = Html.component({
  name: "SourceForm",
  props: Props,
  model: Model,
  message: Message,
  slots: ["facts"],
}).make({
  init: () => ({
    edit: null,
    kept: NONE_KEPT,
    frozen: false,
    problem: null,
    rounds: { image: 0, git: 0, dockerfile: 0 },
  }),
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
    const { edit, kept, frozen, rounds } = $.model;
    const kind = kindOf($.model, $.props);
    const saved = kindOf({ edit: null }, $.props);
    /** Shows the saved source again, or the edit of its kind that was out of sight. */
    const refreshedOf = (held: typeof kept) => ({
      edit: held[saved],
      kept: { ...held, [saved]: null },
      frozen: false,
      problem: null,
      rounds: held[saved] === null ? { ...rounds, [saved]: rounds[saved] + 1 } : rounds,
    });
    const refreshed = refreshedOf(kept);
    const current = { source, args };
    const change = (fields: Pick<Edit, "kind" | "image" | "next"> | null) =>
      fields === null && edit !== null && !Equal.equals(edit.base, current)
        ? $.set(refreshed)
        : $.evolve({
            edit:
              fields === null
                ? null
                : { base: edit?.base ?? current, ...fields, touched: true, sent: null },
            problem: null,
          });
    return Message.match(message, {
      PickedKind: ({ kind: picked }) => {
        if (picked === kind) return $.model;
        const fresh =
          picked === source.kind
            ? null
            : { base: current, kind: picked, image: null, next: null, touched: false, sent: null };
        return $.evolve({
          edit: kept[picked] ?? fresh,
          kept: { ...kept, [kind]: edit?.touched === true ? edit : null, [picked]: null },
          problem: null,
        });
      },
      EditedImage: ({ image }) => {
        const named = image.trim();
        if (source.kind === "image" && named === source.image) return change(null);
        const isValid = imageProblem(image) === null;
        return change({
          kind: "image",
          image,
          next: isValid ? Redacted.make({ kind: "image", image: named }) : null,
        });
      },
      EditedGit: ({ edited, build }) => {
        if (!edited && source.kind === "git") return change(null);
        if (build === null) return change({ kind: "git", image: null, next: null });
        const { integrationId = null, argsFrom: _, ...fields } = Redacted.value(build);
        return change({
          kind: "git",
          image: null,
          next: Redacted.make({ kind: "git", ...fields, integrationId }),
        });
      },
      EditedDockerfile: ({ edited, source: next }) =>
        !edited && source.kind === "dockerfile"
          ? change(null)
          : change({ kind: "dockerfile", image: null, next }),
      Submitted: () => {
        const { dirty, moved } = stateOf($.model, $.props);
        return !dirty || moved || edit?.next === null
          ? $.model
          : $.run(SaveUnsaved.make({ names: [NAME] }).pipe(Command.asNoop));
      },
      Ordered: ({ order }) => {
        if (order === "discard")
          return $.set({
            ...refreshed,
            edit: null,
            kept: NONE_KEPT,
            rounds: {
              image: rounds.image + 1,
              git: rounds.git + 1,
              dockerfile: rounds.dockerfile + 1,
            },
          });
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
          ? $.set(refreshed)
          : $.evolve({
              frozen: false,
              edit:
                edit === null
                  ? null
                  : {
                      ...edit,
                      sent: {
                        operationId,
                        after:
                          deploy?.operationId === operationId
                            ? null
                            : (deploy?.operationId ?? null),
                      },
                    },
            })
        ).run(settled),
      FailedDeploy: ({ problem }) => $.evolve({ frozen: false, problem }).run(settled),
      SawChange: ({ landed }) => {
        if (frozen) return $.model;
        const isOpen = (one: Edit | null) =>
          one !== null && (landed === null || landed !== one.sent?.operationId);
        const held = {
          image: isOpen(kept.image) ? kept.image : null,
          git: isOpen(kept.git) ? kept.git : null,
          dockerfile: isOpen(kept.dockerfile) ? kept.dockerfile : null,
        };
        return isOpen(edit) ? $.evolve({ kept: held }) : $.set(refreshedOf(held));
      },
    });
  },
  subscriptions: ({ model, props }) => {
    const { dirty, moved } = stateOf(model, props);
    return holdUnsaved({
      name: NAME,
      verb: kindOf(model, props) === "image" ? "Deploy" : "Build and deploy",
      dirty,
      blocked: moved || model.edit?.next === null,
      onOrder: (order) => Message.Ordered({ order }),
    });
  },
  view: (h, model) => {
    const { source, args, orgId, isReading } = h.props;
    const { edit, kept, frozen, problem, rounds } = model;
    const { moved } = stateOf(model, h.props);
    const kind = kindOf(model, h.props);
    if (isReading && edit === null && Object.values(kept).every((other) => other === null))
      return h.slots.facts;
    const holds = (other: Kind) => kind === other || kept[other] !== null;
    const look = (other: Kind) => (kind === other ? "" : "hidden");
    const image = edit?.image ?? (source.kind === "image" ? source.image : "");
    return UnsavedForm(h, {
      name: NAME,
      frozen,
      problem,
      onSubmit: Message.Submitted(),
      restart: moved ? Message.Ordered({ order: "discard" }) : null,
      children: [
        ControlRow(h, {
          key: "kind",
          label: "Built from",
          children: [
            Pills(h, {
              key: "kinds",
              label: "Built from",
              reveals: true,
              value: kind,
              items: KINDS,
              disabled: frozen,
              onPick: (value) => Message.PickedKind({ kind: isKind(value) ? value : kind }),
            }),
          ],
        }),
        holds("git")
          ? WideRow(h, {
              key: "git",
              className: look("git"),
              children: [
                BuildSourceForm(h, {
                  key: `git-${rounds.git}`,
                  props: {
                    orgId,
                    formId: h.id("git"),
                    recent: [],
                    pending: frozen,
                    problem: null,
                    saved: savedBuildSource(
                      source.kind === "git" ? source : EMPTY_BUILD_SOURCE,
                      args,
                    ),
                  },
                  onEmit: {
                    Edited: (edited) => Message.EditedGit(edited),
                    Submitted: () => undefined,
                  },
                }),
              ],
            })
          : null,
        holds("dockerfile")
          ? WideRow(h, {
              key: "dockerfile",
              className: look("dockerfile"),
              children: [
                DockerfileForm(h, {
                  key: `dockerfile-${rounds.dockerfile}`,
                  props: {
                    saved: {
                      content: source.kind === "dockerfile" ? source.dockerfileContent : "",
                      args: argDraftsOf(args),
                    },
                    knowsArgs: args !== null,
                    disabled: frozen,
                  },
                  onEmit: {
                    Edited: (edited) => Message.EditedDockerfile(edited),
                    Submitted: () => Message.Submitted(),
                  },
                }),
              ],
            })
          : null,
        kind === "image"
          ? TextRow(h, {
              key: "image",
              label: "Image",
              mono: true,
              placeholder: "ghcr.io/acme/web:2",
              value: image,
              error: edit === null ? null : imageProblem(image),
              disabled: frozen,
              onUpdate: (value) => Message.EditedImage({ image: value }),
            })
          : null,
      ],
    });
  },
});
