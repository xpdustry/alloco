import {
  type Catalog,
  type RecipeFormat,
  RecipeVariables,
  type Runtime,
  TemplateSyntax,
} from "@alloco/contract";
import * as Equal from "effect/Equal";
import * as Result from "effect/Result";

import { listWords } from "../../ui/format.ts";
import { recipeValueProblem } from "../../variables/unitVariableDraft.ts";
import { fixedNames, type RecipeVariable, recipeVariables } from "./unitRecipeFacts.ts";

type Recipe = RecipeFormat.Recipe;

export interface MovingUnit {
  readonly unit: Catalog.Unit;
  readonly own: ReadonlyArray<Catalog.Variable>;
  readonly project: ReadonlyArray<Catalog.Variable> | null;
  readonly ports: ReadonlyArray<Catalog.UnitPort>;
  readonly files: ReadonlyArray<Runtime.ManagedFile>;
}

export interface AskedValue {
  readonly variable: RecipeVariable;
  readonly problem: string | null;
  readonly isOptional: boolean;
}

export interface MovePlan {
  readonly blockers: ReadonlyArray<string>;
  readonly variables: ReadonlyArray<string>;
  readonly changes: ReadonlyArray<string>;
  readonly asks: ReadonlyArray<AskedValue>;
}

const PROCESS_PARTS = [
  ["entrypoint", "entrypoint"],
  ["cmd", "command"],
  ["user", "user"],
  ["workingDir", "working directory"],
  ["env", "environment"],
  ["console", "console"],
  ["stopSignal", "stop signal"],
  ["ipv4Only", "IPv4-only setting"],
  ["stopGraceSeconds", "stop timeout"],
] as const satisfies ReadonlyArray<readonly [keyof Recipe["runtime"], string]>;

const ROOT_PARTS = [
  ["tmpfs", "in-memory directories"],
  ["readiness", "readiness check"],
  ["lifecycle", "save and stop commands"],
] as const satisfies ReadonlyArray<readonly [keyof Recipe, string]>;

const STEPS = ["install", "update", "reinstall", "wipe"] as const;

const processWords = (from: Recipe, to: Recipe) => {
  const parts = [
    ...PROCESS_PARTS.filter(([key]) => !Equal.equals(from.runtime[key], to.runtime[key])),
    ...ROOT_PARTS.filter(([key]) => !Equal.equals(from[key], to[key])),
  ].map(([, words]) => words);
  return [
    ...(from.runtime.image === to.runtime.image
      ? []
      : [`The server runs ${to.runtime.image} instead of ${from.runtime.image}.`]),
    ...(parts.length === 0 ? [] : [`The recipe changes the ${listWords(parts)}.`]),
  ];
};

const userWords = (from: Recipe, to: Recipe, { unit }: MovingUnit) => {
  const before = `${from.runtime.user.uid}:${from.runtime.user.gid}`;
  const after = `${to.runtime.user.uid}:${to.runtime.user.gid}`;
  return before === after || (unit.config?.mounts ?? []).length === 0
    ? []
    : [
        `The server runs as ${after} instead of ${before}. It cannot use volumes that belong to ${before} unless they are shared.`,
      ];
};

interface FileText {
  readonly target: string;
  readonly content: string;
  readonly executable: boolean;
}

const filesOf = (recipe: Recipe): ReadonlyMap<string, FileText> =>
  new Map(
    recipe.managedFiles.map(({ target, content, executable = false }) => [
      target,
      { target, content, executable },
    ]),
  );

const isSameFile = (a: FileText | undefined, b: FileText | undefined) =>
  a?.content === b?.content && a?.executable === b?.executable;

const secretNames = (from: Recipe, { own, project }: MovingUnit) =>
  new Set([
    ...[...own, ...(project ?? [])].filter(({ kind }) => kind === "secret").map(({ key }) => key),
    ...recipeVariables(from)
      .filter(({ secret }) => secret)
      .map(({ key }) => key),
  ]);

