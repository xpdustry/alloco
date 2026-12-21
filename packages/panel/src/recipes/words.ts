/** The words the editor uses for recipe parts: labels, short values and the node's problems. */
import { exactLabel } from "../ui/options.ts";
import {
  getIn,
  isList,
  isObj,
  keyOf,
  lineOf,
  listAt,
  mapAt,
  textAt,
  type Json,
  type Obj,
  type Path,
} from "./draft.ts";
import {
  readinessOf,
  stepKindOf,
  variableTypeOf,
  type ReadinessType,
  type StepKind,
  type VariableType,
} from "./parts.ts";

export const KIND_LABELS = { game: "Game server", app: "App or database" } as const;

export const kindOf = (root: Obj): keyof typeof KIND_LABELS =>
  root["kind"] === "app" ? "app" : "game";

export const TYPE_LABELS: Readonly<Record<VariableType, string>> = {
  string: "Text",
  boolean: "Yes or no",
  integer: "Whole number",
  choice: "Choice",
};

export const STEP_LABELS: Readonly<Record<StepKind, string>> = {
  shell: "Shell script",
  github_release: "GitHub download",
  steamcmd: "Steam download",
};

export const READINESS_LABELS: Readonly<Record<ReadinessType, string>> = {
  running: "As soon as it runs",
  console: "When it prints a line",
  tcp: "When a port accepts connections",
  http: "When a web page answers",
  docker: "When the image's health check passes",
};

const cores = (millis: number) => `${millis / 1000} ${millis === 1000 ? "CPU" : "CPUs"}`;
const memory = (mib: number) => (mib >= 1024 ? `${mib / 1024} GiB` : `${mib} MiB`);

export const cpuText = (millis: Json | undefined) =>
  typeof millis === "number" ? cores(millis) : "1 CPU";
export const memoryText = (mib: Json | undefined) =>
  typeof mib === "number" ? memory(mib) : "1 GiB";

export const stepNameOf = (step: Json | undefined, index: number) =>
  textAt(step, ["name"]) || `Step ${index + 1}`;

export const stepSummaryOf = (step: Json | undefined) => {
  const kind = stepKindOf(step);
  if (kind === "shell") {
    const first = textAt(step, ["shell", "script"])
      .split("\n")
      .find((line) => line.trim() !== "");
    return first?.trim() ?? "Empty script";
  }
  if (kind === "github_release")
    return `${textAt(step, ["github_release", "repo"]) || "A repository"} to ${textAt(step, ["github_release", "dest"]) || "…"}`;
  if (kind === "steamcmd")
    return `App ${textAt(step, ["steamcmd", "appId"]) || "…"} into ${textAt(step, ["steamcmd", "installDir"]) || "…"}`;
  return "Written in YAML";
};

export const readinessSummaryOf = (root: Obj) => {
  const { type } = readinessOf(root);
  const port = textAt(root, ["readiness", "port"]);
  const name = listAt(root, ["ports"]).find((each) => textAt(each, ["containerPort"]) === port);
  const named = name === undefined ? port : `${textAt(name, ["name"])} (${port})`;
  if (type === "console") return `When it prints “${textAt(root, ["readiness", "doneLine"])}”`;
  if (type === "tcp") return `When port ${named} accepts connections`;
  if (type === "http")
    return `When ${textAt(root, ["readiness", "path"])} on port ${named} answers`;
  return READINESS_LABELS[type];
};

export const variableSummaryOf = (variable: Json | undefined) => {
  if (getIn(variable, ["generate"]) !== undefined) return "A new random value for each server";
  if (getIn(variable, ["secret"]) === true) return "Entered when a server is created";
  const fallback = textAt(variable, ["default"]);
  if (fallback === "") return "No default";
  return `Default ${variableTypeOf(variable) === "choice" ? exactLabel(fallback) : fallback}`;
};

// ---------------------------------------------------------------------------------------------
// Field names, for problems and the review

const FIELD_LABELS: Readonly<Record<string, string>> = {
  slug: "ID",
  name: "Name",
  icon: "Icon",
  description: "Description",
  notes: "Notes",
  kind: "Kind",
  version: "Version label",
  architectures: "Runs on",
  runtime: "How it runs",
  "runtime.image": "Image",
  "runtime.cmd": "Command",
  "runtime.entrypoint": "Entrypoint",
  "runtime.workingDir": "Working folder",
  "runtime.user": "Runs as",
  "runtime.user.uid": "User ID",
  "runtime.user.gid": "Group ID",
  "runtime.console": "Console",
  "runtime.stopSignal": "Stop signal",
  "runtime.stopGraceSeconds": "Time to stop",
  limits: "Resources",
  "limits.cpuMillis": "CPU",
  "limits.memoryMiB": "Memory",
  "limits.pidsLimit": "Processes",
  readiness: "Ready when",
  "readiness.type": "Ready when",
  "readiness.port": "Ready when: port",
  "readiness.path": "Ready when: page",
  "readiness.doneLine": "Ready when: line",
  "readiness.timeoutSeconds": "Ready when: give up after",
  "readiness.timeoutMs": "Ready when: give up after",
  tmpfs: "Temporary folders",
  keyPatches: "Settings written into files",
  lifecycle: "Saving and stopping",
  wipe: "Removed on reinstall",
  update: "Update steps",
  reinstall: "Reinstall steps",
  variables: "Variables",
  ports: "Ports",
  volumes: "Volumes",
  managedFiles: "Files",
  install: "Install steps",
};

