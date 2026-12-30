import { Routes } from "@alloco/contract";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/** Endpoints without a command, and why. */
const EXCEPTIONS: Readonly<Record<string, string>> = {
  "access.getRoles": "role list, of one home at a time",
  "catalog.getFleets": "overview",
  "catalog.getPorts": "port list, of one project at a time",
  "gateway.getIntegrations": "integration list, of one organisation at a time",
  "runtime.getOrganisationUsages": "org usage, of one organisation at a time",
  "storage.getVolumeUsages": "volume usage, of one volume at a time",
  "storage.getVolumes": "volume list, of one project at a time",
  "access.setPortRanges": "org port-range add and release",
  "auth.approvePairing": "a person approves a sign-in in the panel",
  "auth.bootstrap": "the setup link creates the owner",
  "auth.denyPairing": "a person approves a sign-in in the panel",
  "auth.listPins": "pins are the panel's",
  "auth.previewPairing": "a person approves a sign-in in the panel",
  "auth.signUp": "an invite link creates the account",
  "auth.stopViewing": "viewing as someone else is the panel's",
  "auth.updatePin": "pins are the panel's",
  "backups.downloadBackup": "backup download, by its path",
  "backups.uploadVolumeArchive": "volume import, by its path",
  "catalog.getFleet": "overview",
  "catalog.resolveLink": "links are the panel's",
  "files.downloadFile": "file download, by its path",
  "files.previewFile": "previews are the panel's",
  "storage.previewManagedFile": "previews are the panel's",
  "system.viewAsPerson": "viewing as someone else is the panel's",
};

it.effect("every endpoint has a command, or a reason not to", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* path.fromFileUrl(new URL(".", import.meta.url));
    const entries = yield* fs.readDirectory(dir);
    const files = Arr.filter(entries, (name) => !name.endsWith(".test.ts"));
    const sources = yield* Effect.forEach(
      files,
      (name) => fs.readFileString(path.join(dir, name)),
      { concurrency: 8 },
    );
    const code = sources.join("\n");
    const missing = Arr.filter(
      [...Routes.all().keys()],
      (route) => !new RegExp(String.raw`\b${route.replace(".", String.raw`\.`)}\b`, "u").test(code),
    );
    assert.deepStrictEqual(missing.toSorted(), Object.keys(EXCEPTIONS).toSorted());
  }).pipe(Effect.provide(BunServices.layer)),
);
