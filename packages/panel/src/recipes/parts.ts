/** How the form reads and writes the recipe parts that are more than one plain field. */
import {
  getIn,
  isObj,
  listAt,
  mapAt,
  numberOrText,
  push,
  remove,
  set,
  textAt,
  type Json,
  type Obj,
  type Op,
  type Path,
} from "./draft.ts";

// ---------------------------------------------------------------------------------------------
// Ready when

export const READINESS = ["running", "console", "tcp", "http", "docker"] as const;
export type ReadinessType = (typeof READINESS)[number];

export interface ReadinessView {
  readonly type: ReadinessType;
  /** Written as `{ doneLine, timeoutMs }`, before readiness had types. */
  readonly legacy: boolean;
}

export const readinessOf = (root: Obj): ReadinessView => {
  const readiness = getIn(root, ["readiness"]);
  if (!isObj(readiness)) return { type: "running", legacy: false };
  const type = READINESS.find((each) => each === readiness["type"]);
  if (type !== undefined) return { type, legacy: false };
  if ("type" in readiness) return { type: "running", legacy: false };
  return { type: typeof readiness["doneLine"] === "string" ? "console" : "running", legacy: true };
};

/** The key the wait is written in: legacy checks wrote milliseconds. */
export const readinessTimeoutPath = (root: Obj): Path => [
  "readiness",
  readinessOf(root).legacy ? "timeoutMs" : "timeoutSeconds",
];

/** Seconds, whichever way the wait was written; text that is not a number shows as written. */
export const readinessTimeoutOf = (root: Obj) => {
  const ms = getIn(root, ["readiness", "timeoutMs"]);
  if (readinessOf(root).legacy && ms !== undefined)
    return typeof ms === "number"
      ? String(Math.round(ms / 1000))
      : textAt(root, ["readiness", "timeoutMs"]);
  return textAt(root, ["readiness", "timeoutSeconds"]);
};

export const setReadinessTimeout = (root: Obj, text: string): ReadonlyArray<Op> => {
  const value = text.trim() === "" ? undefined : numberOrText(text);
  const path = readinessTimeoutPath(root);
  return [set(path, typeof value === "number" && path[1] === "timeoutMs" ? value * 1000 : value)];
};

/** The keys each check takes, from the format. Keys the format does not know stay. */
const CHECK_KEYS: Readonly<Record<ReadinessType, ReadonlyArray<string>>> = {
  running: ["type"],
  console: ["type", "doneLine", "timeoutSeconds"],
  docker: ["type", "timeoutSeconds"],
  tcp: ["type", "port", "intervalSeconds", "probeTimeoutSeconds", "timeoutSeconds"],
  http: [
    "type",
    "port",
    "path",
    "expectedStatus",
    "intervalSeconds",
    "probeTimeoutSeconds",
    "timeoutSeconds",
  ],
};
const KNOWN = new Set([...Object.values(CHECK_KEYS).flat(), "timeoutMs"]);

/**
 * Switches the check in place: settings both checks take, keys the format does not know, comments
 * and the chosen port stay. A legacy check is written in the typed form.
 */
export const setReadinessType = (root: Obj, type: ReadinessType): ReadonlyArray<Op> => {
  const { type: now, legacy } = readinessOf(root);
  if (now === type && !legacy) return [];
  const readiness = mapAt(root, ["readiness"]);
  const keeps = CHECK_KEYS[type];
  const dropped = Object.keys(readiness).filter((key) => KNOWN.has(key) && !keeps.includes(key));
  const kept = Object.keys(readiness).filter((key) => !dropped.includes(key) && key !== "type");
  if (type === "running" && kept.length === 0) return [remove(["readiness"])];
  const ops: Array<Op> = [set(["readiness", "type"], type)];
  const ms = readiness["timeoutMs"];
  if (
    typeof ms === "number" &&
    readiness["timeoutSeconds"] === undefined &&
    keeps.includes("timeoutSeconds")
  )
    ops.push(set(["readiness", "timeoutSeconds"], Math.round(ms / 1000)));
  if (type === "console" && readiness["doneLine"] === undefined)
    ops.push(set(["readiness", "doneLine"], ""));
  if ((type === "tcp" || type === "http") && readiness["port"] === undefined) {
    const [port] = declaredPortsOf(root, true);
    ops.push(set(["readiness", "port"], port?.number ?? ""));
  }
  if (type === "http" && readiness["path"] === undefined) ops.push(set(["readiness", "path"], "/"));
  return [...ops, ...dropped.map((key) => remove(["readiness", key]))];
};

export interface DeclaredPort {
  readonly name: string;
  readonly number: number;
  readonly protocol: string;
}

/** Declared ports; `tcpOnly` keeps those a TCP or web check can reach, one per number. */
export const declaredPortsOf = (root: Obj, tcpOnly = false): ReadonlyArray<DeclaredPort> =>
  listAt(root, ["ports"])
    .flatMap((port) => {
      const number = getIn(port, ["containerPort"]);
      return typeof number === "number"
        ? [{ name: textAt(port, ["name"]), number, protocol: textAt(port, ["protocol"]) || "tcp" }]
        : [];
    })
    .filter(
      (port, index, all) =>
        !tcpOnly ||
        (port.protocol !== "udp" &&
          all.findIndex((other) => other.protocol !== "udp" && other.number === port.number) ===
            index),
    );

