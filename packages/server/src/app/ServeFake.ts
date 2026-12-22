import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";

import { Ids } from "@alloco/contract";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Str from "effect/String";

import * as Logger from "#observability/Logger.ts";

import * as FakeNode from "./FakeNode.ts";

const PANEL_DIR = NodeURL.fileURLToPath(new URL("../../../panel/dist", import.meta.url));

const Origins = Config.String("ALLOCO_ORIGINS").pipe(
  Config.withDefault(""),
  Config.map((value) =>
    Arr.map(
      Arr.filter(Arr.map(Str.split(value, ","), Str.trim), Str.isNonEmpty),
      (origin) => new URL(origin),
    ),
  ),
);

const Main = Layer.unwrap(
  Effect.gen(function* () {
    const port = yield* Config.Port("ALLOCO_PORT").pipe(Config.withDefault(4180));
    const panelDir = yield* Config.String("ALLOCO_PANEL_DIR").pipe(Config.withDefault(PANEL_DIR));
    const origins = yield* Origins;
    // The smoke suite shortens the waits a person watching the fake node should see.
    const slow = yield* Config.Duration("ALLOCO_FAKE_SLOW").pipe(Config.option);
    // `pnpm dev:fake` signs in as the fake admin; the variable still has the last word.
    const autoLogin = yield* Config.Boolean("ALLOCO_DEV_AUTO_LOGIN").pipe(
      Config.withDefault(NodeProcess.argv.includes("--auto-login")),
    );
    const seed = yield* Config.Literals(["default", "showcase"], "ALLOCO_FAKE_SEED").pipe(
      Config.withDefault("default" as const),
    );
    const dataDir = yield* FakeNode.tempDataDir;
    const minimumLevel = yield* Logger.minimumLevelConfig("ALLOCO_LOG_LEVEL");
    return FakeNode.layer({
      port,
      dataDir,
      panelDir,
      origins,
      slow: Option.getOrUndefined(slow),
      autoLogin,
      seed,
    }).pipe(Layer.provideMerge(Layer.succeed(References.MinimumLogLevel, minimumLevel)));
  }),
).pipe(Layer.provide(NodeFileSystem.layer));

// A fake node keeps nothing: a counter of the process's own, not the node's.
Ids.mintWith(Ids.counted(Ids.inMemory()));

Layer.launch(Main).pipe(NodeRuntime.runMain);
