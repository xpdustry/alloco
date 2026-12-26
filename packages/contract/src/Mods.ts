import * as Schema from "effect/Schema";

import { ModGame } from "./Catalog.ts";
import { VolumeId } from "./Ids.ts";

export const ModRepo = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/u, {
    message: "must be a GitHub repository such as owner/name",
  }),
).annotate({ identifier: "ModRepo", description: "GitHub repository as `owner/name`." });

export const ModReach = Schema.Literals(["players", "server"]).annotate({
  identifier: "ModReach",
  description:
    "`players`: a content mod that every player needs at the same version to join. `server`: players can join without it. Some of these are made for a player's own game and stop a server from starting.",
});
export type ModReach = typeof ModReach.Type;

export const ModFit = Schema.Literals(["fits", "too_new", "unknown"]).annotate({
  identifier: "ModFit",
  description:
    "Whether the server's game build loads it. `too_new` needs a newer build. `unknown` when the build or the mod's minimum build is not known.",
});
export type ModFit = typeof ModFit.Type;

const Text = Schema.NullOr(Schema.String);

export const ModSource = Schema.Struct({
  repo: ModRepo,
  release: Schema.String.annotate({
    description: "GitHub release tag, or the date of the branch.",
  }),
  update: Text.annotate({
    description:
      "A different version in the Mindustry mod list than when Alloco installed it. Some mods never change the version the list reads.",
  }),
}).annotate({
  identifier: "ModSource",
  description:
    "Where Alloco downloaded these exact bytes from. Present only when the name and sha256 match what Alloco installed.",
});
export type ModSource = typeof ModSource.Type;

export const InstalledMod = Schema.Struct({
  file: Schema.String.annotate({
    description: "Name in the mods folder, with `.disabled` when off.",
  }),
  kind: Schema.Literals(["file", "folder", "link"]).annotate({
    description:
      "`folder` is an unpacked mod and `link` a symbolic link. Alloco shows them but does not change them.",
  }),
  sha256: Text.annotate({
    description: "Pass it with a change, so Alloco changes these bytes only.",
  }),
  on: Schema.Boolean,
  name: Text,
  version: Text,
  minGameVersion: Text,
  fit: ModFit,
  reach: Schema.NullOr(ModReach),
  sizeBytes: Schema.Int,
  source: Schema.NullOr(ModSource),
  icon: Schema.Boolean,
}).annotate({ identifier: "InstalledMod" });
export type InstalledMod = typeof InstalledMod.Type;

export const ModList = Schema.Struct({
  game: ModGame,
  directory: Schema.String,
  build: Text.annotate({ description: "Game build of the server's server.jar, such as `146`." }),
  mods: Schema.Array(InstalledMod),
  truncated: Schema.Boolean.annotate({ description: "The folder holds more files than listed." }),
  restartNeeded: Schema.Boolean.annotate({
    description: "The mods folder changed since the running server started.",
  }),
  running: Schema.Boolean.annotate({ description: "The server is running now." }),
  volumeId: Schema.NullOr(VolumeId).annotate({
    description:
      "The volume holding the folder. Pass it with a change. Null when no volume holds it.",
  }),
  folder: Text.annotate({ description: "The folder's path inside that volume." }),
  notice: Text.annotate({
    description: "What a change wants said, such as a source Alloco could not remember.",
  }),
}).annotate({ identifier: "ModList" });
export type ModList = typeof ModList.Type;

export const CatalogMod = Schema.Struct({
  repo: ModRepo,
  name: Schema.String,
  author: Text,
  description: Schema.String,
  stars: Schema.Int,
  version: Text,
  minGameVersion: Text,
  fit: ModFit,
  icon: Schema.Boolean,
}).annotate({ identifier: "CatalogMod" });
export type CatalogMod = typeof CatalogMod.Type;

export const ModCatalog = Schema.Struct({
  build: Text,
  mods: Schema.Array(CatalogMod),
}).annotate({ identifier: "ModCatalog", description: "Up to 60 matches, most stars first." });
export type ModCatalog = typeof ModCatalog.Type;

const OnFile = (action: "update" | "turnOn" | "turnOff" | "remove") =>
  Schema.Struct({
    action: Schema.Literal(action),
    volumeId: VolumeId,
    path: Schema.String.annotate({
      description: "`folder` and the file name, as the list gives them.",
    }),
    sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  });

export const ModChange = Schema.Union([
  Schema.Struct({ action: Schema.Literal("install"), repo: ModRepo }),
  OnFile("update"),
  OnFile("turnOn"),
  OnFile("turnOff"),
  OnFile("remove"),
]).annotate({
  identifier: "ModChange",
  description:
    "One change to the mods folder. `install` downloads the latest release, or the branch, of a repository in the Mindustry mod list and never replaces a file. The others name a file by its volume, its path in the volume and its sha256 from the list, and refuse when any of them changed since. `update` installs the latest release over a file that has a source.",
});
export type ModChange = typeof ModChange.Type;