/**
 * A ready check names a TCP port by its number. Editing that port's number keeps the check on it,
 * unless another TCP port still has the old number.
 */
export const setPortNumber = (
  root: Obj,
  index: number,
  value: Json | undefined,
): ReadonlyArray<Op> => {
  const before = getIn(root, ["ports", index, "containerPort"]);
  const ops = [set(["ports", index, "containerPort"], value)];
  const { type } = readinessOf(root);
  const tcp = (port: Json | undefined) => textAt(port, ["protocol"]) !== "udp";
  const ports = listAt(root, ["ports"]);
  const others = ports.some(
    (port, at) => at !== index && tcp(port) && getIn(port, ["containerPort"]) === before,
  );
  if (
    (type === "tcp" || type === "http") &&
    tcp(ports[index]) &&
    !others &&
    getIn(root, ["readiness", "port"]) === before
  )
    ops.push(set(["readiness", "port"], value ?? ""));
  return ops;
};

// ---------------------------------------------------------------------------------------------
// Variables

export const VARIABLE_TYPES = ["string", "boolean", "integer", "choice"] as const;
export type VariableType = (typeof VARIABLE_TYPES)[number];

export const variableTypeOf = (variable: Json | undefined): VariableType => {
  const type = getIn(variable, ["type"]);
  return VARIABLE_TYPES.find((each) => each === type) ?? "string";
};

export const variableNamesOf = (root: Obj) => Object.keys(mapAt(root, ["variables"]));

/** A generated secret is `generate: { length }`. Any value there counts, so a typo still shows. */
export const isGenerated = (variable: Json | undefined) =>
  getIn(variable, ["generate"]) !== undefined;

const GENERATED_LENGTH = 32;

/** Turns random generation on or off. A generated value is a secret with no default. */
export const setGenerated = (path: Path, on: boolean): ReadonlyArray<Op> =>
  on
    ? [
        set([...path, "secret"], true),
        remove([...path, "default"]),
        remove([...path, "required"]),
        set([...path, "generate"], { length: GENERATED_LENGTH }, "flow"),
      ]
    : [remove([...path, "generate"])];

/** Changing a variable's type drops what only the old type had. */
export const setVariableType = (path: Path, type: VariableType): ReadonlyArray<Op> => [
  set([...path, "type"], type === "string" ? undefined : type),
  remove([...path, "default"]),
  ...(type === "integer" ? [] : [remove([...path, "min"]), remove([...path, "max"])]),
  ...(type === "choice" ? [] : [remove([...path, "options"])]),
  ...(type === "string" ? [] : [remove([...path, "secret"]), remove([...path, "generate"])]),
];

const freeName = (names: ReadonlyArray<string>) => {
  for (let index = 1; ; index += 1) {
    const name = index === 1 ? "NEW_VARIABLE" : `NEW_VARIABLE_${index}`;
    if (!names.includes(name)) return name;
  }
};

export const newVariableName = (root: Obj) => freeName(variableNamesOf(root));

// ---------------------------------------------------------------------------------------------
// Install steps

export const STEP_KINDS = ["shell", "github_release", "steamcmd"] as const;
export type StepKind = (typeof STEP_KINDS)[number];

export const stepKindOf = (step: Json | undefined): StepKind | null =>
  STEP_KINDS.find((kind) => getIn(step, [kind]) !== undefined) ?? null;

export const NEW_STEPS: Readonly<Record<StepKind, Json>> = {
  shell: { shell: { script: "" } },
  github_release: { github_release: { repo: "", assetPattern: "", dest: "" } },
  steamcmd: { steamcmd: { appId: "", installDir: "/data" } },
};

// ---------------------------------------------------------------------------------------------
// Lists typed as text: options one per line, a command as one line

const sameItems = (a: ReadonlyArray<Json>, b: ReadonlyArray<Json>) =>
  a.length === b.length && a.every((item, index) => item === b[index]);

/**
 * A list typed as a whole, written as the one item that changed: one changed, one taken out, or
 * one added at the end. Each keeps the other items' lines and comments. Anything more rewrites
 * the list, which the text refuses where comments sit inside it.
 */
export const listEdit = (
  path: Path,
  before: ReadonlyArray<Json>,
  after: ReadonlyArray<Json>,
): ReadonlyArray<Op> => {
  if (sameItems(before, after)) return [];
  if (after.length === 0) return [remove(path)];
  if (before.length === 0) return [set(path, after, "flow")];
  const index = before.findIndex((item, at) => item !== after[at]);
  const at = index === -1 ? before.length : index;
  if (after.length === before.length && sameItems(before.slice(at + 1), after.slice(at + 1)))
    return [set([...path, at], after[at] ?? "")];
  if (after.length === before.length - 1 && sameItems(before.slice(at + 1), after.slice(at)))
    return [remove([...path, at])];
  if (after.length === before.length + 1 && at === before.length)
    return [push(path, after[at] ?? "", true)];
  return [set(path, after, "flow")];
};
