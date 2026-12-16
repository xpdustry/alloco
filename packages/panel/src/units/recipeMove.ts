/**
 * What differs between the revision a server is set to and another one, in words, and the values
 * a move there would be refused without. It does not replay the node's move: the node decides,
 * and its refusal lands on the field it names.
 */
import { RecipeVariables } from "@alloco/contract/pure";

import {
  fieldsOf,
  isFields,
  listOf,
  recipeFactsOf,
  rootOf,
  textOf,
  type Fields,
  type RecipeVariable,
} from "../projects/recipeFacts.ts";

export interface HeldVariable {
  readonly key: string;
  readonly kind: "value" | "secret";
  /** `null` for a secret. */
  readonly value: string | null;
}

export interface HeldFile {
  readonly target: string;
  readonly content: string;
  readonly executable: boolean;
  readonly templated: boolean;
}

export interface MovingServer {
  readonly name: string;
  readonly kind: "app" | "game";
  readonly own: ReadonlyArray<HeldVariable>;
  /** `null` when its project's variables cannot be read. */
  readonly project: ReadonlyArray<HeldVariable> | null;
  readonly mounts: ReadonlyArray<{ readonly target: string; readonly readOnly: boolean }>;
  readonly ports: ReadonlyArray<{ readonly containerPort: number; readonly protocol: string }>;
  readonly files: ReadonlyArray<HeldFile>;
}

/** A variable the move would be refused without a value for. */
export interface Asked {
  readonly variable: RecipeVariable;
  /** Why the value the server goes by would be refused, or `null` when it has none. */
  readonly problem: string | null;
  /** The project's variables cannot be read, and it may set this one: it may be left empty. */
  readonly optional: boolean;
}

export interface MovePlan {
  /** Why the node refuses this revision outright, or `null`. */
  readonly unavailable: string | null;
  /** What the node would refuse until the server changes first. */
  readonly blockers: ReadonlyArray<string>;
  readonly changes: ReadonlyArray<string>;
  readonly asks: ReadonlyArray<Asked>;
}

const conjunction = new Intl.ListFormat("en", { style: "long", type: "conjunction" });

/** Key order does not matter to the node, so it does not matter here. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, inner: unknown) =>
    isFields(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => a.localeCompare(b)))
      : inner,
  ) ?? "";

const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);

const article = (kind: string) => (kind === "app" ? "an app" : "a game");

const PROCESS_PARTS: ReadonlyArray<readonly [string, string]> = [
  ["entrypoint", "entrypoint"],
  ["cmd", "command"],
  ["user", "user"],
  ["workingDir", "working directory"],
  ["env", "environment"],
  ["console", "console"],
  ["stopSignal", "stop signal"],
  ["ipv4Only", "IPv4-only setting"],
  ["stopGraceSeconds", "stop grace"],
];

const ROOT_PARTS: ReadonlyArray<readonly [string, string]> = [
  ["tmpfs", "scratch space"],
  ["readiness", "ready check"],
  ["lifecycle", "save and stop commands"],
];

const processWords = (from: Fields, to: Fields) => {
  const a = fieldsOf(from["runtime"]);
  const b = fieldsOf(to["runtime"]);
  const image = textOf(b["image"]);
  const parts = [
    ...PROCESS_PARTS.filter(([key]) => !same(a[key], b[key])),
    ...ROOT_PARTS.filter(([key]) => !same(from[key], to[key])),
  ].map(([, words]) => words);
  return [
    ...(same(a["image"], b["image"]) || image === null
      ? []
      : [`Runs ${image} instead of ${textOf(a["image"]) ?? "its current image"}.`]),
    ...(parts.length === 0 ? [] : [`Starts with a new ${conjunction.format(parts)}.`]),
  ];
};

const userText = (user: unknown) => {
  const { uid, gid } = fieldsOf(user);
  return `${String(uid)}:${String(gid)}`;
};

/** A new user cannot claim volumes another user owns: the node refuses the move while pinning it. */
const userWords = (from: Fields, to: Fields, server: MovingServer) => {
  const a = fieldsOf(from["runtime"])["user"];
  const b = fieldsOf(to["runtime"])["user"];
  if (same(a, b) || server.mounts.length === 0) return [];
  return [
    `Runs as ${userText(b)} instead of ${userText(a)}. Volumes that belong to ${userText(a)} refuse it, unless they are shared.`,
  ];
};

