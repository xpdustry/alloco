import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { FileMode } from "@alloco/contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Host from "./Host.ts";
import { hostGid, hostUid } from "./Ownership.ts";

const directory = Effect.acquireRelease(
  Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "alloco-host-"))),
  (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
);

/** The live host, a directory `dir` for a server's files, and one `outside` it. */
export const scene = (options?: Host.Options) =>
  Effect.all(
    {
      host: Effect.map(Layer.build(Host.layer(options)), Context.get(Host.Host)),
      dir: directory,
      outside: directory,
    },
    { concurrency: 1 },
  );

export const write = (path: string, content: string | Uint8Array = "") => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, content);
};

export const mode = (bits: number) => FileMode.fromStat(bits);
export const modeOf = (path: string) => mode(NodeFS.statSync(path).mode);
/** The user that runs the tests: only root may give a file to another. */
export const ME = { uid: hostUid(process.getuid?.() ?? 0), gid: hostGid(process.getgid?.() ?? 0) };
