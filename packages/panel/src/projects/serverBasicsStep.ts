import type { Builds, Runtime } from "@alloco/contract";
import * as Str from "effect/String";
import type { Html } from "effect/ui/html";

import { MemorySlider } from "../org/LimitSliders.ts";
import type { RecipeFacts } from "../recipes/recipeFacts.ts";
import { RecipeInstallForm } from "../recipes/RecipeInstallForm.ts";
import { Advanced } from "../ui/Advanced.ts";
import { BulletList } from "../ui/BulletList.ts";
import { Button } from "../ui/Button.ts";
import { Callout } from "../ui/Callout.ts";
import { Icon } from "../ui/Icons.ts";
import { ARGUMENTS_HINT, ProcessRunFields } from "../unit-sections/ProcessRunFields.ts";
import { UnitCheckbox, UnitTextArea, UnitTextField } from "../unit-sections/unitFormFields.ts";
import { processSummary } from "../unit-sections/unitProcessDraft.ts";
import { shortCommit, sourceName } from "./buildSourceView.ts";
import { basicsProblems, isQuick, limitProblems, type ServerDraft } from "./createServerDraft.ts";

export type EditServerDraft<M> = (patch: Partial<ServerDraft>) => M;

const WIDE = "sm:col-span-3";

export const CustomizeButton = <M>(h: Html.H<M>, onPress: M) =>
  Button(h, {
    size: "sm",
    className: "w-fit max-w-full",
    onPress,
    children: [Icon(h, "sliders"), "Customize resources & network"],
  });

const BuildLine = <M>(h: Html.H<M>, draft: ServerDraft, build: Builds.Build | null) =>
  h.div
    .key("build")
    .class("flex min-w-0 flex-col gap-2 sm:col-span-3 sm:@xl/form:col-span-2")
    .children(
      h.span.class("text-xs text-muted-foreground").children("Git build"),
      h.div
        .class("flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 text-sm wrap-anywhere")
        .children(
          h.span
            .class("font-medium")
            .children(build === null ? (draft.buildId ?? "") : sourceName(build.repository)),
          build === null
            ? null
            : h.span.class("font-mono text-xs text-muted-foreground").children(build.ref),
          build === null || build.commit === null
            ? null
            : h.span.class("font-mono text-xs").children(shortCommit(build.commit)),
        ),
    );

export const ServerBasicsStep = <M>(
  h: Html.H<M>,
  options: {
    readonly draft: ServerDraft;
    readonly facts: RecipeFacts | null;
    readonly build: Builds.Build | null;
    readonly usage: Runtime.OrganisationUsage | null;
    readonly disabled: boolean;
    readonly advanced: boolean;
    readonly maySetSecrets: boolean;
    readonly onEdit: EditServerDraft<M>;
    readonly onAdvanced: (open: boolean) => M;
    readonly onCustomize: M;
  },
) => {
  const { draft, facts, disabled, onEdit } = options;
  const recipe = draft.source === "recipe";
  const quick = isQuick(draft);
  const problems = basicsProblems(draft);
  const ImageField = (className: string) =>
    UnitTextField(h, {
      key: "image",
      className,
      label: "Image",
      mono: true,
      placeholder: "ghcr.io/acme/web:1",
      value: draft.image,
      error: Str.isEmpty(draft.image.trim()) ? null : problems.image,
      disabled,
      onUpdate: (image) => onEdit({ image }),
    });
  return h.div.class("grid gap-4 sm:grid-cols-3").children(
    recipe && facts !== null && facts.notes.length > 0
      ? h.div
          .key("notes")
          .class(WIDE)
          .children(
            Callout(h, {
              tone: "info",
              title: "Good to know",
              children: [BulletList(h, facts.notes)],
            }),
          )
      : null,
    draft.source === "image" ? ImageField(WIDE) : null,
    UnitTextField(h, {
      key: "name",
      className: recipe || draft.source === "image" ? WIDE : "@max-xl/form:sm:col-span-3",
      label: "Name",
      placeholder: recipe && facts?.kind === "game" ? "survival" : "web",
      value: draft.name,
      disabled,
      onUpdate: (name) => onEdit({ name }),
    }),
    recipe && facts !== null && facts.variables.length > 0
      ? RecipeInstallForm(h, {
          variables: facts.variables,
          values: draft.values,
          disabled,
          maySetSecrets: options.maySetSecrets,
          onUpdate: (key, value) => onEdit({ values: { ...draft.values, [key]: value } }),
        }).key("values")
      : null,
    draft.source === "build" ? BuildLine(h, draft, options.build) : null,
    draft.source === "preset" ? ImageField("sm:col-span-3 sm:@xl/form:col-span-2") : null,
    recipe
      ? null
      : UnitTextArea(h, {
          key: "command",
          className: WIDE,
          label: "Command",
          hint: ARGUMENTS_HINT,
          value: draft.command,
          disabled,
          onUpdate: (command) => onEdit({ command }),
        }),
    recipe
      ? null
      : Advanced(h, {
          key: "advanced",
          className: WIDE,
          summary: processSummary(draft),
          open: options.advanced,
          invalid: problems.user !== null || problems.scratchPaths !== null,
          onToggle: options.onAdvanced,
          children: ProcessRunFields(h, { draft, problems, disabled, onEdit }),
        }),
    quick
      ? MemorySlider(h, {
          className: WIDE,
          usage: options.usage,
          value: draft.memoryGiB,
          error: limitProblems(draft).memoryGiB,
          disabled,
          onChange: (memoryGiB) => onEdit({ memoryGiB }),
        })
      : null,
    h.div
      .key("start")
      .class(WIDE)
      .children(
        UnitCheckbox(h, {
          key: "start",
          label: "Start server after creation",
          checked: draft.start,
          disabled,
          onToggle: (start) => onEdit({ start }),
        }),
      ),
    quick
      ? h.div.key("customize").class(WIDE).children(CustomizeButton(h, options.onCustomize))
      : null,
  );
};