const filesOf = (root: Fields) =>
  new Map(
    listOf(root["managedFiles"]).flatMap((file): ReadonlyArray<readonly [string, HeldFile]> => {
      const target = textOf(file["target"]);
      if (target === null) return [];
      const made = {
        target,
        content: textOf(file["content"]) ?? "",
        executable: file["executable"] === true,
        templated: file["templated"] === true,
      };
      return [[target, made]];
    }),
  );

const sameFile = (a: HeldFile | undefined, b: HeldFile | undefined) =>
  a?.content === b?.content && a?.executable === b?.executable && a?.templated === b?.templated;

/** The secrets a server goes by, held or declared: a templated file naming one renders it. */
const secretsOf = (from: Fields, server: MovingServer) =>
  new Set([
    ...[...server.own, ...(server.project ?? [])]
      .filter((held) => held.kind === "secret")
      .map((held) => held.key),
    ...Object.entries(fieldsOf(from["variables"]))
      .filter(([, declared]) => fieldsOf(declared)["secret"] === true)
      .map(([key]) => key),
  ]);

const namesSecret = (file: HeldFile, secrets: ReadonlySet<string>) =>
  file.templated &&
  [...file.content.matchAll(/\{\{\s*([\w.]+)\s*\}\}/gu)].some((match) =>
    secrets.has(match[1] ?? ""),
  );

/** The deepest mount `target` lies under; without one, a file is the container's own. */
const mountOf = (target: string, server: MovingServer) =>
  server.mounts
    .filter((mount) => target.startsWith(`${mount.target.replace(/\/$/u, "")}/`))
    .toSorted((a, b) => b.target.length - a.target.length)[0];

/** What becomes of a file the recipe stops managing. */
const droppedWords = (
  file: HeldFile,
  edited: boolean,
  secrets: ReadonlySet<string>,
  server: MovingServer,
) => {
  const mount = mountOf(file.target, server);
  if (mount !== undefined && !mount.readOnly && namesSecret(file, secrets)) {
    return `Stops managing ${file.target} and blanks the secrets in it now, before any restart.`;
  }
  const stays = mount === undefined ? "" : " It stays in the volume as it was last written.";
  return `Stops managing ${file.target}${edited ? ", edited by someone" : ""}.${stays}`;
};

const patchedWords = (from: Fields, to: Fields) => {
  const patches = (root: Fields) =>
    new Map(listOf(root["keyPatches"]).map((patch) => [textOf(patch["target"]), canonical(patch)]));
  const before = patches(from);
  const after = patches(to);
  const patched = [...new Set([...before.keys(), ...after.keys()])].filter(
    (target): target is string => target !== null && before.get(target) !== after.get(target),
  );
  return patched.length === 0
    ? []
    : [`Changes the settings it writes into ${conjunction.format(patched)}.`];
};

const fileWords = (from: Fields, to: Fields, server: MovingServer) => {
  const had = filesOf(from);
  const wants = filesOf(to);
  const held = new Map(server.files.map((file) => [file.target, file]));
  // Edited: what the server holds is not what the current revision made.
  const edited = (target: string) => !sameFile(held.get(target), had.get(target));
  const lines: Array<string> = [];
  for (const [target, file] of wants) {
    const current = held.get(target);
    if (sameFile(current, file)) continue;
    if (current === undefined) lines.push(`Adds the file ${target}.`);
    else if (edited(target)) {
      lines.push(`Replaces ${target}, edited by someone: those changes are lost.`);
    } else lines.push(`Replaces ${target}.`);
  }
  const secrets = secretsOf(from, server);
  const dropped = [...held.values()].filter(
    (file) => had.has(file.target) && !wants.has(file.target),
  );
  lines.push(...dropped.map((file) => droppedWords(file, edited(file.target), secrets, server)));
  return [...lines, ...patchedWords(from, to)];
};

