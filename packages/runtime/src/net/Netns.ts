import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import type { Runner } from "./NetCommand.ts";
import { NamespaceRefused } from "./NetworkErrors.ts";

const NAMED = "/run/netns";

export type Namespace =
  | { readonly _tag: "Process"; readonly pid: number }
  | { readonly _tag: "Named"; readonly name: string };

export const make = (fs: FileSystem.FileSystem, runner: Runner, procDir: string) => {
  const exists = (path: string) => fs.exists(path).pipe(Effect.orElseSucceed(() => false));

  const open = Effect.fn("Netns.open")(function* (namespace: Namespace) {
    if (namespace._tag === "Named") {
      const path = `${NAMED}/${namespace.name}`;
      if (!(yield* exists(path))) yield* runner.run("ip", ["netns", "add", namespace.name]);
      return path;
    }
    const path = `${procDir}/${namespace.pid}/ns/net`;
    const theirs = yield* Effect.option(fs.readLink(path));
    if (Option.isNone(theirs)) return yield* NamespaceRefused.make({ path, reason: "missing" });
    // Moving an interface here and routing through it would cut the host off.
    const ours = yield* Effect.option(fs.readLink("/proc/self/ns/net"));
    if (Option.isNone(ours) || ours.value === theirs.value) {
      return yield* NamespaceRefused.make({ path, reason: "host" });
    }
    return path;
  });

  const remove = Effect.fn("Netns.remove")(function* (name: string) {
    if (yield* exists(`${NAMED}/${name}`)) yield* runner.run("ip", ["netns", "del", name]);
  });

  return { open, remove };
};
