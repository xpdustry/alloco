import { RecipeVariables } from "@alloco/contract/pure";
import { parseDocument } from "yaml";

import { recipeProcesses } from "./limits.ts";
import type { Exposure } from "./portDraft.ts";

export interface RecipeVariable extends RecipeVariables.Typed {
  readonly key: string;
  readonly description: string;
  /** In `VariableValue` escaping, like the values the panel sends. */
  readonly defaultValue: string | null;
  readonly secret: boolean;
  /** Left empty, the node makes up a secret for each new server. */
  readonly generated: boolean;
}

export interface RecipeFacts {
  readonly kind: "app" | "game";
  readonly variables: ReadonlyArray<RecipeVariable>;
  readonly volumes: ReadonlyArray<{
    readonly name: string;
    readonly target: string;
    readonly sizeGiB: number;
  }>;
  readonly ports: ReadonlyArray<{
    readonly name: string | null;
    readonly containerPort: number;
    readonly protocol: string;
    readonly exposure: Exposure;
  }>;
  readonly limits: {
    readonly cpuMillis: number | null;
    readonly memoryMiB: number | null;
    readonly pidsLimit: number | null;
  };
  readonly owner: { readonly uid: number; readonly gid: number } | null;
  readonly installs: boolean;
  /** The names of the fixed values it runs with (`runtime.env`), which hide variables of the same name. */
  readonly fixed: ReadonlyArray<string>;
}

const DEFAULT_VOLUME_GIB = 10;

/** Matches what the node reads of a saved revision (`recipe-format/Parser.ts`). */
const MAX_ALIASES = 100;

export type Fields = Readonly<Record<string, unknown>>;

export const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const fieldsOf = (value: unknown): Fields => (isFields(value) ? value : {});

export const listOf = (value: unknown): ReadonlyArray<Fields> =>
  Array.isArray(value) ? value.map(fieldsOf) : [];

export const textOf = (value: unknown) => (typeof value === "string" ? value : null);

const intOf = (value: unknown) =>
  typeof value === "number" && Number.isInteger(value) ? value : null;

export const rootOf = (yaml: string): Fields => {
  try {
    const document = parseDocument(yaml, { uniqueKeys: true });
    return document.errors.length > 0
      ? {}
      : fieldsOf(document.toJS({ maxAliasCount: MAX_ALIASES }));
  } catch {
    return {};
  }
};

const typeOf = (value: unknown): RecipeVariables.Type =>
  RecipeVariables.TYPES.find((type) => type === value) ?? "string";

const textsOf = (value: unknown) =>
  Array.isArray(value) ? value.filter((each) => typeof each === "string") : undefined;

const variablesOf = (root: Fields): ReadonlyArray<RecipeVariable> =>
  Object.entries(fieldsOf(root["variables"])).map(([key, value]) => {
    const fields = fieldsOf(value);
    return {
      key,
      description: textOf(fields["description"]) ?? "",
      defaultValue: textOf(fields["default"]),
      required: fields["required"] === true,
      secret: fields["secret"] === true,
      generated: intOf(fieldsOf(fields["generate"])["length"]) !== null,
      type: typeOf(fields["type"]),
      min: intOf(fields["min"]) ?? undefined,
      max: intOf(fields["max"]) ?? undefined,
      options: textsOf(fields["options"]),
    };
  });

/** The words beside a boolean variable's checkbox. */
export const checkLabelOf = (variable: RecipeVariable) =>
  variable.description === "" ? variable.key : variable.description;

const boundsOf = ({ min, max }: RecipeVariable) => {
  if (min !== undefined && max !== undefined) return `, ${min} to ${max}`;
  if (min !== undefined) return `, at least ${min}`;
  return max === undefined ? "" : `, at most ${max}`;
};

const TYPE_WORDS: Readonly<Record<RecipeVariables.Type, string>> = {
  string: "Recipe text",
  boolean: "Recipe true or false",
  integer: "Recipe whole number",
  choice: "Recipe choice",
};

/** What the recipe expects: its type and bounds, and its description unless a checkbox shows it. */
export const recipeHintOf = (variable: RecipeVariable) => ({
  type: variable.generated ? "Recipe secret" : `${TYPE_WORDS[variable.type]}${boundsOf(variable)}`,
  description:
    variable.type === "boolean" || variable.description === "" ? null : variable.description,
});

