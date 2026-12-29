import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";

import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Str from "effect/String";

import * as FakeNode from "./FakeNode.ts";

const PANEL_DIR = NodeURL.fileURLToPath(new URL("../../panel/dist", import.meta.url));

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
    const autoLogin = yield* Config.Boolean("ALLOCO_DEV_AUTO_LOGIN").pipe(
      Config.withDefault(NodeProcess.argv.includes("--auto-login")),
    );
    const seed = yield* Config.Literals(["default", "showcase"], "ALLOCO_FAKE_SEED").pipe(
      Config.withDefault("default" as const),
    );
    const dataDir = yield* FakeNode.tempDataDir;
    return FakeNode.layer({
      port,
      dataDir,
      panelDir,
      origins,
      slow: Option.getOrUndefined(slow),
      autoLogin,
      seed,
    });
  }),
).pipe(Layer.provide(BunFileSystem.layer));

Layer.launch(Main).pipe(BunRuntime.runMain);