const mountOf = (target: string, unit: Catalog.Unit) =>
  (unit.config?.mounts ?? [])
    .filter((mount) => target.startsWith(`${mount.target.replace(/\/$/u, "")}/`))
    .toSorted((a, b) => b.target.length - a.target.length)[0];

const droppedFileWords = (
  file: FileText,
  isEdited: boolean,
  secrets: ReadonlySet<string>,
  { unit }: MovingUnit,
) => {
  const mount = mountOf(file.target, unit);
  const names = Result.getOrElse(TemplateSyntax.namesOf(file.content), () => []);
  const stops = `Alloco stops managing ${file.target}${isEdited ? ", which someone edited" : ""}.`;
  if (mount === undefined) return stops;
  return !mount.readOnly && names.some((name) => secrets.has(name))
    ? `${stops} It removes the secrets in the file when you save, before any restart.`
    : `${stops} The last written version stays in the volume.`;
};

const fileWords = (from: Recipe, to: Recipe, moving: MovingUnit) => {
  const had = filesOf(from);
  const wants = filesOf(to);
  const held = new Map(moving.files.map((file) => [file.target, file]));
  const isEdited = (target: string) => !isSameFile(held.get(target), had.get(target));
  const secrets = secretNames(from, moving);
  return [
    ...[...wants.values()].flatMap((file) => {
      const current = held.get(file.target);
      if (isSameFile(current, file)) return [];
      if (current === undefined) return [`Alloco adds the file ${file.target}.`];
      return [
        isEdited(file.target)
          ? `Alloco replaces ${file.target}. Someone edited this file, and those edits are lost.`
          : `Alloco replaces ${file.target}.`,
      ];
    }),
    ...[...held.values()]
      .filter(({ target }) => had.has(target) && !wants.has(target))
      .map((file) => droppedFileWords(file, isEdited(file.target), secrets, moving)),
  ];
};

const patchWords = (from: Recipe, to: Recipe) => {
  const patchAt = (recipe: Recipe, target: string) =>
    recipe.keyPatches.filter((patch) => patch.target === target);
  const targets = [
    ...new Set([...from.keyPatches, ...to.keyPatches].map(({ target }) => target)),
  ].filter((target) => !Equal.equals(patchAt(from, target), patchAt(to, target)));
  return targets.length === 0
    ? []
    : [`Alloco writes different settings into ${listWords(targets)}.`];
};

const portWords = (from: Recipe, to: Recipe, { ports }: MovingUnit) => {
  const label = (port: { readonly containerPort: number; readonly protocol: string }) =>
    `${port.containerPort}/${port.protocol}`;
  const open = new Set(ports.map(label));
  const wanted = to.ports.map(label);
  const missing = wanted.filter((port) => !open.has(port));
  const unused = from.ports.map(label).filter((port) => !wanted.includes(port) && open.has(port));
  return [
    ...(missing.length === 0
      ? []
      : [`This server does not have port ${listWords(missing)}. Add it under Ports.`]),
    ...(unused.length === 0
      ? []
      : [`The recipe no longer uses port ${listWords(unused)}. The port stays open.`]),
  ];
};

const fixedWords = (from: Recipe, to: Recipe, { own, project }: MovingUnit) => {
  const held = new Set([...own, ...(project ?? [])].map(({ key }) => key));
  const before = new Set(fixedNames(from));
  const after = new Set(fixedNames(to));
  const hides = [...after].filter((key) => held.has(key) && !before.has(key));
  const frees = [...before].filter((key) => held.has(key) && !after.has(key));
  return [
    ...(hides.length === 0
      ? []
      : [`The recipe now fixes ${listWords(hides)}. The value on this server has no effect.`]),
    ...(frees.length === 0
      ? []
      : [`The recipe no longer fixes ${listWords(frees)}. The value on this server takes effect.`]),
  ];
};

