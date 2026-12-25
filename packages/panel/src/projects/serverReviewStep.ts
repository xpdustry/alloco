import { type Builds, Bytes, type Catalog, type Runtime } from "@alloco/contract";
import * as Redacted from "effect/Redacted";
import * as Str from "effect/String";
import type { Html } from "effect/ui/html";

import { BudgetPreview } from "../org/BudgetPreview.ts";
import type { RecipeFacts, RecipeVariable } from "../recipes/recipeFacts.ts";
import { cn } from "../ui/cn.ts";
import { buildLabel } from "./buildSourceView.ts";
import { isQuick, newVolumeNames, presetOf, type ServerDraft } from "./createServerDraft.ts";
import { CustomizeButton, type EditServerDraft } from "./serverBasicsStep.ts";
import { type PortAccess, PortReach } from "./serverNetworkStep.ts";
import { portSummary } from "./serverPortDraft.ts";

interface Row {
  readonly label: string;
  readonly value: string;
  readonly mono: boolean;
}

const HIDDEN = "(secret)";

const row = (label: string, value: string, mono = false): ReadonlyArray<Row> =>
  Str.isEmpty(value) ? [] : [{ label, value, mono }];

const linesText = (lines: ReadonlyArray<string>) =>
  lines
    .map((line) => line.trim())
    .filter(Str.isNonEmpty)
    .join(" ");

const sourceRow = (
  draft: ServerDraft,
  recipe: Catalog.Recipe | undefined,
  build: Builds.Build | null,
) => {
  switch (draft.source) {
    case "recipe":
      return row(
        "Recipe",
        recipe === undefined
          ? (draft.recipeId ?? "")
          : `${recipe.name} (revision ${recipe.latestRevision.number})`,
      );
    case "build":
      return row("Git build", build === null ? (draft.buildId ?? "") : buildLabel(build), true);
    case "preset": {
      const preset = presetOf(draft.presetId);
      return row(
        "Image",
        `${draft.image.trim()}${preset === undefined ? "" : ` (${preset.title} preset)`}`,
        true,
      );
    }
    case "image":
      return row("Image", draft.image.trim(), true);
  }
};

const shownValue = ({ secret, type }: RecipeVariable, value: string) => {
  if (secret) return HIDDEN;
  if (type === "boolean") return value === "true" ? "Yes" : "No";
  return value;
};

const valueText = (variable: RecipeVariable, value: string) => {
  if (Str.isNonEmpty(value)) return shownValue(variable, value);
  return variable.defaultValue === null
    ? ""
    : `${shownValue(variable, variable.defaultValue)} (default)`;
};

const processRows = (draft: ServerDraft, facts: RecipeFacts | null) =>
  draft.source === "recipe"
    ? (facts?.variables ?? []).flatMap((variable) => {
        const value = draft.values[variable.key];
        return row(
          variable.key,
          valueText(variable, value === undefined ? "" : Redacted.value(value)),
          variable.type !== "boolean",
        );
      })
    : [
        ...row("Entrypoint", linesText(draft.entrypoint.split("\n")), true),
        ...row("Command", linesText(draft.command.split("\n")), true),
        ...row("Working directory", draft.workingDir.trim(), true),
        ...row("Runs as", Str.isEmpty(draft.user.trim()) ? "" : `UID ${draft.user.trim()}`, true),
        ...row(
          "Scratch paths",
          draft.scratchPaths
            .map((path) => path.trim())
            .filter(Str.isNonEmpty)
            .join(", "),
          true,
        ),
        ...row(
          "Shared memory",
          Str.isEmpty(draft.shmMiB.trim()) ? "" : `${draft.shmMiB.trim()} MiB`,
          true,
        ),
        ...row("Added capabilities", draft.capAdd.join(", "), true),
        ...row("Console", draft.console ? "Attached" : ""),
      ];

const listOr = (items: ReadonlyArray<string>, none: string) =>
  items.length === 0 ? none : items.join("\n");