const volumeBlockers = (to: Fields, server: MovingServer) =>
  listOf(to["volumes"]).flatMap((volume) => {
    const target = textOf(volume["target"]);
    if (target === null || server.mounts.some((mount) => mount.target === target)) return [];
    const name = textOf(volume["name"]) ?? target;
    return [`It needs a volume at ${target} (${name}). Mount one in Settings first.`];
  });

const portText = (port: { readonly containerPort: number; readonly protocol: string }) =>
  `${port.containerPort}/${port.protocol}`;

/** Ports are the server's own: a move opens none and closes none. */
const portWords = (fromYaml: string, toYaml: string, server: MovingServer) => {
  const open = server.ports.map(portText);
  const a = recipeFactsOf(fromYaml).ports.map(portText);
  const b = recipeFactsOf(toYaml).ports.map(portText);
  const missing = b.filter((port) => !open.includes(port));
  const unused = a.filter((port) => !b.includes(port) && open.includes(port));
  return [
    ...(missing.length === 0
      ? []
      : [`Port ${conjunction.format(missing)} is not opened for it. Add it under Network.`]),
    ...(unused.length === 0
      ? []
      : [`Port ${conjunction.format(unused)} stays open. Remove it under Network if unused.`]),
  ];
};

/**
 * The server's variables a revision's fixed values hide, and the ones it stops hiding: names only,
 * since a fixed value may be one nobody reading a move should see.
 */
const fixedWords = (fromYaml: string, toYaml: string, server: MovingServer) => {
  const held = new Set([...server.own, ...(server.project ?? [])].map((variable) => variable.key));
  const before = new Set(recipeFactsOf(fromYaml).fixed);
  const after = new Set(recipeFactsOf(toYaml).fixed);
  const hides = [...after].filter((key) => held.has(key) && !before.has(key)).sort();
  const frees = [...before].filter((key) => held.has(key) && !after.has(key)).sort();
  const one = (keys: ReadonlyArray<string>) => keys.length === 1;
  return [
    ...(hides.length === 0
      ? []
      : [
          `Hides the server's ${conjunction.format(hides)}: this revision runs ${one(hides) ? "a fixed value of that name" : "fixed values of those names"} instead.`,
        ]),
    ...(frees.length === 0
      ? []
      : [
          `The server's ${conjunction.format(frees)} take${one(frees) ? "s" : ""} effect: this revision no longer fixes ${one(frees) ? "it" : "them"}.`,
        ]),
  ];
};

const STEPS = ["install", "update", "reinstall", "wipe"] as const;

const stepWords = (from: Fields, to: Fields) =>
  STEPS.some((key) => !same(from[key], to[key]))
    ? ["Its install or update steps changed. Run Update afterwards to apply them."]
    : [];

/** The value the node judges a variable by: the server's own, else its project's. */
const heldFor = (variable: RecipeVariable, server: MovingServer) => {
  const own = server.own.find((held) => held.key === variable.key);
  // An empty plain value for a secret the recipe makes up is made up again.
  const mine = variable.generated && own?.kind === "value" && own.value === "" ? undefined : own;
  return mine ?? server.project?.find((held) => held.key === variable.key);
};

interface Judged {
  readonly ask: Asked | null;
  /** The recipe fills it: a default, or a secret it makes up. */
  readonly fills: "sets" | "generates" | null;
}

