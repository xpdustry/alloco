import { type Ids, Mods } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Argument, CliError, Command } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Calls from "./ApiCalls.ts";
import * as Args from "./CliArgs.ts";
import * as Render from "./CliRender.ts";

const linesOf = (list: Mods.ModList) => [
  `mods in ${list.directory}, game build ${list.build ?? "unknown"}`,
  ...(list.restartNeeded ? ["the mods folder changed since the server started"] : []),
  ...Render.table(
    ["FILE", "NAME", "VERSION", "ON", "SOURCE", "UPDATE", "FITS", "REACH"],
    Arr.map(list.mods, (mod) => [
      mod.file,
      mod.name ?? "-",
      mod.version ?? "-",
      mod.on ? "yes" : "no",
      mod.source?.repo ?? "-",
      mod.source?.update ?? "-",
      mod.fit,
      mod.reach ?? "-",
    ]),
  ),
  ...(list.truncated ? ["only the first files are listed"] : []),
];

const showList = Render.answer(Mods.ModList, linesOf);

const showChecked = Render.answer(Mods.ModList, (list) => {
  const newer = list.mods.filter((mod) => mod.source?.update != null).length;
  return [
    ...linesOf(list),
    newer === 0
      ? "no newer versions in the mod list"
      : `${newer} with a newer version in the mod list`,
  ];
});

const showCatalog = Render.answer(Mods.ModCatalog, (catalog) =>
  Render.table(
    ["REPO", "NAME", "VERSION", "STARS", "FITS"],
    Arr.map(catalog.mods, (mod) => [
      mod.repo,
      mod.name,
      mod.version ?? "-",
      `${mod.stars}`,
      mod.fit,
    ]),
  ),
);

const changing = (unit: Ids.UnitId, payload: Mods.ModChange) =>
  Calls.send((api) => api.mods.changeMods({ params: { unitId: unit }, payload })).pipe(
    Effect.flatMap(showList),
  );

const file = Args.argument("file", Schema.String, "File name as the list shows it");

/** Changes the bytes the list shows for `target` now, and nothing the file becomes later. */
const onFile = (action: "update" | "turnOn" | "turnOff" | "remove", name: string, about: string) =>
  Command.make(name, { unit: Args.unitFlag, file }, ({ unit, file: target }) =>
    Effect.gen(function* () {
      const list = yield* Calls.send((api) => api.mods.listMods({ params: { unitId: unit } }));
      const sha256 = list.mods.find((mod) => mod.file === target)?.sha256;
      if (sha256 == null || list.volumeId === null) {
        return yield* CliError.ValidationError.make({
          message: `${target} is not a file in a volume at ${list.directory}. Run alloco mod list.`,
        });
      }
      const path = `${list.folder}/${target}`;
      return yield* changing(unit, { action, volumeId: list.volumeId, path, sha256 });
    }),
  ).pipe(Command.withDescription(about));

export const mod = Command.make("mod").pipe(
  Command.withDescription(
    "Manage a Mindustry server's mods. Players need the same content mods to join. A change acts on the file the list shows, and refuses when it has changed since",
  ),
  Command.withSubcommands([
    Command.make("list", { unit: Args.unitFlag }, ({ unit }) =>
      Calls.read((api) => api.mods.listMods({ params: { unitId: unit } }), showList),
    ).pipe(Command.withDescription("List a server's mods")),
    Command.make(
      "search",
      { unit: Args.unitFlag, query: Argument.String("query").pipe(Argument.optional) },
      ({ unit, query }) =>
        Calls.read(
          (api) =>
            api.mods.searchMods({
              params: { unitId: unit },
              query: Option.isSome(query) ? { query: query.value } : {},
            }),
          showCatalog,
        ),
    ).pipe(Command.withDescription("Search the Mindustry mod list")),
    Command.make("check", { unit: Args.unitFlag }, ({ unit }) =>
      Calls.read((api) => api.mods.checkModUpdates({ params: { unitId: unit } }), showChecked),
    ).pipe(
      Command.withDescription(
        "Compare installed mods with the Mindustry mod list. Some mods never change the version it reads, so `mod update` works anyway",
      ),
    ),
    Command.make(
      "install",
      { unit: Args.unitFlag, repo: Args.argument("repo", Mods.ModRepo, "GitHub owner/name") },
      ({ unit, repo }) => changing(unit, { action: "install", repo }),
    ).pipe(
      Command.withDescription(
        "Download the latest release, or the branch for a mod without Java. Never replaces a file",
      ),
    ),
    onFile("update", "update", "Install the latest release over a mod that has a source"),
    onFile("turnOff", "off", "Stop loading a mod by adding .disabled to its name"),
    onFile("turnOn", "on", "Load a mod again"),
    onFile("remove", "remove", "Delete a mod from the mods folder"),
  ]),
);