export const ServerReviewStep = <M>(
  h: Html.H<M>,
  options: {
    readonly draft: ServerDraft;
    readonly recipe: Catalog.Recipe | undefined;
    readonly facts: RecipeFacts | null;
    readonly build: Builds.Build | null;
    /** The names of the servers to wait for and of the volumes to mount. */
    readonly names: ReadonlyMap<string, string>;
    readonly usage: Runtime.OrganisationUsage | null;
    readonly ports: PortAccess<M>;
    readonly server: Catalog.UnitCreate | null;
    readonly onEdit: EditServerDraft<M>;
    readonly onCustomize: M;
  },
) => {
  const { draft, facts, names, server } = options;
  const quick = isQuick(draft);
  const installs = (facts?.steps.install.length ?? 0) > 0;
  const made = newVolumeNames(draft);
  const mounts = draft.mounts.map((mount) => {
    const volume =
      mount.mode === "create"
        ? `${made.get(mount.id) ?? ""} (new, ${mount.sizeGiB.trim()} GiB)`
        : mount.volumeId === null
          ? ""
          : (names.get(mount.volumeId) ?? mount.volumeId);
    return `${volume} at ${mount.target.trim()}`;
  });
  const rows = [
    ...row("Name", draft.name.trim()),
    ...sourceRow(draft, options.recipe, options.build),
    ...processRows(draft, facts),
    ...row(
      "Limits",
      `${draft.cores} ${Number(draft.cores) === 1 ? "core" : "cores"}, ${draft.memoryGiB} GiB memory, ${draft.processes} processes`,
    ),
    ...row("Volumes", listOr(mounts, "None. Replacing the container discards its files.")),
    ...row(
      "Ports",
      listOr(
        draft.ports.map(portSummary),
        draft.source === "recipe" ? "Recipe defaults (private)" : "None",
      ),
    ),
    ...row(
      "Variables",
      listOr(
        draft.variables.map(
          ({ key, secret, value }) => `${key.trim()}=${secret ? HIDDEN : Redacted.value(value)}`,
        ),
        quick ? "" : "Project defaults only",
      ),
      draft.variables.length > 0,
    ),
    ...row(
      "Wait for",
      listOr(
        draft.startsAfter.map((id) => names.get(id) ?? id),
        quick ? "" : "None",
      ),
    ),
    ...row(
      "After creation",
      draft.start
        ? "Start automatically"
        : installs
          ? "Install, then leave stopped"
          : "Leave stopped",
    ),
  ];
  const holds = server !== null && (server.start === true || installs) ? server.limits : undefined;
  const delta = {
    cpuMillis: holds?.cpuMillis ?? 0,
    memoryBytes: (holds?.memoryMiB ?? 0) * Bytes.MiB,
    diskBytes: (server?.mounts ?? []).reduce(
      (total, mount) => total + ("create" in mount ? mount.create.capBytes : 0),
      0,
    ),
  };
  return h.div.class("flex flex-col gap-4").children(
    PortReach(h, { draft, facts, ports: options.ports, onEdit: options.onEdit }),
    h.div.class("grid items-start gap-5 @4xl/form:grid-cols-3 @4xl/form:gap-8").children(
      h.dl.class("min-w-0 divide-y @4xl/form:col-span-2").children(
        rows.map(({ label, value, mono }) =>
          h.div
            .key(label)
            .class("flex items-baseline gap-2 py-2 first:pt-0 last:pb-0 @sm/form:gap-4")
            .children(
              h.dt
                .class("w-20 shrink-0 text-xs wrap-anywhere text-muted-foreground @sm/form:w-32")
                .children(label),
              h.dd
                .class(
                  cn(
                    "min-w-0 text-sm wrap-anywhere whitespace-pre-wrap",
                    mono && "font-mono text-xs",
                  ),
                )
                .children(value),
            ),
        ),
      ),
      h.div.class("flex min-w-0 flex-col gap-3").children(
        server === null
          ? null
          : h.section
              .key("budget")
              .class("flex flex-col gap-2")
              .children(
                h.h3.class("text-sm font-medium").children("Organisation budget"),
                BudgetPreview(h, { usage: options.usage, delta }) ??
                  h.p
                    .class("text-sm text-muted-foreground")
                    .children("CPU and memory are reserved on first start."),
              ),
        quick ? CustomizeButton(h, options.onCustomize) : null,
      ),
    ),
  );
};