const heldProblem = (variable: RecipeVariable, held: HeldVariable) => {
  if (held.kind === "value") {
    return RecipeVariables.valueProblem(variable.key, variable, held.value ?? "");
  }
  return variable.type === "string"
    ? undefined
    : `${variable.key} is now a ${variable.type}: set it as a plain value`;
};

const judged = (variable: RecipeVariable, server: MovingServer): Judged => {
  const held = heldFor(variable, server);
  if (held !== undefined) {
    const problem = heldProblem(variable, held);
    return {
      ask: problem === undefined ? null : { variable, problem, optional: false },
      fills: null,
    };
  }
  if (variable.generated) return { ask: null, fills: "generates" };
  if (variable.defaultValue !== null) return { ask: null, fills: "sets" };
  if (RecipeVariables.valueProblem(variable.key, variable, "") === undefined) {
    return { ask: null, fills: null };
  }
  return { ask: { variable, problem: null, optional: server.project === null }, fills: null };
};

/** "Sets SLOTS and MOTD, and generates a secret for RCON_PASSWORD": what the recipe fills itself. */
const filledWords = (
  sets: ReadonlyArray<string>,
  generates: ReadonlyArray<string>,
  unsure: boolean,
) => {
  const parts = [
    ...(sets.length === 0 ? [] : [`sets ${conjunction.format(sets)}`]),
    ...(generates.length === 0 ? [] : [`generates a secret for ${conjunction.format(generates)}`]),
  ];
  if (parts.length === 0) return [];
  const text = `${parts.join(", and ")}${unsure ? ", unless the project sets them" : ""}.`;
  return [`${text.charAt(0).toUpperCase()}${text.slice(1)}`];
};

const variableWords = (toYaml: string, server: MovingServer) => {
  const all = recipeFactsOf(toYaml).variables.map((variable) => ({
    key: variable.key,
    ...judged(variable, server),
  }));
  const keys = (fills: Judged["fills"]) =>
    all.filter((each) => each.fills === fills).map((each) => each.key);
  return {
    asks: all.flatMap((each) => (each.ask === null ? [] : [each.ask])),
    words: filledWords(keys("sets"), keys("generates"), server.project === null),
  };
};

export const movePlanOf = (fromYaml: string, toYaml: string, server: MovingServer): MovePlan => {
  const from = rootOf(fromYaml);
  const to = rootOf(toYaml);
  const kind = to["kind"] === "app" ? "app" : "game";
  const variables = variableWords(toYaml, server);
  return {
    unavailable:
      kind === server.kind
        ? null
        : `This revision makes ${article(kind)}, and ${server.name} stays ${article(server.kind)}.`,
    blockers: volumeBlockers(to, server),
    changes: [
      ...processWords(from, to),
      ...userWords(from, to, server),
      ...variables.words,
      ...fixedWords(fromYaml, toYaml, server),
      ...fileWords(from, to, server),
      ...portWords(fromYaml, toYaml, server),
      ...stepWords(from, to),
    ],
    asks: variables.asks,
  };
};

/** Why `value` would not do for a variable the move asks for, or `undefined` when it would. */
export const askedProblem = (ask: Asked, value: string) => {
  if (value === "") return ask.optional ? undefined : `${ask.variable.key} needs a value`;
  return RecipeVariables.valueProblem(ask.variable.key, ask.variable, value);
};

/** What a field shows, and the move sends, before it is touched: the default, or nothing. */
export const startOf = (ask: Asked) => (ask.optional ? "" : (ask.variable.defaultValue ?? ""));

/** The values the move sends with it: the filled ones. */
export const valuesOf = (asks: ReadonlyArray<Asked>, values: Readonly<Record<string, string>>) =>
  Object.fromEntries(
    asks.flatMap((ask) => {
      const value = values[ask.variable.key] ?? startOf(ask);
      return value === "" ? [] : [[ask.variable.key, value] as const];
    }),
  );
