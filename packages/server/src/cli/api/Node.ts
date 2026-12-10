import { Catalog } from "@alloco/contract";
import { CpuSet } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import { Command } from "effect/cli";
import * as Option from "effect/Option";

import * as Calls from "./Calls.ts";
import * as Render from "./Render.ts";

const pinnerOf = (pinner: Catalog.CorePinner) => {
  const name =
    pinner.kind === "unit"
      ? `${pinner.projectName}/${pinner.name}`
      : "pinned by another organisation";
  return pinner.running ? name : `${name} (stopped)`;
};

/** A core's flags: `shared` when more than one server is pinned there, `oversubscribed` when more than one of them runs. */
const flagsOf = (use: Catalog.CoreUse) =>
  Arr.join(
    [
      ...(use.pinned.length > 1 ? ["shared"] : []),
      ...(use.oversubscribed ? ["oversubscribed"] : []),
    ],
    ", ",
  ) || "-";

const siblingsOf = (cores: Catalog.NodeCores, core: number) =>
  Option.match(
    Arr.findFirst(cores.siblings ?? [], (group) => group.includes(core)),
    { onNone: () => "-", onSome: CpuSet.format },
  );

const coreRows = (cores: Catalog.NodeCores) => [
  ...Render.table(
    ["CORE", "SIBLINGS", "UNITS", "FLAGS"],
    Arr.map(cores.cores, (use) => [
      String(use.core),
      siblingsOf(cores, use.core),
      Arr.join(Arr.map(use.pinned, pinnerOf), ", ") || "-",
      flagsOf(use),
    ]),
  ),
  `${cores.count} cores: ${Arr.filter(cores.cores, (use) => use.pinned.length > 0).length} pinned, ${Arr.filter(cores.cores, (use) => use.oversubscribed).length} oversubscribed`,
];

const showCores = Render.answer(Catalog.NodeCores, coreRows);

const nodeCores = Command.make("cores", {}, () =>
  Calls.read((api) => api.catalog.getNodeCores(), showCores),
).pipe(
  Command.withDescription(
    "Show the node's logical cores and the servers pinned to each; servers you cannot see show as pinned by another organisation (any member)",
  ),
);

export const node = Command.make("node").pipe(
  Command.withDescription("Inspect the node itself"),
  Command.withSubcommands([nodeCores]),
);
