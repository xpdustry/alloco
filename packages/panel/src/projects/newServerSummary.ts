import { Bytes } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";
import type { BudgetDelta } from "../org/budgetPreview.ts";
import { exactLabel } from "../ui/options.ts";
import { filled } from "../ui/valueRows.ts";
import { capabilitiesIn } from "../units/processText.ts";
import { presetOf } from "./AppPresets.ts";
import { fromRecipe, quick, newVolumeNames, type Draft } from "./newServerDraft.ts";
import { exposureOf, protocolsOf, type PortDraft } from "./portDraft.ts";
import type { RecipeVariable } from "./recipeFacts.ts";

export interface SummaryRow {
  readonly label: string;
  readonly value: string;
  readonly mono?: boolean;
}

export interface SummaryNames {
  readonly recipe: string | undefined;
  readonly build: string | undefined;
  readonly names: ReadonlyMap<string, string>;
  readonly variables: ReadonlyArray<RecipeVariable>;
  readonly installs: boolean;
}

const HIDDEN = "(secret)";

const argsText = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .join(" ");

const runsText = (draft: Draft, known: SummaryNames) => {
  const preset = presetOf(draft.preset);
  switch (draft.source) {
    case "recipe":
      return { label: "Recipe", value: known.recipe ?? draft.recipe, mono: false };
    case "build":
      return { label: "Git build", value: known.build ?? draft.build, mono: true };
    case "preset":
      return {
        label: "Image",
        value: `${draft.image.trim()}${preset === undefined ? "" : ` (${preset.title} preset)`}`,
        mono: true,
      };
    case "image":
      return { label: "Image", value: draft.image.trim(), mono: true };
  }
};

const portText = (port: PortDraft) => {
  const protocols = protocolsOf(port.protocol).join("+");
  const reach = {
    private: "private",
    http: "domains over HTTP",
    public: `public: open to the internet on port ${port.host.trim()}`,
  }[exposureOf(port)];
  return `${port.container.trim()}/${protocols}, ${reach}`;
};

const optionalRow = (label: string, value: string, mono = true): ReadonlyArray<SummaryRow> =>
  value === "" ? [] : [{ label, value, mono }];

const shownOf = (variable: RecipeVariable, value: string) => {
  if (variable.secret) return HIDDEN;
  if (variable.type === "boolean") return value === "true" ? "Yes" : "No";
  return variable.type === "choice" ? exactLabel(value) : value;
};

const valueText = (variable: RecipeVariable, value: string) => {
  if (value !== "") return shownOf(variable, value);
  return variable.defaultValue === null
    ? ""
    : `${shownOf(variable, variable.defaultValue)} (default)`;
};

const afterText = (draft: Draft, installs: boolean) => {
  if (draft.start) return "Start automatically";
  return installs ? "Install, then leave stopped" : "Leave stopped";
};

const processRows = (
  draft: Draft,
  variables: ReadonlyArray<RecipeVariable>,
): ReadonlyArray<SummaryRow> =>
  fromRecipe(draft)
    ? variables.flatMap((variable) =>
        optionalRow(
          variable.key,
          valueText(variable, draft.values[variable.key] ?? ""),
          variable.type !== "boolean",
        ),
      )
    : [
        ...optionalRow("Entrypoint", argsText(draft.entrypoint)),
        ...optionalRow("Command", argsText(draft.command)),
        ...optionalRow("Working directory", draft.workingDir.trim()),
        ...optionalRow("Runs as", draft.user.trim() === "" ? "" : `UID ${draft.user.trim()}`),
        ...optionalRow("Scratch paths", filled(draft.tmpfs).join(", ")),
        ...optionalRow(
          "Shared memory",
          draft.shmMiB.trim() === "" ? "" : `${draft.shmMiB.trim()} MiB`,
        ),
        ...optionalRow("Added capabilities", capabilitiesIn(draft.capAdd).join(", ")),
        ...(draft.console ? [{ label: "Console", value: "Attached" }] : []),
      ];

const mountsText = (draft: Draft, names: ReadonlyMap<string, string>) => {
  const made = newVolumeNames(draft.mounts, draft.name);
  return draft.mounts.map((mount, index) => {
    const volume =
      mount.mode === "create"
        ? `${made[index] ?? ""} (new, ${mount.sizeGiB.trim()} GiB)`
        : (names.get(mount.volume) ?? mount.volume);
    return `${volume} at ${mount.target.trim()}`;
  });
};

const listOr = (items: ReadonlyArray<string>, none: string) =>
  items.length === 0 ? none : items.join("\n");

export const summaryOf = (draft: Draft, known: SummaryNames): ReadonlyArray<SummaryRow> => [
  { label: "Name", value: draft.name.trim() },
  runsText(draft, known),
  ...processRows(draft, known.variables),
  {
    label: "Limits",
    value: `${draft.cores} ${Number(draft.cores) === 1 ? "core" : "cores"}, ${draft.memoryGiB} GiB memory, ${draft.processes} processes`,
  },
  {
    label: "Volumes",
    value: listOr(
      mountsText(draft, known.names),
      "None. Replacing the container discards its files.",
    ),
  },
  {
    label: "Ports",
    value: listOr(
      draft.ports.map(portText),
      fromRecipe(draft) ? "Recipe defaults (private)" : "None",
    ),
  },
  ...optionalRow(
    "Variables",
    listOr(
      draft.variables.map((row) => `${row.key.trim()}=${row.secret ? HIDDEN : row.value}`),
      quick(draft) ? "" : "Project defaults only",
    ),
    draft.variables.length > 0,
  ),
  ...optionalRow(
    "Wait for",
    listOr(
      draft.startsAfter.map((id) => known.names.get(id) ?? id),
      quick(draft) ? "" : "None",
    ),
    false,
  ),
  { label: "After creation", value: afterText(draft, known.installs) },
];

/** Mirrors the node: CPU and memory are held from creation when it starts the server or runs a recipe's install. */
export const budgetOf = (body: Schemas["UnitCreate"], installs: boolean): BudgetDelta => {
  const limits = body.start === true || installs ? body.limits : undefined;
  const made = (body.mounts ?? []).map((mount) => ("create" in mount ? mount.create.capBytes : 0));
  return {
    cpuMillis: limits?.cpuMillis ?? 0,
    memoryBytes: (limits?.memoryMiB ?? 0) * Bytes.MiB,
    diskBytes: made.reduce((total, bytes) => total + bytes, 0),
  };
};
