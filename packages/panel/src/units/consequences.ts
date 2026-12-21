import type { RecipeVerb } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { isActive } from "./UnitState.tsx";

type Unit = Pick<Schemas["Unit"], "id" | "name" | "observedState" | "config" | "setup">;
type Volume = Pick<Schemas["Volume"], "id" | "mounters">;

const conjunction = new Intl.ListFormat("en", { style: "long", type: "conjunction" });

const listed = (names: ReadonlyArray<string>) => conjunction.format(names);

const writableMounts = (unit: Unit) => (unit.config?.mounts ?? []).filter((m) => !m.readOnly);

export const otherWriters = (unit: Unit, volumes: ReadonlyArray<Volume>): ReadonlyArray<string> => {
  const writable = new Set(writableMounts(unit).map((mount) => mount.volumeId));
  return [
    ...new Set(
      volumes
        .filter((volume) => writable.has(volume.id))
        .flatMap((volume) => volume.mounters)
        .filter((mounter) => mounter.unitId !== unit.id && !mounter.readOnly)
        .map((mounter) => mounter.unitName),
    ),
  ];
};

const stopping = (unit: Unit, others: ReadonlyArray<string>) => {
  const stops = [...(isActive(unit.observedState) ? [unit.name] : []), ...others];
  if (stops.length === 0) return [];
  const verb = stops.length === 1 ? "is" : "are";
  const why =
    others.length === 0
      ? ""
      : `. ${listed(others)} ${others.length === 1 ? "writes" : "write"} to shared volumes`;
  return [`${listed(stops)} ${verb} stopped during maintenance${why}.`];
};

const RUN: Readonly<Record<RecipeVerb, (volumes: string) => string>> = {
  install: () => "Runs the recipe’s install steps.",
  update: () => "Runs the recipe’s update steps (install steps by default).",
  reinstall: (volumes) => `Wipes the paths listed by the recipe from ${volumes}, then reinstalls.`,
};

export const recipeRunWords = (
  verb: RecipeVerb,
  unit: Unit,
  volumes: ReadonlyArray<Volume>,
): ReadonlyArray<string> => {
  const writable = listed(writableMounts(unit).map((mount) => mount.volumeName));
  const backedUp =
    writable === "" || verb === "install"
      ? []
      : [`Creates and verifies a safety backup of ${writable} first.`];
  return [
    ...stopping(unit, otherWriters(unit, volumes)),
    ...backedUp,
    RUN[verb](writable === "" ? "its volumes" : writable),
    "Previously running servers restart after success.",
  ];
};

const DELETED = "Deletes its ports, domains, variables and managed file settings.";

/** A server whose setup never finished takes the volumes made for it along, as a failed create does. */
const isUnfinished = ({ setup }: Pick<Unit, "setup">) => setup !== null && setup.state !== "done";

const MADE_FOR_IT =
  "Setup never finished, so volumes made for it are deleted too, unless another server or a backup uses them.";

export const deleteSummary = (unit: Pick<Unit, "setup">) =>
  `${DELETED} ${isUnfinished(unit) ? MADE_FOR_IT : "Its volumes are kept."}`;

export const deleteWords = (unit: Unit): ReadonlyArray<string> => {
  const mounted = (unit.config?.mounts ?? []).map((mount) => mount.volumeName);
  return [
    isActive(unit.observedState) ? `${unit.name} stops.` : `The server is removed.`,
    DELETED,
    ...(isUnfinished(unit)
      ? [MADE_FOR_IT]
      : mounted.length === 0
        ? []
        : [
            `${listed(mounted)} ${mounted.length === 1 ? "is" : "are"} preserved with ${mounted.length === 1 ? "its" : "their"} data and backups.`,
          ]),
  ];
};