/** Item fields whose words differ from their keys; the rest read as they are written. */
const ITEM_FIELDS: Readonly<Record<string, string>> = {
  containerPort: "number",
  http: "default exposure",
  exposure: "default exposure",
  target: "path",
  sizeGiB: "size",
  generate: "random value",
  min: "lowest",
  max: "highest",
  image: "runs in",
  repo: "repository",
  tag: "release",
  assetPattern: "file to download",
  dest: "save as",
  extract: "unpack",
  appId: "Steam app",
  beta: "beta branch",
  validate: "check files",
  installDir: "install into",
};

const LISTS: Readonly<Record<string, { readonly noun: string; readonly key: string }>> = {
  ports: { noun: "Port", key: "name" },
  volumes: { noun: "Volume", key: "name" },
  managedFiles: { noun: "File", key: "target" },
  install: { noun: "Step", key: "name" },
};

/** A readable name for a field, using item names where the list has them. */
export const labelOf = (root: Obj, path: Path): string => {
  const [head, second, ...rest] = path;
  const field = rest
    .filter(
      (part) =>
        typeof part === "string" && !(head === "install" && rest.length > 1 && part === rest[0]),
    )
    .map((part) => ITEM_FIELDS[String(part)] ?? String(part))
    .join(" ");
  if (head === "variables" && second !== undefined)
    return `Variable ${String(second)}${field ? `: ${field}` : ""}`;
  const list = typeof head === "string" ? LISTS[head] : undefined;
  if (list !== undefined && typeof second === "number") {
    const item = getIn(root, [head ?? "", second]);
    const name = textAt(item, [list.key]);
    return `${list.noun} ${name === "" ? second + 1 : name}${field ? `: ${field}` : ""}`;
  }
  return FIELD_LABELS[keyOf(path)] ?? FIELD_LABELS[String(head)] ?? keyOf(path);
};

export const shortValue = (value: Json | undefined, path: Path = []) => {
  if (value === undefined) return "not set";
  const key = keyOf(path);
  if (key === "limits.memoryMiB" && typeof value === "number") return memory(value);
  if (key === "limits.cpuMillis" && typeof value === "number") return cores(value);
  if (value === true) return "yes";
  if (value === false) return "no";
  if (value === "") return "empty";
  if (isList(value))
    return value.every((each) => typeof each !== "object")
      ? lineOf(value)
      : `${value.length} items`;
  if (isObj(value)) return Object.keys(mapAt(value, [])).join(", ") || "set";
  const text = String(value);
  return text.length > 80 ? `${text.slice(0, 77)}…` : text;
};

// ---------------------------------------------------------------------------------------------
// The node's problems, in the form's words

const NODE_WORDS: ReadonlyArray<readonly [RegExp, (match: RegExpExecArray) => string]> = [
  [/^Missing key$/u, () => "Fill this in."],
  [/^Expected a value with a length of at least 1$/u, () => "Fill this in."],
  [
    /^Expected a value between (-?[\d.,]+) and (-?[\d.,]+)$/u,
    (m) => `Use a whole number from ${m[1]} to ${m[2]}.`,
  ],
  [/^Expected no excess property$/u, () => "This is not part of the recipe format."],
  [/^Expected an integer$/u, () => "Use a whole number."],
  [
    /^steps run in a volume/u,
    () => "Install steps run in a volume. Add one under Ports and storage.",
  ],
];

/** How many problems the node found but did not list: its last entry says so for the file. */
export const unlistedOf = (problem: { readonly path: Path; readonly message: string }) => {
  const match =
    problem.path.length === 0 ? /^And (\d+) more problems\.$/u.exec(problem.message) : null;
  return match === null ? 0 : Number(match[1]);
};

/** The node writes for every client; say the common ones the way the form does. */
export const plainProblem = (message: string) => {
  for (const [shape, words] of NODE_WORDS) {
    const match = shape.exec(message);
    if (match !== null) return words(match);
  }
  const sentence = message.charAt(0).toUpperCase() + message.slice(1);
  return /[.!?]$/u.test(sentence) ? sentence : `${sentence}.`;
};