const heldFor = (variable: RecipeVariable, { own, project }: MovingUnit) => {
  const mine = own.find(({ key }) => key === variable.key);
  const isBlank = variable.generated && mine?.kind === "value" && mine.value === "";
  return (isBlank ? undefined : mine) ?? project?.find(({ key }) => key === variable.key);
};

const heldProblem = (variable: RecipeVariable, held: Catalog.Variable) => {
  if (held.kind === "value") return recipeValueProblem(variable, held.value ?? "");
  return variable.type === "string"
    ? null
    : `${variable.key} is a secret now, but this revision needs a plain value.`;
};

const variablePlan = (from: Recipe, to: Recipe, moving: MovingUnit) => {
  const wanted = recipeVariables(to);
  const declared = new Set(recipeVariables(from).map(({ key }) => key));
  const isUnsure = moving.project === null;
  const asks: Array<AskedValue> = [];
  const sets: Array<string> = [];
  const generates: Array<string> = [];
  for (const variable of wanted) {
    const held = heldFor(variable, moving);
    if (held !== undefined) {
      const problem = heldProblem(variable, held);
      if (problem !== null) asks.push({ variable, problem, isOptional: false });
    } else if (variable.generated) generates.push(variable.key);
    else if (variable.defaultValue !== null) sets.push(`${variable.key}=${variable.defaultValue}`);
    else if (RecipeVariables.valueProblem(variable.key, variable, "") !== undefined)
      asks.push({ variable, problem: null, isOptional: isUnsure });
  }
  const added = wanted.filter(({ key }) => !declared.has(key)).map(({ key }) => key);
  const removed = [...declared].filter((key) => !wanted.some((variable) => variable.key === key));
  const unless = isUnsure ? " A value in the project takes precedence." : "";
  return {
    asks,
    words: [
      ...(added.length === 0 ? [] : [`This revision adds ${listWords(added)}.`]),
      ...(removed.length === 0
        ? []
        : [
            `This revision no longer declares ${listWords(removed)}. The server keeps the values it has.`,
          ]),
      ...(sets.length === 0 ? [] : [`Alloco sets ${listWords(sets)}.${unless}`]),
      ...(generates.length === 0
        ? []
        : [`Alloco generates a secret for ${listWords(generates)}.${unless}`]),
      ...fixedWords(from, to, moving),
    ],
  };
};

export const movePlanOf = (from: Recipe, to: Recipe, moving: MovingUnit): MovePlan => {
  const { unit } = moving;
  const mounts = unit.config?.mounts ?? [];
  const variables = variablePlan(from, to, moving);
  return {
    blockers: [
      ...(to.kind === unit.kind
        ? []
        : [
            `This revision is for the kind "${to.kind}", and ${unit.name} is of kind "${unit.kind}".`,
          ]),
      ...to.volumes
        .filter(({ target }) => !mounts.some((mount) => mount.target === target))
        .map(
          ({ name, target }) =>
            `This revision needs a volume at ${target} (${name}). Mount one under Volumes first.`,
        ),
    ],
    variables: variables.words,
    asks: variables.asks,
    changes: [
      ...processWords(from, to),
      ...userWords(from, to, moving),
      ...fileWords(from, to, moving),
      ...patchWords(from, to),
      ...portWords(from, to, moving),
      ...(STEPS.some((step) => !Equal.equals(from[step], to[step]))
        ? ["The install or update steps changed. Run the recipe update afterwards to apply them."]
        : []),
    ],
  };
};

export const askedProblem = ({ variable, isOptional }: AskedValue, value: string) => {
  if (value === "") return isOptional ? null : `${variable.key} needs a value.`;
  return recipeValueProblem(variable, value);
};

export const askedStart = ({ variable, isOptional }: AskedValue) =>
  isOptional ? "" : (variable.defaultValue ?? "");