const ownerOf = (root: Fields): RecipeFacts["owner"] => {
  const user = fieldsOf(fieldsOf(root["runtime"])["user"]);
  const uid = intOf(user["uid"]);
  const gid = intOf(user["gid"]);
  return uid === null || gid === null ? null : { uid, gid };
};

export const recipeExposure = (root: Fields, port: Fields): Exposure => {
  const value = port["exposure"];
  if (value === "private" || value === "public" || value === "http") return value;
  if (port["http"] === true) return "http";
  if (root["kind"] === "app") return "private";
  // A combined HTTP/UDP row historically routed TCP and kept its UDP sibling private.
  if (
    port["protocol"] === "udp" &&
    listOf(root["ports"]).some(
      (other) =>
        other["containerPort"] === port["containerPort"] &&
        (other["http"] === true || other["exposure"] === "http"),
    )
  )
    return "private";
  return "public";
};

const factsOf = (root: Fields): RecipeFacts => {
  const limits = fieldsOf(root["limits"]);
  const processes = intOf(limits["pidsLimit"]);
  const kind = root["kind"] === "app" ? "app" : "game";
  return {
    kind,
    variables: variablesOf(root),
    volumes: listOf(root["volumes"]).flatMap((volume) => {
      const name = textOf(volume["name"]);
      const target = textOf(volume["target"]);
      const size = intOf(volume["sizeGiB"]);
      const sizeGiB = size !== null && size > 0 ? size : DEFAULT_VOLUME_GIB;
      return name === null || target === null ? [] : [{ name, target, sizeGiB }];
    }),
    ports: listOf(root["ports"]).flatMap((port) => {
      const containerPort = intOf(port["containerPort"]);
      return containerPort === null
        ? []
        : [
            {
              name: textOf(port["name"]),
              containerPort,
              protocol: textOf(port["protocol"]) ?? "tcp",
              exposure: recipeExposure(root, port),
            },
          ];
    }),
    limits: {
      cpuMillis: intOf(limits["cpuMillis"]),
      memoryMiB: intOf(limits["memoryMiB"]),
      pidsLimit: processes === null ? null : recipeProcesses(processes),
    },
    owner: ownerOf(root),
    installs: listOf(root["install"]).length > 0,
    fixed: Object.keys(fieldsOf(fieldsOf(root["runtime"])["env"])),
  };
};

export const recipeFactsOf = (yaml: string) => factsOf(rootOf(yaml));

const stepOf = (step: Fields) => {
  const github = fieldsOf(step["github_release"]);
  const steam = fieldsOf(step["steamcmd"]);
  const repo = textOf(github["repo"]);
  const app = intOf(steam["appId"]);
  const source =
    repo !== null
      ? `${repo}@${textOf(github["tag"]) ?? "latest"}`
      : app !== null
        ? `SteamCMD ${app}`
        : "Shell";
  return { name: textOf(step["name"]), source };
};

/** Read the same defaults as the new server form, plus the steps shown on the recipe page. */
export const recipeProfileOf = (yaml: string) => {
  const root = rootOf(yaml);
  const runtime = fieldsOf(root["runtime"]);
  const facts = factsOf(root);
  const install = listOf(root["install"]).map(stepOf);
  const phase = (key: string) =>
    root[key] === undefined ? install : listOf(root[key]).map(stepOf);
  return {
    ...facts,
    description: textOf(root["description"])?.trim() ?? "",
    notes: (textOf(root["notes"]) ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== ""),
    icon: textOf(root["icon"]),
    version: textOf(root["version"]),
    image: textOf(runtime["image"]),
    console: runtime["console"] === true,
    steps: { install, update: phase("update"), reinstall: phase("reinstall") },
    wipe: listOf(root["wipe"]).flatMap((entry) => {
      const mount = facts.volumes.find((volume) => volume.name === entry["volume"]);
      const path = textOf(entry["path"]);
      if (!mount || !path) return [];
      return [mount.target === "/" ? `/${path}` : `${mount.target}/${path}`];
    }),
  };
};

export type RecipeProfile = ReturnType<typeof recipeProfileOf>;

export const recipeOwnerOf = (yaml: string) => recipeFactsOf(yaml).owner;
